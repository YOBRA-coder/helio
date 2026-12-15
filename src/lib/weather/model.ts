/**
 * Weather probability model for "highest temperature" markets (whole-degree Fahrenheit buckets).
 *
 * What the reference projects did: count the share of forecast-ensemble members above a threshold. That is a start, but
 * ensemble spread is usually too narrow (it under-states the real error), it ignores that settlement is a whole-degree
 * reading, and it ignores what the day has already done. This model:
 *   1. centres on the ensemble mean plus a learned per-city bias,
 *   2. widens the spread to at least the typical real forecast error for how far ahead the day is,
 *   3. turns that into whole-degree bucket probabilities (a reading of 45 means the true value was 44.5 to 45.5),
 *   4. blends it 50/50 with the smoothed share of members in the bucket, so a lopsided ensemble still counts,
 *   5. for today's market, conditions on the highest reading so far (the final high can only be at or above it).
 * It is a model, not a fact: the paper desk scores it against the market and learns how much to trust it.
 */
import { normalCdf } from "../trading/engine.ts";

/** A contract on the whole-degree daily high. Bounds are inclusive integers; null means open-ended. */
export interface Bucket {
  lo: number | null;
  hi: number | null;
}

export const bucketLabel = (b: Bucket) => (b.lo != null && b.hi != null ? (b.lo === b.hi ? `${b.lo}°` : `${b.lo}–${b.hi}°`) : b.lo != null ? `${b.lo}° or higher` : b.hi != null ? `${b.hi}° or lower` : "any");

/** Typical real error of a daily-high forecast (°F) by days ahead; the ensemble spread is never allowed to be narrower. */
export function sigmaFloor(daysAhead: number): number {
  if (daysAhead <= 0) return 1.1;
  if (daysAhead === 1) return 2.0;
  if (daysAhead === 2) return 2.6;
  return 3.2;
}

export interface ForecastInput {
  /** each ensemble member's forecast daily high, °F */
  members: number[];
  /** learned correction for this city (actual minus forecast mean), °F */
  bias?: number;
  daysAhead: number;
  /** highest reading so far today (°F) and the local hour (0-23), for the same-day market only */
  maxSoFar?: number | null;
  localHour?: number | null;
}

export interface Dist {
  mu: number;
  sigma: number;
  members: number;
  /** whole-degree probabilities, index = degrees from `base` */
  base: number;
  probs: number[];
  /** how lopsided the ensemble is, 0.5 split .. 1 unanimous */
  agreement: number;
}

const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
const sd = (a: number[]) => {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
};

/** P(reading == t) for a normal true temperature rounded to a whole degree. */
const pInt = (t: number, mu: number, s: number) => normalCdf((t + 0.5 - mu) / s) - normalCdf((t - 0.5 - mu) / s);

export function buildDist(inp: ForecastInput): Dist | null {
  const m = inp.members.filter((x) => Number.isFinite(x));
  if (m.length < 3) return null;
  const mu = mean(m) + (inp.bias ?? 0);
  // ensembles are over-confident: inflate their spread, then never go below the real-world error floor
  let sigma = Math.max(sd(m) * 1.25, sigmaFloor(inp.daysAhead));
  const hasObs = inp.maxSoFar != null && Number.isFinite(inp.maxSoFar) && inp.daysAhead <= 0;
  // late in the day the high is mostly decided: the remaining uncertainty shrinks
  if (inp.daysAhead <= 0 && inp.localHour != null) {
    if (inp.localHour >= 18) sigma = Math.min(sigma, 0.7);
    else if (inp.localHour >= 16) sigma = Math.min(sigma, 1.0);
  }
  const lo = Math.floor(Math.min(mu - 5 * sigma, ...m) - 2);
  const hi = Math.ceil(Math.max(mu + 5 * sigma, ...m) + 2);
  const probs: number[] = [];
  const floorT = hasObs ? Math.round(inp.maxSoFar as number) : -Infinity;
  for (let t = lo; t <= hi; t += 1) {
    if (t < floorT) {
      probs.push(0);
      continue;
    }
    const parametric = pInt(t, mu, sigma);
    // smoothed empirical share of members (kernel width 0.8F) so a lopsided ensemble still counts
    const kernel = m.reduce((s, x) => s + pInt(t, x + (inp.bias ?? 0), 0.8), 0) / m.length;
    probs.push(0.5 * parametric + 0.5 * kernel);
  }
  // normalise (and, for today, renormalise over readings that are still possible)
  const total = probs.reduce((s, x) => s + x, 0);
  if (!(total > 0)) return null;
  const norm = probs.map((x) => x / total);
  const med = [...m].sort((a, b) => a - b)[Math.floor(m.length / 2)];
  const above = m.filter((x) => x > med).length / m.length;
  return { mu, sigma, members: m.length, base: lo, probs: norm, agreement: Math.max(above, 1 - above) };
}

