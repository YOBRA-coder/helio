/**
 * The weather desk. It scans Kalshi and Polymarket daily-high markets, prices every bucket, and places PAPER bets from
 * the SAME account as the BTC desk: same cash, same limits (Limits page), same kill switch, same drawdown breaker.
 * Bets live in the shared ledger (DeskCore.weatherBets); this file keeps only what the weather side must remember:
 * its settings, what it has learned about the forecasts, and the scorecard.
 *
 * What went wrong in the first version (six settled bets, six losses): it priced TODAY's markets from a full-day
 * forecast, without the readings already recorded at the station, and then trusted a model that disagreed with a liquid
 * market by 50+ points. A market that far from the model is nearly always right about something the model cannot see.
 * Now: today's markets need a live station reading, huge disagreements are refused (and shown), one bet per event,
 * and the model must earn trust on every market it prices (not only the ones it bet on).
 */
import type { WeatherBetRow } from "../trading/types.ts";
import { CITIES, daysBetween, localClock, type City } from "./cities.ts";
import { getDayForecast, getMaxSoFar, getObservedHigh, type ForecastSource, type Reading } from "./forecast.ts";
import { fetchKalshiWeather, fetchPolymarketWeather, fetchWeatherResult, type WeatherMarket } from "./markets.ts";
import { bucketLabel, bucketProb, buildDist, feePerContract, fitTrust, readEdge, sigmaFloor, trustBlend, type Dist, type WeatherCosts } from "./model.ts";

export type WeatherBet = WeatherBetRow;

export interface WeatherConfig {
  enabled: boolean;
  /** caps for one bet and for all open weather bets; the shared Limits page caps still apply on top */
  maxStake: number;
  maxExposure: number;
  /** fraction of the growth-optimal (Kelly) size to use */
  kellyFraction: number;
  minEdge: number;
  minPrice: number;
  maxPrice: number;
  maxSpread: number;
  minLiquidity: number;
  kalshiFee: number;
  polyFee: number;
  slippage: number;
  /** refuse when model and market differ by more than this (probability points): more likely our data is wrong */
  maxDisagree: number;
  /** today's markets are priced by live readings; without one we cannot know the day so far */
  requireReadingToday: boolean;
  /** buckets of the same day move together, so one bet per event */
  maxPerEvent: number;
  maxDaysAhead: number;
}

export const DEFAULT_WEATHER: WeatherConfig = {
  enabled: true, maxStake: 10, maxExposure: 60, kellyFraction: 0.2, minEdge: 0.05, minPrice: 0.08, maxPrice: 0.92, maxSpread: 0.08, minLiquidity: 0,
  kalshiFee: 0.07, polyFee: 0, slippage: 0.01, maxDisagree: 0.25, requireReadingToday: true, maxPerEvent: 1, maxDaysAhead: 2,
};

/** One priced market remembered for learning. Kept for markets the desk did NOT bet on too, so trust is learned without selection bias. */
export interface WScore {
  id: string;
  platform: "kalshi" | "polymarket";
  resultKey: string;
  city: string;
  date: string;
  label: string;
  daysAhead: number;
  pModel: number;
  pMarket: number;
  at: number;
  yes: boolean | null;
  checkedAt: number;
  bet: boolean;
}

/** Bump when the saved shape changes. Older files are not read as if they were current: they are started fresh. */
export const WEATHER_STATE_VERSION = 2;

export interface WeatherState {
  /** shape version of this saved state */
  v: number;
  cfg: WeatherConfig;
  scores: WScore[];
  trust: number;
  trustInfo: { n: number; modelBrier: number | null; marketBrier: number | null; blendBrier: number | null };
  /** learned correction per station: actual minus forecast mean (°F), with how many days it rests on */
  bias: Record<string, { b: number; n: number }>;
  /** the last day-ahead forecast mean per station and day, kept until the day is over so the error can be measured */
  fc: Record<string, { mu: number; at: number }>;
  biasDone: Record<string, true>;
  lastScanAt: number;
  scanError: string | null;
  counts: { kalshi: number; polymarket: number };
}

/**
 * A state read from disk, made safe: anything from an older version (0.7 kept bets and a private balance here, with a
 * different shape and looser limits) is dropped and replaced by a fresh, current state instead of being half-read.
 */
