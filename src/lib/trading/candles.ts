/** BTC candles for the Charts page. Pure helpers here; the fetch lives in candles-api.ts. */
export interface Candle {
  /** start of the candle, ms */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export const GRANULARITIES = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600 } as const;
export type Granularity = keyof typeof GRANULARITIES;

/** Coinbase returns [time(s), low, high, open, close, volume], newest first. Turn that into sorted, validated candles. */
export function parseCoinbaseCandles(raw: unknown): Candle[] {
  if (!Array.isArray(raw)) return [];
  const out: Candle[] = [];
  for (const r of raw) {
    if (!Array.isArray(r) || r.length < 6) continue;
    const [t, l, h, o, c, v] = r.map(Number);
    if (![t, l, h, o, c].every(Number.isFinite) || h < l || o <= 0 || c <= 0) continue;
    out.push({ t: t * 1000, o, h, l, c, v: Number.isFinite(v) ? v : 0 });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Simple moving average of closes (null until enough candles). */
export function sma(candles: Candle[], n: number): Array<number | null> {
  return candles.map((_, i) => (i + 1 < n ? null : candles.slice(i + 1 - n, i + 1).reduce((a, x) => a + x.c, 0) / n));
}

/** Where to draw a trade on the chart: the candle that contains the time. */
export function candleIndexAt(candles: Candle[], ts: number, stepMs: number): number {
  if (!candles.length || ts < candles[0].t || ts >= candles[candles.length - 1].t + stepMs) return -1;
  let lo = 0;
  let hi = candles.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (candles[mid].t <= ts) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
