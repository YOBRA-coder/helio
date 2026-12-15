/** Pure summaries of weather bets and the scorecard, for the Weather page and tests. */
import type { WeatherBetRow } from "../trading/types.ts";
import type { Board, WScore } from "./desk.ts";

export interface BetSummary {
  pnl: number;
  settled: number;
  wins: number;
  open: number;
  openCost: number;
  winRate: number | null;
  avgWin: number | null;
  avgLoss: number | null;
  profitFactor: number | null;
  expectancy: number | null;
  maxDrawdown: number;
  fees: number;
}

export function summarizeBets(bets: ReadonlyArray<WeatherBetRow>): BetSummary {
  const settled = bets.filter((b) => b.status === "settled");
  const open = bets.filter((b) => b.status === "open");
  const wins = settled.filter((b) => b.pnl > 0);
  const losses = settled.filter((b) => b.pnl <= 0);
  const gw = wins.reduce((s, b) => s + b.pnl, 0);
  const gl = losses.reduce((s, b) => s + Math.abs(b.pnl), 0);
  const pnl = settled.reduce((s, b) => s + b.pnl, 0);
  let peak = 0;
  let cum = 0;
  let dd = 0;
  for (const b of [...settled].sort((a, c) => (a.settledAt ?? 0) - (c.settledAt ?? 0))) {
    cum += b.pnl;
    peak = Math.max(peak, cum);
    dd = Math.max(dd, peak - cum);
  }
  const r = (x: number) => Math.round(x * 100) / 100;
  return {
    pnl: r(pnl), settled: settled.length, wins: wins.length, open: open.length, openCost: r(open.reduce((s, b) => s + b.cost, 0)),
    winRate: settled.length ? wins.length / settled.length : null, avgWin: wins.length ? r(gw / wins.length) : null, avgLoss: losses.length ? r(gl / losses.length) : null,
    profitFactor: gl > 0 ? Math.round((gw / gl) * 100) / 100 : gw > 0 ? null : null, expectancy: settled.length ? r(pnl / settled.length) : null, maxDrawdown: r(dd),
    fees: r(settled.reduce((s, b) => s + b.fee * b.quantity, 0)),
  };
}

/** Cumulative P&L after each settled bet. */
export function pnlCurve(bets: ReadonlyArray<WeatherBetRow>): Array<{ t: number; cum: number }> {
  let cum = 0;
  return [...bets]
    .filter((b) => b.status === "settled" && b.settledAt != null)
    .sort((a, b) => (a.settledAt ?? 0) - (b.settledAt ?? 0))
    .map((b) => {
      cum += b.pnl;
      return { t: b.settledAt as number, cum: Math.round(cum * 100) / 100 };
    });
}

export interface Slice {
  key: string;
  n: number;
  pnl: number;
  winRate: number | null;
}

export function sliceBy(bets: ReadonlyArray<WeatherBetRow>, pick: (b: WeatherBetRow) => string): Slice[] {
  const m = new Map<string, WeatherBetRow[]>();
  for (const b of bets.filter((x) => x.status === "settled")) m.set(pick(b), [...(m.get(pick(b)) ?? []), b]);
  return [...m.entries()].map(([key, rows]) => ({ key, n: rows.length, pnl: Math.round(rows.reduce((s, b) => s + b.pnl, 0) * 100) / 100, winRate: rows.filter((b) => b.pnl > 0).length / rows.length })).sort((a, b) => a.pnl - b.pnl);
}

/** What the open bets are worth if the model is right, and the best and worst case. */
export function openOutlook(bets: ReadonlyArray<WeatherBetRow>) {
  const open = bets.filter((b) => b.status === "open");
  let expected = 0;
  let best = 0;
  let worst = 0;
  for (const b of open) {
    const p = b.side === "yes" ? b.pUsed : 1 - b.pUsed;
    expected += p * b.quantity - b.cost;
    best += b.quantity - b.cost;
    worst -= b.cost;
  }
  const r = (x: number) => Math.round(x * 100) / 100;
  return { n: open.length, expected: r(expected), best: r(best), worst: r(worst) };
}

export interface CalBin {
  lo: number;
  hi: number;
  n: number;
  /** average model probability, average market probability, share that actually resolved Yes */
  model: number;
  market: number;
  hit: number;
}

/** Reliability table: when the model said X%, how often did Yes win, and how did the market do? */
export function calibration(scores: ReadonlyArray<WScore>, edges = [0, 0.1, 0.25, 0.4, 0.6, 0.75, 0.9, 1.0001]): CalBin[] {
  const done = scores.filter((s) => s.yes != null);
  const out: CalBin[] = [];
  for (let i = 0; i < edges.length - 1; i += 1) {
    const rows = done.filter((s) => s.pModel >= edges[i] && s.pModel < edges[i + 1]);
    if (!rows.length) continue;
    out.push({ lo: edges[i], hi: Math.min(1, edges[i + 1]), n: rows.length, model: rows.reduce((s, r) => s + r.pModel, 0) / rows.length, market: rows.reduce((s, r) => s + r.pMarket, 0) / rows.length, hit: rows.filter((r) => r.yes).length / rows.length });
  }
  return out;
}

export const REASON_LABEL: Record<string, string> = {
  trade: "Bet placed or ready", holding: "Already holding", "no-edge": "Market already priced it", "thin-edge": "Edge too thin after fees", disagree: "Model vs market gap too wide", price: "Price or liquidity", spread: "Spread too wide",
  data: "Missing live data", limits: "Limits or balance", off: "Switched off", far: "Wrong day", event: "Better bucket exists",
};

/** How many priced buckets fell into each "why not" reason. */
export function reasonCounts(board: Board | null): Array<{ reason: string; label: string; n: number }> {
  const m = new Map<string, number>();
  for (const g of board?.groups ?? []) for (const r of g.rows) if (r.daysAhead >= 0) m.set(r.reason, (m.get(r.reason) ?? 0) + 1);
  return [...m.entries()].map(([reason, n]) => ({ reason, label: REASON_LABEL[reason] ?? reason, n })).sort((a, b) => b.n - a.n);
}
