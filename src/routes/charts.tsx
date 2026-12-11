import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { Panel, Pill } from "@/components/widgets";
import { candleIndexAt, GRANULARITIES, sma, type Candle, type Granularity } from "@/lib/trading/candles";
import { getCandles } from "@/lib/trading/candles-api";
import { useLive } from "@/lib/trading/live-store";
import { useDesk } from "@/lib/trading/store";

export const Route = createFileRoute("/charts")({
  head: () => ({ meta: [{ title: "Charts · Helios Desk" }] }),
  component: ChartsPage,
});

const W = 960;
const H = 420;
const PAD = { l: 62, r: 12, t: 12, b: 26 };

function ChartsPage() {
  const [g, setG] = useState<Granularity>("5m");
  const [candles, setCandles] = useState<Candle[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const btc = useLive((s) => s.btc);
  const positions = useDesk((s) => s.positions);
  const liveMarkets = useDesk((s) => s.liveMarkets);
  const spot = btc?.price ?? 0;

  useEffect(() => {
    let dead = false;
    let timer = 0;
    setLoading(true);
    const load = async () => {
      try {
        const r = await getCandles({ data: { g } });
        if (dead) return;
        setCandles(r.candles);
        setError(r.error ?? (r.ok ? null : "Could not load candles"));
      } catch {
        if (!dead) setError("Could not reach the server for candles.");
      }
      if (!dead) {
        setLoading(false);
        timer = window.setTimeout(load, document.hidden ? 30_000 : 10_000);
      }
    };
    void load();
    return () => {
      dead = true;
      window.clearTimeout(timer);
    };
  }, [g]);

  // the forming candle follows the live price so the right edge moves with the market
  const shown = useMemo(() => {
    if (!candles.length) return candles;
    const last = candles[candles.length - 1];
    if (!spot || Date.now() - last.t > GRANULARITIES[g] * 1000 * 2) return candles;
    return [...candles.slice(0, -1), { ...last, c: spot, h: Math.max(last.h, spot), l: Math.min(last.l, spot) }];
  }, [candles, spot, g]);

  const stepMs = GRANULARITIES[g] * 1000;
  const view = shown.slice(-90);
  const ma = useMemo(() => sma(shown, 20).slice(-view.length), [shown, view.length]);

  const { lo, hi } = useMemo(() => {
    if (!view.length) return { lo: 0, hi: 1 };
    let l = Math.min(...view.map((c) => c.l));
    let h = Math.max(...view.map((c) => c.h));
    const pad = (h - l) * 0.06 || 1;
    l -= pad;
    h += pad;
    return { lo: l, hi: h };
  }, [view]);

  const x = (i: number) => PAD.l + ((i + 0.5) / Math.max(1, view.length)) * (W - PAD.l - PAD.r);
  const y = (p: number) => PAD.t + (1 - (p - lo) / (hi - lo)) * (H - PAD.t - PAD.b);
  const bw = Math.max(2, ((W - PAD.l - PAD.r) / Math.max(1, view.length)) * 0.68);

  const marks = useMemo(() => {
    const out: Array<{ i: number; price: number; kind: "in" | "win" | "loss"; label: string }> = [];
    for (const p of positions) {
      const m = liveMarkets.find((k) => k.id === p.marketId);
      const entryIdx = candleIndexAt(view, p.entryAt, stepMs);
      if (entryIdx >= 0 && m?.openSpot != null) {
        out.push({ i: entryIdx, price: view[entryIdx].c, kind: "in", label: `${p.side === "yes" ? "Up" : "Down"} ${p.group} bought at ${Math.round(p.averageCost * 100)}¢` });
      }
      if (p.status === "settled" && p.settledAt) {
        const idx = candleIndexAt(view, p.settledAt, stepMs);
        if (idx >= 0) out.push({ i: idx, price: view[idx].c, kind: p.realized > 0 ? "win" : "loss", label: `${p.realized > 0 ? "Won" : "Lost"} $${Math.abs(p.realized).toFixed(2)}` });
      }
    }
    return out;
  }, [positions, liveMarkets, view, stepMs]);

  // open windows: where each one's reference price (the "open") sits, so you can see which side BTC is on
  const openLines = liveMarkets
    .filter((m) => m.status === "open" && m.openSpot != null && m.endAt > Date.now() && m.openSpot >= lo && m.openSpot <= hi)
    .slice(0, 6);

  const last = view[view.length - 1];
  const first = view[0];
  const change = last && first ? ((last.c - first.o) / first.o) * 100 : 0;
  const ticks = Array.from({ length: 5 }, (_, i) => lo + ((hi - lo) * i) / 4);

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Charts</h1>
          <p className="text-sm text-muted">
            BTC-USD candles with your trades on them. Dots mark where the desk bought and how each bet ended. Dashed lines are the open price of windows still running: BTC above the line means Up is winning.
          </p>
        </div>
        <div className="flex gap-1" role="tablist" aria-label="Candle size">
          {(Object.keys(GRANULARITIES) as Granularity[]).map((k) => (
            <button key={k} type="button" role="tab" aria-selected={g === k} onClick={() => setG(k)} className={`rounded-full px-3 py-1 text-sm ${g === k ? "bg-primary text-primary-fg" : "bg-raised text-muted"}`}>
              {k}
            </button>
          ))}
        </div>
      </header>

      <Panel
        title={`BTC-USD · ${g} candles`}
        action={last ? <Pill tone={change >= 0 ? "good" : "bad"}>{`${change >= 0 ? "+" : ""}${change.toFixed(2)}% over view`}</Pill> : undefined}
      >
        {loading && !view.length ? (
          <div className="grid h-64 place-items-center text-sm text-muted">Loading candles…</div>
        ) : !view.length ? (
          <p className="text-sm text-danger">{error ?? "No candles yet."}</p>
        ) : (
          <div className="overflow-x-auto">
            <svg viewBox={`0 0 ${W} ${H}`} className="min-w-[640px] w-full" role="img" aria-label={`BTC ${g} candlestick chart`}>
              {ticks.map((t) => (
                <g key={t}>
                  <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} stroke="currentColor" opacity={0.1} />
                  <text x={PAD.l - 6} y={y(t) + 4} textAnchor="end" fontSize={11} fill="currentColor" opacity={0.6}>{Math.round(t).toLocaleString("en-US")}</text>
                </g>
              ))}
              {openLines.map((m) => (
                <g key={m.id}>
                  <line x1={PAD.l} x2={W - PAD.r} y1={y(m.openSpot as number)} y2={y(m.openSpot as number)} stroke="#d6ee6b" strokeDasharray="5 4" opacity={0.55} />
                  <text x={W - PAD.r - 4} y={y(m.openSpot as number) - 3} textAnchor="end" fontSize={10} fill="#d6ee6b">{m.group} open</text>
                </g>
              ))}
              {view.map((c, i) => {
                const up = c.c >= c.o;
                const col = up ? "#7fd88a" : "#ff6b6b";
                return (
                  <g key={c.t}>
                    <line x1={x(i)} x2={x(i)} y1={y(c.h)} y2={y(c.l)} stroke={col} strokeWidth={1} />
                    <rect x={x(i) - bw / 2} y={Math.min(y(c.o), y(c.c))} width={bw} height={Math.max(1, Math.abs(y(c.o) - y(c.c)))} fill={col} />
                  </g>
                );
              })}
              <polyline fill="none" stroke="#7ab8ff" strokeWidth={1.4} opacity={0.9} points={ma.map((v, i) => (v == null ? null : `${x(i)},${y(v)}`)).filter(Boolean).join(" ")} />
              {marks.map((m, k) => (
                <g key={k}>
                  <title>{m.label}</title>
                  <circle cx={x(m.i)} cy={y(m.price)} r={m.kind === "in" ? 5 : 4} fill={m.kind === "loss" ? "#ff6b6b" : m.kind === "win" ? "#7fd88a" : "#101512"} stroke={m.kind === "in" ? "#d6ee6b" : "#101512"} strokeWidth={2} />
                </g>
              ))}
              {last && (
                <g>
                  <line x1={PAD.l} x2={W - PAD.r} y1={y(last.c)} y2={y(last.c)} stroke="currentColor" opacity={0.35} strokeDasharray="2 3" />
                  <rect x={0} y={y(last.c) - 9} width={PAD.l - 4} height={18} rx={4} fill="#d6ee6b" />
                  <text x={(PAD.l - 4) / 2} y={y(last.c) + 4} textAnchor="middle" fontSize={11} fontWeight={600} fill="#101512">{Math.round(last.c).toLocaleString("en-US")}</text>
                </g>
              )}
            </svg>
          </div>
        )}
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
          <span><span className="text-[#7ab8ff]">━</span> 20-candle average</span>
          <span><span className="text-[#d6ee6b]">◉</span> bought</span>
          <span><span className="text-[#7fd88a]">●</span> won</span>
          <span><span className="text-[#ff6b6b]">●</span> lost</span>
          <span><span className="text-[#d6ee6b]">╌</span> window open price</span>
          {error && view.length > 0 && <span className="text-danger">{error}</span>}
        </div>
      </Panel>
    </div>
  );
}
