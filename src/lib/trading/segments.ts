/**
 * Learning from your own settled trades: which kind of trade actually pays, and which does not.
 *
 * A segment is a window length plus the price band you paid (for example "5m at 75-85¢"). With enough real settled
 * trades in it we can say, with a stated confidence, whether it makes money after fees. The desk then
 *   - blocks a segment whose profit is confidently below zero (so it stops repeating a proven loser),
 *   - sizes down a segment that is merely not paying yet,
 *   - sizes up (a little) a segment that is confidently paying.
 * Small segments are never judged: they flip back and forth. This only reads history, it never invents an edge.
 */
import type { ScoreRow } from "./types.ts";

export const MIN_SEGMENT_TRADES = 25;
export const PRICE_BANDS: Array<[number, number, string]> = [[0, 0.65, "up to 65¢"], [0.65, 0.75, "65-75¢"], [0.75, 0.85, "75-85¢"], [0.85, 0.92, "85-92¢"], [0.92, 1.01, "92¢+"]];

export const bandOf = (price: number) => PRICE_BANDS.find(([lo, hi]) => price >= lo && price < hi) ?? PRICE_BANDS[PRICE_BANDS.length - 1];

export interface SegmentStat {
  key: string;
  group: string;
  band: string;
  n: number;
  mean: number;
  /** one-sided 90% bounds on expected profit per trade */
  low90: number;
  high90: number;
  verdict: "winning" | "losing" | "unproven" | "too few";
}

export interface SegmentRead {
  scale: number;
  block: string | null;
}

const key = (group: string, band: string) => `${group}|${band}`;

export function learnSegments(scores: ScoreRow[]): Map<string, SegmentStat> {
  const rows = scores.filter((s) => s.official && s.yesWon != null && s.kind === "live");
  const by = new Map<string, number[]>();
  for (const r of rows) {
    const k = key(r.group, bandOf(r.entryPrice)[2]);
    by.set(k, [...(by.get(k) ?? []), r.pnl]);
  }
  const out = new Map<string, SegmentStat>();
  for (const [k, pnls] of by) {
    const [group, band] = k.split("|");
    const n = pnls.length;
    const mean = pnls.reduce((a, b) => a + b, 0) / n;
    const variance = n > 1 ? pnls.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : 0;
    const se = Math.sqrt(variance / n);
    const low90 = mean - 1.2816 * se;
    const high90 = mean + 1.2816 * se;
    const verdict: SegmentStat["verdict"] = n < MIN_SEGMENT_TRADES ? "too few" : high90 < 0 ? "losing" : low90 > 0 ? "winning" : "unproven";
    out.set(k, { key: k, group, band, n, mean, low90, high90, verdict });
  }
  return out;
}

/** What the desk should do for a window of this group at this executable price. */
export function readSegment(stats: Map<string, SegmentStat>, group: string, price: number): SegmentRead {
  const band = bandOf(price)[2];
  const s = stats.get(key(group, band));
  if (!s || s.verdict === "too few") return { scale: 1, block: null };
  if (s.verdict === "losing") {
    return { scale: 0, block: `Learned from your own trades: ${group} windows bought at ${band} have lost $${Math.abs(s.mean).toFixed(2)} per trade over ${s.n} trades, confidently below zero. Skipping until the numbers change` };
  }
  if (s.verdict === "winning") return { scale: 1.2, block: null };
  return { scale: s.mean <= 0 ? 0.6 : 1, block: null };
}
