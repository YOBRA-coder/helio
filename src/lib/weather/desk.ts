/**
 * The weather paper desk: scans Kalshi and Polymarket daily-high markets, prices every bucket with the model, and places
 * PAPER bets when the edge survives fees, a price band, the learned trust weight and exposure limits. It keeps its own
 * small bankroll and its own record, separate from the BTC desk, and learns how far to trust the model from settled
 * markets (Brier score against the market price).
 */
import { CITIES, daysBetween, localClock } from "./cities.ts";
import { fetchEnsembleHighs, fetchMaxSoFar } from "./forecast.ts";
import { fetchKalshiWeather, fetchPolymarketWeather, fetchWeatherResult, type WeatherMarket } from "./markets.ts";
import { bucketLabel, bucketProb, buildDist, feePerContract, fitTrust, readEdge, trustBlend, type Dist, type WeatherCosts } from "./model.ts";

export interface WeatherConfig {
  enabled: boolean;
  startingCash: number;
  /** stake cap per bet and open exposure, dollars */
  maxStake: number;
  maxExposure: number;
  /** quarter-Kelly by default */
  kellyFraction: number;
  minEdge: number;
  /** only buy a side priced between these */
  minPrice: number;
  maxPrice: number;
  maxSpread: number;
  minLiquidity: number;
  kalshiFee: number;
  polyFee: number;
  slippage: number;
}

export const DEFAULT_WEATHER: WeatherConfig = {
  enabled: true, startingCash: 1000, maxStake: 25, maxExposure: 150, kellyFraction: 0.25, minEdge: 0.04, minPrice: 0.08, maxPrice: 0.92,
  maxSpread: 0.08, minLiquidity: 0, kalshiFee: 0.07, polyFee: 0, slippage: 0.01,
};

export interface WeatherBet {
  id: string;
  platform: "kalshi" | "polymarket";
  marketId: string;
  resultKey: string;
  title: string;
  city: string;
  date: string;
  bucket: string;
  side: "yes" | "no";
  price: number;
  fee: number;
  quantity: number;
  cost: number;
  /** model prob of Yes at entry, market mid at entry, blended prob used */
  pModel: number;
  pMarket: number;
  pUsed: number;
  edge: number;
  at: number;
  status: "open" | "settled";
  yesWon: boolean | null;
  pnl: number;
  settledAt: number | null;
}

export interface WeatherState {
  cfg: WeatherConfig;
  cash: number;
  bets: WeatherBet[];
  /** every priced market at entry, for learning (kept short) */
  scores: Array<{ at: number; marketId: string; platform: string; pModel: number; pMarket: number; yes: boolean | null }>;
  trust: number;
  trustInfo: { n: number; modelBrier: number | null; marketBrier: number | null; blendBrier: number | null };
  /** learned correction per city key, °F (actual minus forecast mean) */
  bias: Record<string, number>;
  lastScanAt: number;
  scanError: string | null;
}

export const newWeatherState = (cfg: WeatherConfig = DEFAULT_WEATHER): WeatherState => ({ cfg, cash: cfg.startingCash, bets: [], scores: [], trust: 0.3, trustInfo: { n: 0, modelBrier: null, marketBrier: null, blendBrier: null }, bias: {}, lastScanAt: 0, scanError: null });

export interface BoardRow {
  m: WeatherMarket;
  label: string;
  daysAhead: number;
  pModel: number;
  pMarket: number;
  pUsed: number;
  side: "yes" | "no";
  price: number;
  edge: number;
  /** "trade", or the plain-words reason there is none */
  verdict: string;
  actionable: boolean;
  stake: number;
}

export interface BoardGroup {
  key: string;
  platform: string;
  city: string;
  cityKey: string;
  date: string;
  station: string;
  daysAhead: number;
  mu: number;
  sigma: number;
  members: number;
  maxSoFar: number | null;
  obsSource: string | null;
  note: string | null;
  rows: BoardRow[];
}

export interface Board {
  at: number;
  groups: BoardGroup[];
  errors: string[];
}

const costsFor = (cfg: WeatherConfig, platform: string): WeatherCosts => ({ feeCoef: platform === "kalshi" ? cfg.kalshiFee : cfg.polyFee, slippage: cfg.slippage });