export function normalizeState(raw: unknown): WeatherState | null {
  const r = raw as Partial<WeatherState> | null;
  if (!r || typeof r !== "object" || r.v !== WEATHER_STATE_VERSION) return null;
  const base = newWeatherState();
  return {
    ...base,
    ...r,
    cfg: { ...DEFAULT_WEATHER, ...(r.cfg ?? {}) },
    scores: Array.isArray(r.scores) ? r.scores : [],
    bias: r.bias && typeof r.bias === "object" ? r.bias : {},
    fc: r.fc && typeof r.fc === "object" ? r.fc : {},
    biasDone: r.biasDone && typeof r.biasDone === "object" ? r.biasDone : {},
    counts: { kalshi: Number(r.counts?.kalshi) || 0, polymarket: Number(r.counts?.polymarket) || 0 },
    trustInfo: { ...base.trustInfo, ...(r.trustInfo ?? {}) },
    trust: Number.isFinite(r.trust) ? (r.trust as number) : base.trust,
  };
}

export const newWeatherState = (cfg: WeatherConfig = DEFAULT_WEATHER): WeatherState => ({
  v: WEATHER_STATE_VERSION, cfg, scores: [], trust: 0.2, trustInfo: { n: 0, modelBrier: null, marketBrier: null, blendBrier: null }, bias: {}, fc: {}, biasDone: {}, lastScanAt: 0, scanError: null, counts: { kalshi: 0, polymarket: 0 },
});

/** What the shared account can give the weather desk right now. */
export interface Account {
  cash: number;
  /** BTC positions and resting orders (dollars at risk) */
  btcExposure: number;
  /** open weather bets (dollars at risk) */
  weatherOpen: number;
  /** the Limits page caps, shared with BTC */
  maxStake: number;
  sharedMaxExposure: number;
  /** why no bet can be placed at all (kill switch, breaker), or null */
  blocked: string | null;
}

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
  verdict: string;
  /** short category for the "why not trading" chart */
  reason: "trade" | "holding" | "no-edge" | "thin-edge" | "disagree" | "price" | "spread" | "data" | "limits" | "off" | "far" | "event";
  actionable: boolean;
  stake: number;
  /** dollars won if this side wins / lost if it loses, at the suggested stake */
  win: number;
  lose: number;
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
  obsOfficial: boolean;
  source: ForecastSource;
  forecastAgeMin: number | null;
  note: string | null;
  /** model probability of each whole degree, for the chart: [degrees, probability] */
  curve: Array<[number, number]>;
  rows: BoardRow[];
}

export interface Board {
  at: number;
  groups: BoardGroup[];
  errors: string[];
}

const costsFor = (cfg: WeatherConfig, platform: string): WeatherCosts => ({ feeCoef: platform === "kalshi" ? cfg.kalshiFee : cfg.polyFee, slippage: cfg.slippage });

export interface JudgeCtx {
  haveBet: boolean;
  /** today's market only: did we get a live reading of the day's high so far? */
  reading: Reading | null;
}