export function bucketProb(d: Dist, b: Bucket): number {
  let p = 0;
  for (let i = 0; i < d.probs.length; i += 1) {
    const t = d.base + i;
    if ((b.lo == null || t >= b.lo) && (b.hi == null || t <= b.hi)) p += d.probs[i];
  }
  return Math.min(1, Math.max(0, p));
}

export interface WeatherCosts {
  /** taker fee: coefficient * price * (1 - price) per contract (Kalshi 0.07). 0 = no fee. */
  feeCoef: number;
  slippage: number;
}

export const feePerContract = (price: number, c: WeatherCosts) => c.feeCoef * price * (1 - price);

export interface EdgeRead {
  side: "yes" | "no";
  price: number;
  /** model probability that THIS side wins */
  pWin: number;
  /** expected profit per contract after fee and slippage */
  edge: number;
  /** fraction of bankroll that maximises growth if pWin were exactly right */
  kelly: number;
}

/**
 * Best side at the quoted prices. `pYes` should already be the model blended toward the market (see trustBlend).
 * yesAsk is what buying Yes costs; noAsk is what buying No costs (1 - yesBid on a one-book market).
 */
export function readEdge(pYes: number, yesAsk: number, noAsk: number, costs: WeatherCosts): EdgeRead {
  const yPx = Math.min(0.99, yesAsk + costs.slippage);
  const nPx = Math.min(0.99, noAsk + costs.slippage);
  const yEdge = pYes - yPx - feePerContract(yPx, costs);
  const nEdge = 1 - pYes - nPx - feePerContract(nPx, costs);
  const yes = yEdge >= nEdge;
  const price = yes ? yPx : nPx;
  const pWin = yes ? pYes : 1 - pYes;
  const edge = yes ? yEdge : nEdge;
  const cost = price + feePerContract(price, costs);
  // growth-optimal fraction for a bet costing `cost` that pays 1: f = (p - cost) / (1 - cost)
  const kelly = cost < 1 ? Math.max(0, (pWin - cost) / (1 - cost)) : 0;
  return { side: yes ? "yes" : "no", price, pWin, edge, kelly };
}

/** Pull the model toward the market by how much the desk has learned to trust it (0..1). */
export const trustBlend = (pModel: number, pMarket: number, w: number) => Math.min(0.995, Math.max(0.005, pMarket + Math.min(1, Math.max(0, w)) * (pModel - pMarket)));

/** Brier score of a list of [probability of yes, yes won]. */
export const brier = (rows: Array<[number, boolean]>) => (rows.length ? rows.reduce((s, [p, y]) => s + (p - (y ? 1 : 0)) ** 2, 0) / rows.length : null);

/** Fit the trust weight (0..1) that minimises Brier on settled markets; 0.3 until there is enough data. */
export function fitTrust(rows: Array<{ pModel: number; pMarket: number; yes: boolean }>): { w: number; n: number; modelBrier: number | null; marketBrier: number | null; blendBrier: number | null } {
  const n = rows.length;
  const modelBrier = brier(rows.map((r) => [r.pModel, r.yes]));
  const marketBrier = brier(rows.map((r) => [r.pMarket, r.yes]));
  if (n < 20) return { w: 0.3, n, modelBrier, marketBrier, blendBrier: null };
  let best = { w: 0.3, b: Infinity };
  for (let w = 0; w <= 1.0001; w += 0.05) {
    const b = brier(rows.map((r) => [trustBlend(r.pModel, r.pMarket, w), r.yes])) ?? Infinity;
    if (b < best.b) best = { w, b };
  }
  // shrink toward 0.3 when the sample is small so a lucky streak cannot flip the desk to full trust
  const shrink = Math.min(1, n / 120);
  const w = 0.3 + (best.w - 0.3) * shrink;
  return { w, n, modelBrier, marketBrier, blendBrier: best.b };
}