/** Decide one market. Pure, so it can be tested without any network. */
export function judge(m: WeatherMarket, d: Dist, daysAhead: number, st: WeatherState, exposure: number, haveBet: boolean): BoardRow {
  const cfg = st.cfg;
  const pModel = bucketProb(d, m.bucket);
  const pMarket = (m.yesBid + m.yesAsk) / 2;
  const pUsed = trustBlend(pModel, pMarket, st.trust);
  const c = costsFor(cfg, m.platform);
  const e = readEdge(pUsed, m.yesAsk, 1 - m.yesBid, c);
  let verdict = "trade";
  const spread = m.yesAsk - m.yesBid;
  if (st.cfg.enabled === false) verdict = "Weather desk is switched off";
  else if (haveBet) verdict = "Already holding this market";
  else if (daysAhead < 0) verdict = "Day already over: waiting for the result";
  else if (daysAhead > 2) verdict = "Too far ahead: forecasts this far out are not reliable enough to bet on";
  else if (m.liquidity > 0 && m.liquidity < cfg.minLiquidity) verdict = "Too little liquidity";
  else if (spread > cfg.maxSpread) verdict = `Spread is ${Math.round(spread * 100)}¢: too wide to enter without losing the edge`;
  else if (e.price < cfg.minPrice || e.price > cfg.maxPrice) verdict = `Price ${Math.round(e.price * 100)}¢ is outside the ${Math.round(cfg.minPrice * 100)}–${Math.round(cfg.maxPrice * 100)}¢ band (long shots and near-certainties are where forecasts overreach)`;
  else if (e.edge < cfg.minEdge) verdict = e.edge <= 0 ? `No edge: the market (${Math.round(pMarket * 100)}%) is at or beyond the model (${Math.round(pUsed * 100)}% after trust blending)` : `Edge ${(e.edge * 100).toFixed(1)}¢ after fees is under your ${(cfg.minEdge * 100).toFixed(0)}¢ minimum`;
  let stake = 0;
  if (verdict === "trade") {
    const room = Math.max(0, cfg.maxExposure - exposure);
    const want = Math.min(cfg.maxStake, st.cash * e.kelly * cfg.kellyFraction, room, st.cash);
    stake = Math.round(want * 100) / 100;
    if (stake < 1) {
      verdict = room < 1 ? "Open exposure limit reached" : st.cash < 1 ? "Weather paper balance is spent" : "Kelly size is under $1: edge is too thin for the bankroll";
      stake = 0;
    }
  }
  return { m, label: bucketLabel(m.bucket), daysAhead, pModel, pMarket, pUsed, side: e.side, price: e.price, edge: e.edge, verdict, actionable: verdict === "trade", stake };
}

const exposureOf = (st: WeatherState) => st.bets.filter((b) => b.status === "open").reduce((s, b) => s + b.cost, 0);