/** Decide one market. Pure, so it can be tested without any network. */
export function judge(m: WeatherMarket, d: Dist, daysAhead: number, st: WeatherState, acct: Account, ctx: JudgeCtx): BoardRow {
  const cfg = st.cfg;
  const pModel = bucketProb(d, m.bucket);
  const pMarket = (m.yesBid + m.yesAsk) / 2;
  const pUsed = trustBlend(pModel, pMarket, st.trust);
  const c = costsFor(cfg, m.platform);
  const e = readEdge(pUsed, m.yesAsk, 1 - m.yesBid, c);
  const spread = m.yesAsk - m.yesBid;
  let verdict = "trade";
  let reason: BoardRow["reason"] = "trade";
  const no = (r: BoardRow["reason"], text: string) => {
    if (verdict === "trade") {
      verdict = text;
      reason = r;
    }
  };
  const needEdge = cfg.minEdge + (daysAhead === 0 && ctx.reading && !ctx.reading.official ? 0.02 : 0);
  if (!cfg.enabled) no("off", "Weather desk is switched off");
  else if (acct.blocked) no("limits", acct.blocked);
  if (ctx.haveBet) no("holding", "Already holding this market");
  if (daysAhead < 0) no("far", "Day already over: waiting for the result");
  if (daysAhead > cfg.maxDaysAhead) no("far", `Too far ahead: forecasts ${daysAhead} days out are not reliable enough to bet on`);
  if (daysAhead === 0 && cfg.requireReadingToday && !(ctx.reading && ctx.reading.max != null)) {
    no("data", "No live reading of today's high at the settlement station. Today's market is priced from readings we cannot see, so the desk will not guess against it");
  }
  if (m.liquidity > 0 && m.liquidity < cfg.minLiquidity) no("price", "Too little liquidity");
  if (spread > cfg.maxSpread) no("spread", `Spread is ${Math.round(spread * 100)}¢: too wide to enter without losing the edge`);
  if (e.price < cfg.minPrice || e.price > cfg.maxPrice) no("price", `Price ${Math.round(e.price * 100)}¢ is outside the ${Math.round(cfg.minPrice * 100)}–${Math.round(cfg.maxPrice * 100)}¢ band (long shots and near-certainties are where forecasts overreach)`);
  if (Math.abs(pModel - pMarket) > cfg.maxDisagree) {
    no("disagree", `Model says ${Math.round(pModel * 100)}%, market says ${Math.round(pMarket * 100)}%. A gap this wide is far more often missing or stale data on our side than free money, so the desk stands aside`);
  }
  if (e.edge < needEdge) {
    no(e.edge <= 0 ? "no-edge" : "thin-edge", e.edge <= 0 ? `No edge: the market (${Math.round(pMarket * 100)}%) is at or beyond the model (${Math.round(pUsed * 100)}% after trust blending)` : `Edge ${(e.edge * 100).toFixed(1)}¢ after fees is under the ${(needEdge * 100).toFixed(0)}¢ minimum`);
  }
  let stake = 0;
  if (verdict === "trade") {
    const cap = Math.min(cfg.maxExposure - acct.weatherOpen, acct.sharedMaxExposure - acct.btcExposure - acct.weatherOpen);
    const room = Math.max(0, cap);
    const want = Math.min(cfg.maxStake, acct.maxStake, acct.cash * e.kelly * cfg.kellyFraction, room, acct.cash);
    stake = Math.round(want * 100) / 100;
    if (stake < 1) {
      no("limits", room < 1 ? "Open exposure limit reached (weather and BTC share the one account limit)" : acct.cash < 1 ? "The account balance is spent" : "Size comes out under $1: the edge is too thin for the balance");
      stake = 0;
    }
  }
  const unit = e.price + feePerContract(e.price, c);
  const qty = stake > 0 ? stake / unit : 0;
  return { m, label: bucketLabel(m.bucket), daysAhead, pModel, pMarket, pUsed, side: e.side, price: e.price, edge: e.edge, verdict, reason, actionable: verdict === "trade", stake, win: Math.round((qty - stake) * 100) / 100, lose: -stake };
}

/** One bet per event: keep the best edge, explain the rest. */
export function limitPerEvent(rows: BoardRow[], max: number): BoardRow[] {
  const keep = new Set(rows.filter((r) => r.actionable).sort((a, b) => b.edge - a.edge).slice(0, Math.max(1, max)).map((r) => r.m.id));
  return rows.map((r) => (r.actionable && !keep.has(r.m.id) ? { ...r, actionable: false, stake: 0, win: 0, lose: 0, reason: "event" as const, verdict: "Another bucket of this same day has the better edge. Buckets of one day move together, so the desk takes only the best" } : r));
}

export interface Scan {
  board: Board;
  st: WeatherState;
}

const biasFor = (st: WeatherState, icao: string) => {
  const e = st.bias[icao];
  return e ? e.b * Math.min(1, e.n / 10) : 0;
};

