import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { Panel, Pill, Stat } from "@/components/widgets";
import { money, signedMoney } from "@/lib/trading/format";
import { useDesk } from "@/lib/trading/store";
import type { BoardGroup } from "@/lib/weather/desk";
import { getWeather, type WeatherView } from "@/lib/weather/api";

export const Route = createFileRoute("/weather")({
  head: () => ({ meta: [{ title: "Weather · Helios Desk" }] }),
  component: WeatherPage,
});

const pct = (x: number) => `${Math.round(x * 100)}%`;
const when = (d: number) => (d < 0 ? "finished" : d === 0 ? "today" : d === 1 ? "tomorrow" : `in ${d} days`);

function WeatherPage() {
  const [view, setView] = useState<WeatherView | null>(null);
  const [filter, setFilter] = useState<"all" | "actionable">("all");
  const mode = useDesk((s) => s.mode);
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
  const groups = useMemo(() => (file?.board?.groups ?? []).filter((g) => g.daysAhead >= 0), [file]);
  const shown = filter === "all" ? groups : groups.filter((g) => g.rows.some((r) => r.actionable));
  const sum = view?.summary ?? null;

  if (view && !view.signedIn) return <Panel title="Weather"><p className="text-sm text-muted">Sign in to see the weather desk. <a className="underline" href="/login">Sign in</a></p></Panel>;

  return (
    <div className="space-y-5">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">Weather markets</h1>
        <p className="text-sm text-muted">
          Daily-high temperature markets on Kalshi and Polymarket, priced against ~100 forecast-ensemble members for the exact airport each market settles on. Paper only: nothing here touches a real account.
          {mode === "auto" ? " Auto is on, so the desk places paper bets here too." : " Turn Auto on to let the desk place paper bets here; until then this page only shows what it would do."}
        </p>
      </header>

      {!file ? (
        <Panel title="Waiting for the first scan">
          <p className="text-sm text-muted">The server desk scans every 5 minutes. If this stays empty, the worker is not running or cannot reach Kalshi, Polymarket or Open-Meteo.</p>
        </Panel>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="Weather paper P&L" value={sum ? signedMoney(sum.pnl) : "—"} hint={sum ? `${sum.settled} settled · ${sum.winRate == null ? "no win rate yet" : `${Math.round(sum.winRate * 100)}% won`}` : ""} />
            <Stat label="Balance" value={st ? money(sum?.equity ?? st.cash) : "—"} hint={st ? `${money(st.cash)} free · ${money(sum?.exposure ?? 0)} in ${sum?.open ?? 0} open bets` : ""} />
            <Stat label="Model trust" value={st ? pct(st.trust) : "—"} hint={st && st.trustInfo.n < 20 ? `learning: ${st.trustInfo.n}/20 settled markets needed` : st ? `fitted on ${st.trustInfo.n} settled` : ""} />
            <Stat label="Last scan" value={st?.lastScanAt ? new Date(st.lastScanAt).toLocaleTimeString() : "—"} hint={st?.scanError ?? "every 5 minutes"} />
          </div>

          {st && st.trustInfo.modelBrier != null && st.trustInfo.marketBrier != null && (
            <p className="text-sm text-muted">
              Scorecard on settled markets (lower is better): model {st.trustInfo.modelBrier.toFixed(3)}, market {st.trustInfo.marketBrier.toFixed(3)}
              {st.trustInfo.blendBrier != null ? `, blend ${st.trustInfo.blendBrier.toFixed(3)}` : ""}. The desk trades the market price plus {pct(st.trust)} of the model's disagreement with it, so it cannot over-trade a model that has not earned trust.
            </p>
          )}

          <div className="flex gap-1" role="tablist" aria-label="Filter markets">
            {(["all", "actionable"] as const).map((f) => (
              <button key={f} type="button" role="tab" aria-selected={filter === f} onClick={() => setFilter(f)} className={`rounded-full px-3 py-1 text-sm ${filter === f ? "bg-primary text-primary-fg" : "bg-raised text-muted"}`}>
                {f === "all" ? `All (${groups.length})` : "With an edge"}
              </button>
            ))}
          </div>

          {shown.length === 0 ? (
            <Panel title="Nothing to show">
              <p className="text-sm text-muted">{filter === "actionable" ? "No bucket has an edge right now. That is the normal state most of the time: the market is usually right." : "No open weather markets were found for the cities this desk covers."}</p>
              {file.board?.errors.map((e) => <p key={e} className="mt-1 text-sm text-danger">{e}</p>)}
            </Panel>
          ) : (
            shown.map((g) => <GroupCard key={g.key} g={g} />)
          )}

          <Panel title={`Paper bets (${st?.bets.length ?? 0})`}>
            {!st || st.bets.length === 0 ? (
              <p className="text-sm text-muted">No weather bets yet.</p>
            ) : (
              <ul className="divide-y divide-line text-sm">
                {[...st.bets].reverse().slice(0, 40).map((b) => (
                  <li key={b.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span className="min-w-0 flex-1">
                      <b>{b.side === "yes" ? "Yes" : "No"}</b> · {b.city} {b.bucket} · {b.date} <span className="text-muted">({b.platform})</span>
                      <span className="block text-xs text-muted">bought {b.quantity.toFixed(1)} at {Math.round(b.price * 100)}¢ · model {pct(b.pModel)} vs market {pct(b.pMarket)}</span>
                    </span>
                    <Pill tone={b.status === "open" ? "neutral" : b.pnl > 0 ? "good" : "bad"}>{b.status === "open" ? `open · ${money(b.cost)}` : signedMoney(b.pnl)}</Pill>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <Panel title="How this works, and its limits">
            <ul className="list-disc space-y-2 pl-5 text-sm text-muted">
              <li><b>Right station.</b> Each market settles on one airport or park station. The forecast is pulled for that exact point, and the page shows which one. Check it against the market's own rules.</li>
              <li><b>Honest spread.</b> Forecast ensembles are usually too narrow, so the model widens them to the typical real error for that many days ahead, and for today it uses the highest reading so far.</li>
              <li><b>Fees and price band.</b> Kalshi's fee (about 7% of price × (1 − price)) and a slippage allowance are subtracted before any edge counts. Long shots and near-certainties are skipped.</li>
              <li><b>Earned trust.</b> Until 20 settled markets, the desk trades mostly the market's price. It then learns how much of the model's disagreement has paid, and never goes beyond what the data supports.</li>
              <li><b>Not proven.</b> Weather markets are often well priced. A few settled bets prove nothing; judge it on the scorecard after dozens, not on a good week.</li>
            </ul>
          </Panel>
        </>
      )}
    </div>
  );
}

function GroupCard({ g }: { g: BoardGroup }) {
  const [open, setOpen] = useState(g.rows.some((r) => r.actionable));
  const best = g.rows.filter((r) => r.actionable).sort((a, b) => b.edge - a.edge)[0];
  return (
    <section className="rounded-lg border border-line bg-surface p-3">
      <button type="button" className="flex w-full flex-wrap items-center justify-between gap-2 text-left" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span>
          <b>{g.city}</b> · {g.date} <span className="text-muted">({when(g.daysAhead)} · {g.platform})</span>
          <span className="block text-xs text-muted">Settles on {g.station}{g.mu ? ` · forecast high ${g.mu.toFixed(1)}°F ± ${g.sigma.toFixed(1)} (${g.members} members)` : ""}</span>
        </span>
        <span className="flex items-center gap-2">
          {g.maxSoFar != null && <Pill>{`so far ${Math.round(g.maxSoFar)}°F`}</Pill>}
          <Pill tone={best ? "good" : "neutral"}>{best ? `edge ${(best.edge * 100).toFixed(1)}¢` : "no edge"}</Pill>
        </span>
      </button>
      {g.note && <p className="mt-1 text-xs text-danger">{g.note}</p>}
      {g.obsSource && <p className="mt-1 text-xs text-muted">Reading so far from: {g.obsSource}</p>}
      {open && g.rows.length > 0 && (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[560px] text-sm">
            <thead className="text-left text-xs text-muted">
              <tr><th className="py-1 pr-2">Bucket</th><th className="pr-2">Model</th><th className="pr-2">Market</th><th className="pr-2">Best side</th><th className="pr-2">Edge</th><th>Decision</th></tr>
            </thead>
            <tbody>
              {g.rows.map((r) => (
                <tr key={r.m.id} className="border-t border-line align-top">
                  <td className="py-1.5 pr-2 font-mono">{r.label}</td>
                  <td className="pr-2">
                    <Bar value={r.pModel} />
                  </td>
                  <td className="pr-2">
                    <Bar value={r.pMarket} muted />
                  </td>
                  <td className="pr-2">{r.side === "yes" ? "Yes" : "No"} @ {Math.round(r.price * 100)}¢</td>
                  <td className={`pr-2 font-mono ${r.edge > 0 ? "text-primary" : "text-muted"}`}>{(r.edge * 100).toFixed(1)}¢</td>
                  <td className={r.actionable ? "font-semibold text-primary" : "text-xs text-muted"}>{r.actionable ? `Bet ${money(r.stake)}` : r.verdict}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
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
