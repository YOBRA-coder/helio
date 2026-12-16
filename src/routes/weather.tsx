import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { Panel, Pill, Stat } from "@/components/widgets";
import { money, signedMoney } from "@/lib/trading/format";
import { useDesk } from "@/lib/trading/store";
import type { WeatherBetRow } from "@/lib/trading/types";
import type { BoardGroup, BoardRow } from "@/lib/weather/desk";
import { getWeather, type WeatherView } from "@/lib/weather/api";
import { calibration, openOutlook, pnlCurve, reasonCounts, sliceBy, summarizeBets } from "@/lib/weather/stats";

export const Route = createFileRoute("/weather")({
  head: () => ({ meta: [{ title: "Weather · Helios Desk" }] }),
  component: WeatherPage,
});

const pct = (x: number) => `${Math.round(x * 100)}%`;
const when = (d: number) => (d < 0 ? "finished" : d === 0 ? "today" : d === 1 ? "tomorrow" : `in ${d} days`);
const short = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

function WeatherPage() {
  const [view, setView] = useState<WeatherView | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [betTab, setBetTab] = useState<"open" | "settled">("open");
  const mode = useDesk((s) => s.mode);
  const cash = useDesk((s) => s.cash);
  const rawBets = useDesk((s) => s.weatherBets);
  const bets = useMemo(() => rawBets ?? [], [rawBets]);

  useEffect(() => {
    let dead = false;
    let t = 0;
    const load = async () => {
      try {
        const v = await getWeather();
        if (!dead) setView(v);
      } catch {
        /* keep the last view */
      }
      if (!dead) t = window.setTimeout(load, 15_000);
    };
    void load();
    return () => {
      dead = true;
      window.clearTimeout(t);
    };
  }, []);

  const file = view?.file ?? null;
  const st = file?.state ?? null;
  const board = file?.board ?? null;
  // every day still ahead (so "no data" cells show up in the outlook), and only the ones with priced buckets for the detail
  const allGroups = useMemo(() => (board?.groups ?? []).filter((g) => g.daysAhead >= 0 && g.daysAhead <= 3), [board]);
  const groups = useMemo(() => allGroups.filter((g) => g.rows.length > 0), [allGroups]);
  const sum = useMemo(() => summarizeBets(bets), [bets]);
  const outlook = useMemo(() => openOutlook(bets), [bets]);
  const curve = useMemo(() => pnlCurve(bets), [bets]);
  const byCity = useMemo(() => sliceBy(bets, (b) => b.city), [bets]);
  const reasons = useMemo(() => reasonCounts(board), [board]);
  const cal = useMemo(() => calibration(st?.scores ?? []), [st]);
  const selected = groups.find((g) => g.key === sel) ?? groups.find((g) => g.rows.some((r) => r.actionable)) ?? groups[0] ?? null;

  if (view && !view.signedIn) return <Panel title="Weather"><p className="text-sm text-muted">Sign in to see the weather desk. <a className="underline" href="/login">Sign in</a></p></Panel>;

  return (
    <div className="space-y-5">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">Weather markets</h1>
        <p className="text-sm text-muted">
          Daily-high temperature markets on Kalshi and Polymarket. Weather uses the <b>same paper account</b> as the BTC desk: one balance, one set of limits, one kill switch, one drawdown breaker. Paper only: nothing here touches a real account.
        </p>
      </header>

      <StatusStrip file={file} mode={mode} />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Stat label="Weather P&L" value={signedMoney(sum.pnl)} hint={`${sum.settled} settled · ${sum.winRate == null ? "none yet" : `${Math.round(sum.winRate * 100)}% won`}`} />
        <Stat label="Account cash" value={money(cash)} hint="shared with the BTC desk" />
        <Stat label="At risk now" value={money(sum.openCost)} hint={`${sum.open} open weather bet${sum.open === 1 ? "" : "s"}`} />
        <Stat label="Expected on open" value={signedMoney(outlook.expected)} hint={outlook.n ? `range ${signedMoney(outlook.worst)} to ${signedMoney(outlook.best)}` : "no open bets"} />
        <Stat label="Model trust" value={st ? pct(st.trust) : "—"} hint={st ? (st.trustInfo.n < 20 ? `learning ${st.trustInfo.n}/20` : `from ${st.trustInfo.n} settled markets`) : ""} />
      </div>

      {!file ? (
        <Panel title="Waiting for the first scan">
          <p className="text-sm text-muted">The server desk scans every 5 minutes. If this stays empty, the worker is not running or cannot reach Kalshi, Polymarket or the weather services.</p>
        </Panel>
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-3">
            <Panel title="Profit and loss, bet by bet" className="lg:col-span-2">
              <CurveChart points={curve} />
            </Panel>
            <Panel title="Why the desk is not betting">
              <ReasonBars rows={reasons} />
            </Panel>
          </div>

          <Panel title="Forecast outlook" action={<span className="text-xs text-muted">tap a cell for the detail</span>}>
            <Outlook groups={allGroups} selected={selected?.key ?? null} onPick={(k) => setSel(groups.some((g) => g.key === k) ? k : sel)} />
          </Panel>

          {selected && <Detail g={selected} />}

          <div className="grid gap-4 lg:grid-cols-2">
            <Panel title="Is the model any good? (scorecard)">
              <Scorecard st={st} cal={cal} />
            </Panel>
            <Panel title="Profit and loss by city">
              <CityBars rows={byCity} />
            </Panel>
          </div>

          <Panel
            title="Paper bets"
            action={
              <div className="flex gap-1" role="tablist" aria-label="Bets">
                {(["open", "settled"] as const).map((k) => (
                  <button key={k} type="button" role="tab" aria-selected={betTab === k} onClick={() => setBetTab(k)} className={`rounded-full px-3 py-1 text-xs ${betTab === k ? "bg-primary text-primary-fg" : "bg-raised text-muted"}`}>
                    {k === "open" ? `Open (${sum.open})` : `Settled (${sum.settled})`}
                  </button>
                ))}
              </div>
            }
          >
            <Bets bets={bets} tab={betTab} />
            {sum.settled > 0 && (
              <p className="mt-3 text-xs text-muted">
                Average win {sum.avgWin == null ? "—" : money(sum.avgWin)} · average loss {sum.avgLoss == null ? "—" : money(sum.avgLoss)} · profit factor {sum.profitFactor ?? "—"} · per bet {sum.expectancy == null ? "—" : signedMoney(sum.expectancy)} · worst slide {money(sum.maxDrawdown)}
              </p>
            )}
          </Panel>

          <Panel title="How this works, and its limits">
            <ul className="list-disc space-y-2 pl-5 text-sm text-muted">
              <li><b>One account.</b> Weather bets come out of the same cash as BTC trades and count toward the same exposure cap, daily loss limit, drawdown breaker and kill switch (Limits page). If you later go live, only the BTC Polymarket path exists today: weather stays paper until a weather order path is built and tested, and Kalshi would need its own account and keys. Nothing here can spend real money.</li>
              <li><b>Right station.</b> Each market settles on one airport or park station. The forecast is for that exact point, shown on each card. Check it against the market's own rules.</li>
              <li><b>Today is hard.</b> Today's markets are priced from readings already recorded. Without a live reading of the day's high so far, the desk refuses to bet. This is the mistake that cost the first six bets.</li>
              <li><b>Big gaps are a warning.</b> If the model and a liquid market differ by more than 25 points, the desk assumes its own data is wrong and stands aside.</li>
              <li><b>Earned trust.</b> Every priced market, bet on or not, is scored once it settles. The desk trades the market price plus only as much of the model's disagreement as that scorecard supports.</li>
              <li><b>Not proven.</b> Weather markets are often well priced. Judge it on the scorecard after dozens of settled markets, not on a good week.</li>
            </ul>
          </Panel>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------------------
function StatusStrip({ file, mode }: { file: WeatherView["file"]; mode: string }) {
  const st = file?.state;
  const groups = file?.board?.groups ?? [];
  const src = (k: string) => groups.filter((g) => g.source === k).length;
  const live = src("ensemble");
  const fb = src("nws") + src("stale-ensemble") + src("stale-nws");
  const none = groups.filter((g) => g.daysAhead >= 0 && g.daysAhead <= 3 && g.source === "none").length;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Pill tone={mode === "auto" ? "good" : "neutral"}>{mode === "auto" ? "Auto on: bets are placed" : "Auto off: showing only"}</Pill>
        <Pill>{`Kalshi ${st?.counts?.kalshi ?? 0} markets`}</Pill>
        <Pill tone={st && (st.counts?.polymarket ?? 0) === 0 ? "bad" : "neutral"}>{`Polymarket ${st?.counts?.polymarket ?? 0} markets`}</Pill>
        <Pill tone={none ? "bad" : live ? "good" : "neutral"}>{`Forecasts: ${live} live${fb ? ` · ${fb} fallback` : ""}${none ? ` · ${none} missing` : ""}`}</Pill>
        <Pill>{st?.lastScanAt ? `scanned ${new Date(st.lastScanAt).toLocaleTimeString()}` : "not scanned yet"}</Pill>
      </div>
      {file?.idleReason && <p className="rounded-md border border-line bg-surface px-3 py-2 text-sm text-muted">{file.idleReason}</p>}
      {file?.backoffs.map((b) => (
        <p key={b.host} className="rounded-md border border-danger bg-danger-soft px-3 py-2 text-sm">
          <b>{b.host} is limiting requests</b> (HTTP 429). The desk is backing off for about {b.minutes} min, using the last good forecast or the National Weather Service meanwhile. This is handled automatically.
        </p>
      ))}
      {st?.scanError && <p className="text-xs text-danger">{st.scanError}</p>}
    </div>
  );
}

function CurveChart({ points }: { points: Array<{ t: number; cum: number }> }) {
  if (points.length < 2) return <Empty text="The line appears after two bets have settled. Each point is the running total after one settled bet." />;
  const W = 640;
  const H = 200;
  const pad = { l: 46, r: 10, t: 10, b: 22 };
  const ys = [0, ...points.map((p) => p.cum)];
  const lo = Math.min(...ys);
  const hi = Math.max(...ys);
  const span = hi - lo || 1;
  const x = (i: number) => pad.l + (i / (points.length - 1)) * (W - pad.l - pad.r);
  const y = (v: number) => pad.t + (1 - (v - lo) / span) * (H - pad.t - pad.b);
  const line = points.map((p, i) => `${x(i)},${y(p.cum)}`).join(" ");
  const last = points[points.length - 1].cum;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label="Cumulative weather profit and loss">
      {[lo, (lo + hi) / 2, hi].map((v) => (
        <g key={v}>
          <line x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} className="stroke-line" strokeDasharray="3 4" />
          <text x={pad.l - 6} y={y(v) + 4} textAnchor="end" fontSize={11} className="fill-muted">{signedMoney(v)}</text>
        </g>
      ))}
      <line x1={pad.l} x2={W - pad.r} y1={y(0)} y2={y(0)} className="stroke-muted" opacity={0.6} />
      <polygon points={`${x(0)},${y(0)} ${line} ${x(points.length - 1)},${y(0)}`} className={last >= 0 ? "fill-primary" : "fill-danger"} opacity={0.14} />
      <polyline points={line} fill="none" strokeWidth={2.2} className={last >= 0 ? "stroke-primary" : "stroke-danger"} />
      {points.map((p, i) => (
        <circle key={p.t} cx={x(i)} cy={y(p.cum)} r={2.6} className={last >= 0 ? "fill-primary" : "fill-danger"}><title>{`${new Date(p.t).toLocaleString()}: ${signedMoney(p.cum)}`}</title></circle>
      ))}
      <text x={W - pad.r} y={H - 5} textAnchor="end" fontSize={11} className="fill-muted">{`${points.length} settled bets · now ${signedMoney(last)}`}</text>
    </svg>
  );
}

function ReasonBars({ rows }: { rows: Array<{ reason: string; label: string; n: number }> }) {
  if (!rows.length) return <Empty text="No markets priced yet." />;
  const max = Math.max(...rows.map((r) => r.n));
  return (
    <ul className="space-y-2">
      {rows.map((r) => (
        <li key={r.reason}>
          <div className="flex justify-between text-xs"><span>{r.label}</span><span className="font-mono text-muted">{r.n}</span></div>
          <div className="mt-1 h-2 overflow-hidden rounded-full bg-raised"><div className={`h-full ${r.reason === "trade" ? "bg-primary" : r.reason === "disagree" || r.reason === "data" ? "bg-danger" : "bg-muted"}`} style={{ width: `${(r.n / max) * 100}%` }} /></div>
        </li>
      ))}
      <li className="pt-1 text-xs text-muted">Counts every priced bucket right now. Most buckets having no edge is normal: the market is usually right.</li>
    </ul>
  );
}

function Outlook({ groups, selected, onPick }: { groups: BoardGroup[]; selected: string | null; onPick: (k: string) => void }) {
  const dates = [...new Set(groups.map((g) => g.date))].sort().slice(0, 4);
  const cities = [...new Set(groups.map((g) => g.city))].sort();
  if (!dates.length) return <Empty text="No forecast could be loaded yet. The desk retries on its own; see the status above." />;
  const pick = (city: string, date: string) => {
    const cell = groups.filter((g) => g.city === city && g.date === date);
    return cell.find((g) => g.platform === "kalshi") ?? cell[0] ?? null;
  };
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[520px] text-sm">
        <thead className="text-left text-xs text-muted">
          <tr><th className="py-1 pr-3">City</th>{dates.map((d) => <th key={d} className="pr-3">{short(d)}</th>)}</tr>
        </thead>
        <tbody>
          {cities.map((c) => (
            <tr key={c} className="border-t border-line">
              <td className="py-1.5 pr-3 font-medium">{c}</td>
              {dates.map((d) => {
                const g = pick(c, d);
                if (!g) return <td key={d} className="pr-3 text-muted">·</td>;
                const best = g.rows.filter((r) => r.actionable).sort((a, b) => b.edge - a.edge)[0];
                const blind = g.mu === 0;
                return (
                  <td key={d} className="pr-3">
                    <button type="button" onClick={() => onPick(g.key)} className={`w-full rounded-md border px-2 py-1 text-left ${selected === g.key ? "border-primary" : "border-line"} ${best ? "bg-primary-soft" : "bg-surface"}`}>
                      <span className="block font-mono text-sm">{blind ? "no data" : `${g.mu.toFixed(0)}°F`}</span>
                      <span className="block text-[11px] text-muted">{blind ? g.note?.slice(0, 28) ?? "" : `±${g.sigma.toFixed(1)}${g.maxSoFar != null ? ` · now ${Math.round(g.maxSoFar)}°` : ""}`}</span>
                      {best && <span className="block text-[11px] font-semibold text-primary">{`edge ${(best.edge * 100).toFixed(0)}¢`}</span>}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Detail({ g }: { g: BoardGroup }) {
  const W = 640;
  const H = 210;
  const pad = { l: 34, r: 10, t: 12, b: 40 };
  const curveData = g.curve ?? [];
  const degs = curveData.map((c) => c[0]);
  const lo = Math.min(...degs, ...g.rows.map((r) => r.m.bucket.lo ?? 999).filter((v) => v < 999));
  const hi = Math.max(...degs, ...g.rows.map((r) => r.m.bucket.hi ?? -999).filter((v) => v > -999));
  const n = Math.max(1, hi - lo + 1);
  const maxP = Math.max(0.05, ...curveData.map((c) => c[1]), ...g.rows.map((r) => r.pMarket / Math.max(1, (r.m.bucket.hi ?? hi) - (r.m.bucket.lo ?? lo) + 1)));
  const x = (d: number) => pad.l + ((d - lo + 0.5) / n) * (W - pad.l - pad.r);
  const bw = Math.max(2, ((W - pad.l - pad.r) / n) * 0.8);
  const y = (p: number) => pad.t + (1 - p / maxP) * (H - pad.t - pad.b);
  const age = g.forecastAgeMin;
  return (
    <Panel
      title={`${g.city} · ${short(g.date)} · ${g.platform}`}
      action={<Pill>{when(g.daysAhead)}</Pill>}
    >
      <p className="text-xs text-muted">
        Settles on {g.station}. Forecast source: {g.source === "ensemble" ? `${g.members} model members` : g.source === "none" ? "none" : g.source.replace("-", " ")}{age != null ? `, ${age < 1 ? "just now" : `${age} min old`}` : ""}.
        {g.obsSource ? ` Day so far: ${g.maxSoFar != null ? `${Math.round(g.maxSoFar)}°F` : "no reading"} (${g.obsSource}${g.obsOfficial ? "" : ", not the station's own report"}).` : ""}
      </p>
      {g.note && <p className="mt-1 text-xs text-danger">{g.note}</p>}
      {curveData.length > 0 && (
        <svg viewBox={`0 0 ${W} ${H}`} className="mt-3 w-full" role="img" aria-label="Probability of each whole-degree high">
          <text x={pad.l} y={10} fontSize={11} className="fill-muted">Where the model thinks the high will land (probability per whole degree)</text>
          {curveData.map(([d, p]) => (
            <rect key={d} x={x(d) - bw / 2} y={y(p)} width={bw} height={H - pad.b - y(p)} className="fill-primary" opacity={0.75}><title>{`${d}°F: ${(p * 100).toFixed(1)}%`}</title></rect>
          ))}
          {g.rows.map((r) => {
            const a = r.m.bucket.lo ?? lo;
            const b = r.m.bucket.hi ?? hi;
            return (
              <g key={r.m.id}>
                <line x1={x(a) - bw / 2} x2={x(b) + bw / 2} y1={H - pad.b + 8} y2={H - pad.b + 8} strokeWidth={5} strokeLinecap="round" className={r.actionable ? "stroke-primary" : "stroke-muted"} opacity={0.35 + 0.65 * r.pMarket} />
                <text x={(x(a) + x(b)) / 2} y={H - pad.b + 24} textAnchor="middle" fontSize={10} className="fill-muted">{pct(r.pMarket)}</text>
              </g>
            );
          })}
          <line x1={x(g.mu)} x2={x(g.mu)} y1={pad.t + 8} y2={H - pad.b} strokeDasharray="4 3" className="stroke-fg" opacity={0.7} />
          <text x={x(g.mu)} y={pad.t + 6} textAnchor="middle" fontSize={10} className="fill-fg">{`forecast ${g.mu.toFixed(1)}°`}</text>
          {g.maxSoFar != null && g.maxSoFar >= lo && g.maxSoFar <= hi + 1 && (
            <>
              <line x1={x(g.maxSoFar)} x2={x(g.maxSoFar)} y1={pad.t + 8} y2={H - pad.b} className="stroke-danger" strokeWidth={2} />
              <text x={x(g.maxSoFar)} y={H - pad.b - 4} textAnchor="end" fontSize={10} className="fill-danger">{`so far ${Math.round(g.maxSoFar)}°`}</text>
            </>
          )}
          {[lo, Math.round((lo + hi) / 2), hi].map((d) => (
            <text key={d} x={x(d)} y={H - 4} textAnchor="middle" fontSize={10} className="fill-muted">{`${d}°`}</text>
          ))}
        </svg>
      )}
      <p className="mt-1 text-[11px] text-muted">Bars: model. Segments under the axis: each market bucket and the % the market gives it (brighter = market thinks likelier; green = the desk would bet).</p>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-[620px] text-sm">
          <thead className="text-left text-xs text-muted">
            <tr><th className="py-1 pr-2">Bucket</th><th className="pr-2">Model</th><th className="pr-2">Market</th><th className="pr-2">Best side</th><th className="pr-2">Edge</th><th>Decision</th></tr>
          </thead>
          <tbody>{g.rows.map((r) => <RowView key={r.m.id} r={r} />)}</tbody>
        </table>
      </div>
    </Panel>
  );
}

function RowView({ r }: { r: BoardRow }) {
  return (
    <tr className="border-t border-line align-top">
      <td className="py-1.5 pr-2 font-mono">{r.label}</td>
      <td className="pr-2"><Bar value={r.pModel} /></td>
      <td className="pr-2"><Bar value={r.pMarket} muted /></td>
      <td className="pr-2">{r.side === "yes" ? "Yes" : "No"} @ {Math.round(r.price * 100)}¢</td>
      <td className={`pr-2 font-mono ${r.edge > 0 ? "text-primary" : "text-muted"}`}>{(r.edge * 100).toFixed(1)}¢</td>
      <td className={r.actionable ? "text-sm font-semibold text-primary" : "text-xs text-muted"}>
        {r.actionable ? `Bet ${money(r.stake)} · wins ${signedMoney(r.win)} / loses ${signedMoney(r.lose)}` : r.verdict}
      </td>
    </tr>
  );
}

function Bar({ value, muted = false }: { value: number; muted?: boolean }) {
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 w-16 overflow-hidden rounded-full bg-raised"><div className={`h-full ${muted ? "bg-muted" : "bg-primary"}`} style={{ width: `${Math.round(value * 100)}%` }} /></div>
      <span className="font-mono text-xs tabular-nums">{Math.round(value * 100)}%</span>
    </div>
  );
}

function Scorecard({ st, cal }: { st: NonNullable<WeatherView["file"]>["state"] | null; cal: ReturnType<typeof calibration> }) {
  if (!st) return null;
  const { n, modelBrier, marketBrier, blendBrier } = st.trustInfo;
  const items = [
    { k: "Model alone", v: modelBrier },
    { k: "Market price", v: marketBrier },
    { k: "Desk blend", v: blendBrier },
  ].filter((i) => i.v != null) as Array<{ k: string; v: number }>;
  const max = Math.max(0.01, ...items.map((i) => i.v));
  const W = 260;
  const S = 190;
  return (
    <div className="space-y-4">
      {n < 20 && <p className="text-sm text-muted">Collecting evidence: {n} of 20 settled markets scored. Until then the desk leans on the market price ({pct(st.trust)} model).</p>}
      {items.length > 0 && (
        <div>
          <p className="mb-1 text-xs text-muted">Error score on settled markets (lower is better)</p>
          {items.map((i) => (
            <div key={i.k} className="mb-1.5">
              <div className="flex justify-between text-xs"><span>{i.k}</span><span className="font-mono">{i.v.toFixed(3)}</span></div>
              <div className="h-2 overflow-hidden rounded-full bg-raised"><div className={`h-full ${i.k === "Market price" ? "bg-muted" : "bg-primary"}`} style={{ width: `${(i.v / max) * 100}%` }} /></div>
            </div>
          ))}
          <p className="mt-1 text-xs text-muted">If the model bar is not shorter than the market bar, the model has no edge yet and the desk should (and does) mostly follow the market.</p>
        </div>
      )}
      {cal.length > 0 && (
        <div>
          <p className="mb-1 text-xs text-muted">When the model said X%, how often did Yes win? Dots on the diagonal are honest.</p>
          <svg viewBox={`0 0 ${W} ${S}`} className="w-full max-w-xs" role="img" aria-label="Calibration chart">
            <rect x={30} y={8} width={W - 40} height={S - 36} className="fill-raised" opacity={0.5} />
            <line x1={30} y1={S - 28} x2={W - 10} y2={8} className="stroke-muted" strokeDasharray="4 3" />
            {cal.map((b) => {
              const cx = 30 + b.model * (W - 40);
              const cy = S - 28 - b.hit * (S - 36);
              return <circle key={b.lo} cx={cx} cy={cy} r={Math.min(12, 3 + Math.sqrt(b.n))} className="fill-primary" opacity={0.8}><title>{`model ${pct(b.model)} · market ${pct(b.market)} · yes won ${pct(b.hit)} (${b.n} markets)`}</title></circle>;
            })}
            <text x={W / 2} y={S - 6} textAnchor="middle" fontSize={10} className="fill-muted">model probability →</text>
            <text x={4} y={14} fontSize={10} className="fill-muted">yes won</text>
          </svg>
        </div>
      )}
    </div>
  );
}

function CityBars({ rows }: { rows: Array<{ key: string; n: number; pnl: number; winRate: number | null }> }) {
  if (!rows.length) return <Empty text="Appears once bets have settled." />;
  const max = Math.max(...rows.map((r) => Math.abs(r.pnl)), 1);
  return (
    <ul className="space-y-2">
      {rows.map((r) => (
        <li key={r.key} className="grid grid-cols-[6rem_1fr_5rem] items-center gap-2 text-sm">
          <span>{r.key}</span>
          <div className="relative h-3 rounded-full bg-raised">
            <div className="absolute inset-y-0 left-1/2 w-px bg-line" />
            <div className={`absolute inset-y-0 rounded-full ${r.pnl >= 0 ? "left-1/2 bg-primary" : "right-1/2 bg-danger"}`} style={{ width: `${(Math.abs(r.pnl) / max) * 50}%` }} />
          </div>
          <span className="text-right font-mono text-xs">{signedMoney(r.pnl)} <span className="text-muted">({r.n})</span></span>
        </li>
      ))}
    </ul>
  );
}

function Bets({ bets, tab }: { bets: WeatherBetRow[]; tab: "open" | "settled" }) {
  const rows = [...bets].filter((b) => b.status === tab).sort((a, b) => (tab === "open" ? a.date.localeCompare(b.date) : (b.settledAt ?? 0) - (a.settledAt ?? 0))).slice(0, 60);
  if (!rows.length) return <Empty text={tab === "open" ? "No open weather bets." : "No settled weather bets yet."} />;
  return (
    <ul className="divide-y divide-line text-sm">
      {rows.map((b) => {
        const pWin = b.side === "yes" ? b.pUsed : 1 - b.pUsed;
        const win = b.quantity - b.cost;
        return (
          <li key={b.id} className="py-2.5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <span className="min-w-0 flex-1">
                <b>{b.side === "yes" ? "Yes" : "No"}</b> · {b.city} {b.bucket} · {short(b.date)} <span className="text-muted">({b.platform})</span>
                <span className="block text-xs text-muted">{b.quantity.toFixed(1)} at {Math.round(b.price * 100)}¢ · model said {pct(b.pModel)} Yes, market {pct(b.pMarket)}</span>
              </span>
              {b.status === "open" ? <Pill>{`at risk ${money(b.cost)}`}</Pill> : <Pill tone={b.pnl > 0 ? "good" : "bad"}>{`${b.pnl > 0 ? "Won" : "Lost"} ${signedMoney(b.pnl)}`}</Pill>}
            </div>
            {b.status === "open" && (
              <div className="mt-1.5 flex items-center gap-2 text-[11px] text-muted">
                <span className="font-mono">{signedMoney(-b.cost)}</span>
                <div className="relative h-2 flex-1 overflow-hidden rounded-full bg-danger-soft"><div className="absolute inset-y-0 left-0 bg-primary" style={{ width: `${Math.round(pWin * 100)}%` }} /></div>
                <span className="font-mono">{signedMoney(win)}</span>
                <span>({pct(pWin)} to win)</span>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function Empty({ text }: { text: string }) {
  return <p className="rounded-md bg-raised px-3 py-6 text-center text-sm text-muted">{text}</p>;
}