/** One scan: fetch markets and forecasts, price everything, learn from what is recorded. No bets are placed here. */
export async function scan(stIn: WeatherState, acct: Account, haveOpen: (marketId: string) => boolean, now: number): Promise<Scan> {
  const st: WeatherState = { ...stIn, fc: { ...stIn.fc } };
  const errors: string[] = [];
  const [k, p] = await Promise.all([fetchKalshiWeather(now), fetchPolymarketWeather(now)]);
  if (k.error) errors.push(`Kalshi: ${k.error}`);
  if (p.error) errors.push(`Polymarket: ${p.error}`);
  st.counts = { kalshi: k.markets.length, polymarket: p.markets.length };
  if (p.markets.length === 0 && !p.error) errors.push("Polymarket: no daily-high temperature markets found right now (they may not be listed today)");
  const groups = new Map<string, WeatherMarket[]>();
  for (const m of [...k.markets, ...p.markets]) groups.set(`${m.platform}|${m.city.key}|${m.date}`, [...(groups.get(`${m.platform}|${m.city.key}|${m.date}`) ?? []), m]);
  const out: BoardGroup[] = [];
  for (const [key, ms] of groups) {
    const first = ms[0];
    const city: City = first.city;
    const clock = localClock(city.tz, now);
    const daysAhead = daysBetween(clock.date, first.date);
    const station = first.platform === "kalshi" ? city.kalshi : city.polymarket;
    const head = { key, platform: first.platform, city: city.name, cityKey: city.key, date: first.date, station: `${station.icao} ${station.label}`, daysAhead };
    if (daysAhead < 0 || daysAhead > 3) {
      out.push({ ...head, mu: 0, sigma: 0, members: 0, maxSoFar: null, obsSource: null, obsOfficial: false, source: "none", forecastAgeMin: null, note: daysAhead < 0 ? "Day is over; waiting for the result" : "Too far ahead to forecast", curve: [], rows: [] });
      continue;
    }
    const fc = await getDayForecast(station, city.tz, clock.date, first.date, sigmaFloor(daysAhead));
    let reading: Reading | null = null;
    if (daysAhead === 0) reading = await getMaxSoFar(station, city.tz, first.date, clock.hour);
    const d = buildDist({ members: fc.members, bias: biasFor(st, station.icao), daysAhead, maxSoFar: reading?.max ?? null, localHour: clock.hour });
    if (!d) {
      out.push({ ...head, mu: 0, sigma: 0, members: 0, maxSoFar: reading?.max ?? null, obsSource: reading?.source ?? null, obsOfficial: reading?.official ?? false, source: fc.source, forecastAgeMin: null, note: fc.note ?? "No forecast for this day yet", curve: [], rows: [] });
      continue;
    }
    if (daysAhead >= 1) st.fc[`${station.icao}|${first.date}`] = { mu: d.mu - biasFor(st, station.icao), at: now };
    const rows = limitPerEvent(
      ms.sort((a, b) => (a.bucket.lo ?? -999) - (b.bucket.lo ?? -999)).map((m) => judge(m, d, daysAhead, st, acct, { haveBet: haveOpen(m.id), reading })),
      st.cfg.maxPerEvent,
    );
    const curve: Array<[number, number]> = [];
    d.probs.forEach((pr, i) => {
      if (pr >= 0.002) curve.push([d.base + i, pr]);
    });
    out.push({ ...head, mu: d.mu, sigma: d.sigma, members: d.members, maxSoFar: reading?.max ?? null, obsSource: reading?.source ?? null, obsOfficial: reading?.official ?? false, source: fc.source, forecastAgeMin: Math.round((now - fc.at) / 60_000), note: fc.note, curve, rows });
  }
  out.sort((a, b) => a.date.localeCompare(b.date) || a.city.localeCompare(b.city) || a.platform.localeCompare(b.platform));
  // remember every priced market once, so trust is learned on the whole menu and not only on what we bet
  const known = new Set(st.scores.map((s) => `${s.platform}|${s.id}`));
  const fresh: WScore[] = [];
  for (const g of out)
    for (const r of g.rows) {
      if (known.has(`${r.m.platform}|${r.m.id}`) || r.pMarket <= 0.01 || r.pMarket >= 0.99) continue;
      fresh.push({ id: r.m.id, platform: r.m.platform, resultKey: r.m.resultKey, city: g.city, date: g.date, label: r.label, daysAhead: g.daysAhead, pModel: r.pModel, pMarket: r.pMarket, at: now, yes: null, checkedAt: 0, bet: false });
    }
  st.scores = [...st.scores, ...fresh].slice(-4000);
  return { board: { at: now, groups: out, errors }, st };
}

/** The bets this board justifies, sized against a running balance (best edge first). */
export function planBets(st: WeatherState, board: Board, acct: Account, now: number): WeatherBetRow[] {
  if (!st.cfg.enabled || acct.blocked) return [];
  let cash = acct.cash;
  let open = acct.weatherOpen;
  const out: WeatherBetRow[] = [];
  const cands = board.groups.flatMap((g) => g.rows.map((r) => ({ g, r }))).filter((x) => x.r.actionable).sort((a, b) => b.r.edge - a.r.edge);
  for (const { g, r } of cands) {
    const c = costsFor(st.cfg, r.m.platform);
    const fee = feePerContract(r.price, c);
    const unit = r.price + fee;
    const room = Math.max(0, Math.min(st.cfg.maxExposure - open, acct.sharedMaxExposure - acct.btcExposure - open));
    const budget = Math.min(r.stake, room, cash);
    const qty = Math.floor((budget / unit) * 100) / 100;
    if (qty < 1) continue;
    const cost = Math.round(qty * unit * 100) / 100;
    cash -= cost;
    open += cost;
    out.push({
      id: `wx-${now}-${out.length}-${r.m.id.slice(-6)}`, platform: r.m.platform, marketId: r.m.id, resultKey: r.m.resultKey, title: r.m.title, city: g.city, date: g.date, bucket: r.label,
      side: r.side, price: r.price, fee, quantity: qty, cost, pModel: r.pModel, pMarket: r.pMarket, pUsed: r.pUsed, edge: r.edge, at: now, status: "open", yesWon: null, pnl: 0, settledAt: null,
    });
  }
  return out;
}