/** One scan: fetch markets and forecasts, price everything, return the board (no side effects). */
export async function buildBoard(st: WeatherState, now: number): Promise<{ board: Board; markets: WeatherMarket[] }> {
  const errors: string[] = [];
  const [k, p] = await Promise.all([fetchKalshiWeather(now), fetchPolymarketWeather(now)]);
  if (k.error) errors.push(`Kalshi: ${k.error}`);
  if (p.error) errors.push(`Polymarket: ${p.error}`);
  const markets = [...k.markets, ...p.markets];
  const groups = new Map<string, WeatherMarket[]>();
  for (const m of markets) {
    const key = `${m.platform}|${m.city.key}|${m.date}`;
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  const out: BoardGroup[] = [];
  const exposure = exposureOf(st);
  let pending = 0;
  for (const [key, ms] of groups) {
    const first = ms[0];
    const clock = localClock(first.city.tz, now);
    const daysAhead = daysBetween(clock.date, first.date);
    const station = first.platform === "kalshi" ? first.city.kalshi : first.city.polymarket;
    let members: number[] = [];
    let obs: { max: number | null; source: string } = { max: null, source: "none" };
    let note: string | null = null;
    try {
      if (daysAhead >= 0 && daysAhead <= 3) members = await fetchEnsembleHighs(station, first.city.tz, first.date);
      if (daysAhead === 0) obs = await fetchMaxSoFar(station, first.city.tz, first.date, clock.hour);
    } catch (e) {
      note = `Forecast unavailable: ${e instanceof Error ? e.message : "error"}`;
    }
    const d = buildDist({ members, bias: st.bias[first.city.key] ?? 0, daysAhead, maxSoFar: daysAhead === 0 ? obs.max : null, localHour: clock.hour });
    pending += 1;
    if (!d) {
      out.push({ key, platform: first.platform, city: first.city.name, cityKey: first.city.key, date: first.date, station: `${station.icao} ${station.label}`, daysAhead, mu: 0, sigma: 0, members: 0, maxSoFar: null, obsSource: null, note: note ?? (daysAhead < 0 ? "Day is over; waiting for the result" : "No forecast for this day yet"), rows: [] });
      continue;
    }
    const rows = ms
      .sort((a, b) => (a.bucket.lo ?? -999) - (b.bucket.lo ?? -999))
      .map((m) => judge(m, d, daysAhead, st, exposure, st.bets.some((b) => b.status === "open" && b.marketId === m.id)));
    out.push({ key, platform: first.platform, city: first.city.name, cityKey: first.city.key, date: first.date, station: `${station.icao} ${station.label}`, daysAhead, mu: d.mu, sigma: d.sigma, members: d.members, maxSoFar: daysAhead === 0 ? obs.max : null, obsSource: daysAhead === 0 ? obs.source : null, note, rows });
  }
  void pending;
  out.sort((a, b) => a.date.localeCompare(b.date) || a.city.localeCompare(b.city) || a.platform.localeCompare(b.platform));
  return { board: { at: now, groups: out, errors }, markets };
}

/** Place paper bets for every actionable row (best edge first), re-checking exposure as it goes. */
export function placeBets(st: WeatherState, board: Board, now: number): WeatherState {
  if (!st.cfg.enabled) return st;
  let cash = st.cash;
  const bets = [...st.bets];
  const scores = [...st.scores];
  let exposure = exposureOf(st);
  const cands = board.groups.flatMap((g) => g.rows).filter((r) => r.actionable).sort((a, b) => b.edge - a.edge);
  for (const r of cands) {
    if (bets.some((b) => b.status === "open" && b.marketId === r.m.id)) continue;
    const c = costsFor(st.cfg, r.m.platform);
    const fee = feePerContract(r.price, c);
    const unit = r.price + fee;
    const room = Math.max(0, st.cfg.maxExposure - exposure);
    const budget = Math.min(r.stake, room, cash);
    const qty = Math.floor((budget / unit) * 100) / 100;
    if (qty < 1) continue;
    const cost = Math.round(qty * unit * 100) / 100;
    cash -= cost;
    exposure += cost;
    bets.push({
      id: `wx-${now}-${bets.length}`, platform: r.m.platform, marketId: r.m.id, resultKey: r.m.resultKey, title: r.m.title, city: r.m.city.name, date: r.m.date, bucket: r.label,
      side: r.side, price: r.price, fee, quantity: qty, cost, pModel: r.pModel, pMarket: r.pMarket, pUsed: r.pUsed, edge: r.edge, at: now, status: "open", yesWon: null, pnl: 0, settledAt: null,
    });
    scores.push({ at: now, marketId: r.m.id, platform: r.m.platform, pModel: r.pModel, pMarket: r.pMarket, yes: null });
  }
  return { ...st, cash: Math.round(cash * 100) / 100, bets: bets.slice(-1500), scores: scores.slice(-3000) };
}

/** Ask the venues about every open bet; book the ones that have resolved. */
export async function settleBets(st: WeatherState, now: number): Promise<WeatherState> {
  const open = st.bets.filter((b) => b.status === "open");
  if (!open.length) return st;
  const res = await Promise.all(open.map(async (b) => [b.id, await fetchWeatherResult(b.platform, b.resultKey)] as const));
  const won = new Map(res);
  let cash = st.cash;
  const bets = st.bets.map((b) => {
    const y = won.get(b.id);
    if (b.status !== "open" || y == null) return b;
    const wins = b.side === "yes" ? y : !y;
    const payout = wins ? b.quantity : 0;
    cash += payout;
    return { ...b, status: "settled" as const, yesWon: y, pnl: Math.round((payout - b.cost) * 100) / 100, settledAt: now };
  });
  const yes = new Map(bets.filter((b) => b.status === "settled").map((b) => [b.marketId, b.yesWon] as const));
  const scores = st.scores.map((s) => (s.yes == null && yes.has(s.marketId) ? { ...s, yes: yes.get(s.marketId) ?? null } : s));
  const fit = fitTrust(scores.filter((s) => s.yes != null).map((s) => ({ pModel: s.pModel, pMarket: s.pMarket, yes: s.yes as boolean })));
  return { ...st, cash: Math.round(cash * 100) / 100, bets, scores, trust: fit.w, trustInfo: { n: fit.n, modelBrier: fit.modelBrier, marketBrier: fit.marketBrier, blendBrier: fit.blendBrier } };
}

export interface WeatherSummary {
  equity: number;
  pnl: number;
  settled: number;
  wins: number;
  open: number;
  exposure: number;
  winRate: number | null;
}

export function summarizeWeather(st: WeatherState): WeatherSummary {
  const settled = st.bets.filter((b) => b.status === "settled");
  const open = st.bets.filter((b) => b.status === "open");
  const exposure = open.reduce((s, b) => s + b.cost, 0);
  const pnl = settled.reduce((s, b) => s + b.pnl, 0);
  return { equity: Math.round((st.cash + exposure) * 100) / 100, pnl: Math.round(pnl * 100) / 100, settled: settled.length, wins: settled.filter((b) => b.pnl > 0).length, open: open.length, exposure: Math.round(exposure * 100) / 100, winRate: settled.length ? settled.filter((b) => b.pnl > 0).length / settled.length : null };
}

export { CITIES };