/** Ask the venues about open bets; returns the ones that have resolved. */
export async function resolveOpen(open: WeatherBetRow[]): Promise<Array<{ id: string; yesWon: boolean }>> {
  const res = await Promise.all(open.map(async (b) => [b, await fetchWeatherResult(b.platform, b.resultKey)] as const));
  return res.filter(([, y]) => y != null).map(([b, y]) => ({ id: b.id, yesWon: y as boolean }));
}

const dayBefore = (now: number, hours: number) => new Date(now - hours * 3_600_000).toISOString().slice(0, 10);

/** Learn: resolve old priced markets, refit trust; measure forecast errors and update per-station bias. */
export async function learn(stIn: WeatherState, now: number, bets: ReadonlyArray<WeatherBetRow>): Promise<WeatherState> {
  const st: WeatherState = { ...stIn, scores: stIn.scores.map((s) => ({ ...s })) };
  // 1. outcomes of markets we priced (36h after their date, when every time zone is done)
  const cutoff = dayBefore(now, 36);
  const todo = st.scores.filter((s) => s.yes == null && s.date <= cutoff && now - s.checkedAt > 45 * 60_000).slice(0, 14);
  const res = await Promise.all(todo.map(async (s) => [s, await fetchWeatherResult(s.platform, s.resultKey)] as const));
  for (const [s, y] of res) {
    s.checkedAt = now;
    if (y != null) s.yes = y;
  }
  // bets that settled are also known outcomes
  const byMarket = new Map(bets.filter((b) => b.status === "settled" && b.yesWon != null).map((b) => [b.marketId, b.yesWon as boolean]));
  for (const s of st.scores) if (s.yes == null && byMarket.has(s.id)) s.yes = byMarket.get(s.id) ?? null;
  st.scores = st.scores.filter((s) => s.yes != null || now - s.at < 10 * 86_400_000);
  const fit = fitTrust(st.scores.filter((s) => s.yes != null).map((s) => ({ pModel: s.pModel, pMarket: s.pMarket, yes: s.yes as boolean })));
  st.trust = fit.w;
  st.trustInfo = { n: fit.n, modelBrier: fit.modelBrier, marketBrier: fit.marketBrier, blendBrier: fit.blendBrier };

  // 2. forecast error -> bias per station (needs the day to be over; at most 3 lookups per scan)
  const bias = { ...st.bias };
  const done = { ...st.biasDone };
  let looked = 0;
  for (const [k, f] of Object.entries(st.fc)) {
    const [icao, date] = k.split("|");
    if (date > dayBefore(now, 30) || done[k] || looked >= 3) continue;
    const city = CITIES.find((c) => c.polymarket.icao === icao || c.kalshi.icao === icao);
    const station = city && (city.kalshi.icao === icao ? city.kalshi : city.polymarket);
    if (!city || !station) continue;
    looked += 1;
    const actual = await getObservedHigh(station, city.tz, date);
    if (actual == null) continue;
    const err = actual - f.mu;
    const prev = bias[icao] ?? { b: 0, n: 0 };
    // running average that slowly forgets; one wild day cannot move it more than a degree
    const alpha = Math.max(0.12, 1 / (prev.n + 1));
    bias[icao] = { b: Math.max(-3, Math.min(3, prev.b + Math.max(-4, Math.min(4, err - prev.b)) * alpha)), n: Math.min(60, prev.n + 1) };
    done[k] = true;
  }
  st.bias = bias;
  st.biasDone = Object.fromEntries(Object.entries(done).slice(-400));
  st.fc = Object.fromEntries(Object.entries(st.fc).filter(([k]) => k.split("|")[1] > dayBefore(now, 24 * 8)));
  return st;
}

export { CITIES };
