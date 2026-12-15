/**
 * Parse and fetch daily-high temperature markets from Kalshi and Polymarket.
 * The parsers are pure and tested; the fetchers need the network and are NOT tested from the build sandbox.
 */
import { cityByAlias, CITIES, type City } from "./cities.ts";
import type { Bucket } from "./model.ts";

export interface WeatherMarket {
  platform: "kalshi" | "polymarket";
  /** kalshi ticker, or polymarket condition/gamma id */
  id: string;
  title: string;
  city: City;
  /** the day the high is measured, YYYY-MM-DD (city local) */
  date: string;
  bucket: Bucket;
  yesBid: number;
  yesAsk: number;
  volume: number;
  liquidity: number;
  /** the platform's own settlement wording, when it gave one */
  rules: string | null;
  /** polymarket gamma id / kalshi ticker used to check the result */
  resultKey: string;
  yesTokenId?: string;
  closeTime: number | null;
}

const MONTHS: Record<string, number> = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12, jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const MON3 = ["", "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

const num = (v: unknown, d = 0) => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : d;
};
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/** The bucket a text like "44-45°F", "46°F or higher", "43°F or below", "between 44 and 45" describes. */
export function parseBucketText(text: string): Bucket | null {
  const t = text.toLowerCase().replace(/[–—]/g, "-");
  let m = t.match(/(-?\d{1,3})\s*°?\s*f?\s*(?:-|to|and)\s*(-?\d{1,3})\s*°?\s*f?/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    return { lo: Math.min(a, b), hi: Math.max(a, b) };
  }
  m = t.match(/(-?\d{1,3})\s*°?\s*f?\s*(?:or\s+(?:higher|above|more|greater)|\+)/);
  if (m) return { lo: Number(m[1]), hi: null };
  m = t.match(/(-?\d{1,3})\s*°?\s*f?\s*or\s+(?:lower|below|less|under)/);
  if (m) return { lo: null, hi: Number(m[1]) };
  m = t.match(/(?:above|over|exceed|greater than|higher than|at least)\s+(-?\d{1,3})/);
  if (m) return { lo: Number(m[1]) + (/at least/.test(t) ? 0 : 1), hi: null };
  m = t.match(/(?:below|under|less than|lower than|at most)\s+(-?\d{1,3})/);
  if (m) return { lo: null, hi: Number(m[1]) - (/at most/.test(t) ? 0 : 1) };
  m = t.match(/be\s+(-?\d{1,3})\s*°\s*f?\s+on/);
  if (m) return { lo: Number(m[1]), hi: Number(m[1]) };
  return null;
}

/** "December 12" or "Dec 12, 2026" in a title. Year defaults to the one the market closes in (or `now`'s). */
export function parseTitleDate(text: string, now: number): string | null {
  const t = text.toLowerCase();
  const names = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join("|");
  const m = t.match(new RegExp(`\\b(${names})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?`));
  if (!m) return null;
  const month = MONTHS[m[1]];
  const day = Number(m[2]);
  if (!month || day < 1 || day > 31) return null;
  const nowD = new Date(now);
  let year = m[3] ? Number(m[3]) : nowD.getUTCFullYear();
  // "January 2" seen in late December means next year
  if (!m[3] && Date.UTC(year, month - 1, day) < now - 200 * 86_400_000) year += 1;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Polymarket question such as "Will the highest temperature in New York City be between 44-45°F on December 12?" */
export function parsePolymarketQuestion(question: string, now: number): { city: City; date: string; bucket: Bucket } | null {
  const q = question.toLowerCase();
  if (!/highest temperature|high temperature|daily high|max(imum)? temperature/.test(q)) return null;
  const city = cityByAlias(q);
  if (!city) return null;
  const date = parseTitleDate(q, now);
  const bucket = parseBucketText(q.replace(/\bon\s+[a-z]+\.?\s+\d{1,2}.*$/, " on"));
  if (!date || !bucket) return null;
  return { city, date, bucket };
}

export function parsePolymarketMarket(m: Record<string, unknown>, now: number): WeatherMarket | null {
  const question = String(m.question ?? m.groupItemTitle ?? "");
  const p = parsePolymarketQuestion(question, now);
  if (!p) return null;
  if (m.closed === true || m.active === false) return null;
  let yesBid = num(m.bestBid, NaN);
  let yesAsk = num(m.bestAsk, NaN);
  if (!Number.isFinite(yesBid) || !Number.isFinite(yesAsk)) {
    try {
      const prices = JSON.parse(String(m.outcomePrices ?? "[]")) as unknown[];
      const y = num(prices[0], NaN);
      if (!Number.isFinite(y)) return null;
      yesBid = Math.max(0, y - 0.01);
      yesAsk = Math.min(1, y + 0.01);
    } catch {
      return null;
    }
  }
  if (!(yesAsk >= yesBid) || yesAsk <= 0 || yesBid >= 1) return null;
  let tokenId: string | undefined;
  try {
    tokenId = (JSON.parse(String(m.clobTokenIds ?? "[]")) as string[])[0];
  } catch {
    tokenId = undefined;
  }
  const end = Date.parse(String(m.endDate ?? ""));
  return {
    platform: "polymarket", id: String(m.conditionId ?? m.id ?? question), title: question, city: p.city, date: p.date, bucket: p.bucket,
    yesBid: clamp01(yesBid), yesAsk: clamp01(yesAsk), volume: num(m.volumeNum ?? m.volume), liquidity: num(m.liquidityNum ?? m.liquidity),
    rules: typeof m.description === "string" ? m.description.slice(0, 600) : null, resultKey: String(m.id ?? ""), yesTokenId: tokenId, closeTime: Number.isFinite(end) ? end : null,
  };
}

/** Kalshi ticker KXHIGHNY-26DEC12-B45.5 -> { date } (the bucket comes from the market's own fields). */
export function parseKalshiTickerDate(ticker: string): string | null {
  const m = ticker.match(/^[A-Z0-9]+-(\d{2})([A-Z]{3})(\d{2})-/);
  if (!m) return null;
  const month = MON3.indexOf(m[2]);
  if (month < 1) return null;
  return `${2000 + Number(m[1])}-${String(month).padStart(2, "0")}-${m[3]}`;
}

/**
 * Kalshi market object -> bucket. The readable subtitle ("56° to 57°", "58° or above") is trusted first because it says
 * exactly what Yes means; the numeric strike fields are the fallback.
 */
export function kalshiBucket(m: Record<string, unknown>): Bucket | null {
  for (const k of ["yes_sub_title", "subtitle", "title"]) {
    const s = m[k];
    if (typeof s === "string" && /\d/.test(s)) {
      const b = parseBucketText(s);
      if (b) return b;
    }
  }
  const type = String(m.strike_type ?? "");
  const floor = m.floor_strike != null ? num(m.floor_strike, NaN) : NaN;
  const cap = m.cap_strike != null ? num(m.cap_strike, NaN) : NaN;
  if (type === "between" && Number.isFinite(floor) && Number.isFinite(cap)) return { lo: Math.ceil(floor), hi: Math.floor(cap) };
  if (type === "greater" && Number.isFinite(floor)) return { lo: Math.floor(floor) + 1, hi: null };
  if (type === "less" && Number.isFinite(cap)) return { lo: null, hi: Math.ceil(cap) - 1 };
  return null;
}

const dollars = (m: Record<string, unknown>, dollarKey: string, centKey: string) => (m[dollarKey] != null ? num(m[dollarKey], NaN) : m[centKey] != null ? num(m[centKey], NaN) / 100 : NaN);

export function parseKalshiMarket(m: Record<string, unknown>, city: City): WeatherMarket | null {
  const ticker = String(m.ticker ?? "");
  const date = parseKalshiTickerDate(ticker);
  const bucket = kalshiBucket(m);
  if (!date || !bucket) return null;
  if (String(m.status ?? "open") !== "open" && String(m.status ?? "") !== "active") return null;
  const yesBid = dollars(m, "yes_bid_dollars", "yes_bid");
  const yesAsk = dollars(m, "yes_ask_dollars", "yes_ask");
  if (!Number.isFinite(yesBid) || !Number.isFinite(yesAsk) || yesAsk <= 0 || yesAsk < yesBid) return null;
  const close = Date.parse(String(m.close_time ?? m.expiration_time ?? ""));
  return {
    platform: "kalshi", id: ticker, title: String(m.title ?? ticker), city, date, bucket, yesBid: clamp01(yesBid), yesAsk: clamp01(yesAsk),
    volume: num(m.volume), liquidity: num(m.liquidity_dollars ?? m.liquidity) , rules: typeof m.rules_primary === "string" ? m.rules_primary.slice(0, 600) : null,
    resultKey: ticker, closeTime: Number.isFinite(close) ? close : null,
  };
}

async function getJson(url: string, ms = 9000): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { accept: "application/json", "user-agent": "helios-desk/0.7 (paper-trading research)" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchKalshiWeather(now: number): Promise<{ markets: WeatherMarket[]; error: string | null }> {
  const out: WeatherMarket[] = [];
  const errors: string[] = [];
  await Promise.all(
    CITIES.map(async (city) => {
      try {
        let cursor = "";
        for (let page = 0; page < 3; page += 1) {
          const j = (await getJson(`https://api.elections.kalshi.com/trade-api/v2/markets?series_ticker=${city.kalshi.series}&status=open&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)) as { markets?: Array<Record<string, unknown>>; cursor?: string };
          for (const raw of j.markets ?? []) {
            const mk = parseKalshiMarket(raw, city);
            if (mk) out.push(mk);
          }
          cursor = j.cursor ?? "";
          if (!cursor) break;
        }
      } catch (e) {
        // a series that does not exist answers 4xx/empty; only report network-level trouble once
        errors.push(`${city.name}: ${e instanceof Error ? e.message : "failed"}`);
      }
    }),
  );
  void now;
  return { markets: out, error: out.length === 0 && errors.length ? errors.slice(0, 3).join("; ") : null };
}

export async function fetchPolymarketWeather(now: number): Promise<{ markets: WeatherMarket[]; error: string | null }> {
  const seen = new Map<string, WeatherMarket>();
  let lastError: string | null = null;
  // Polymarket has no single stable "weather" listing, so several routes are tried and the results merged:
  // tag listings plus text search for the market titles (public-search answers { events: [...] }).
  const urls = [
    "https://gamma-api.polymarket.com/events?closed=false&limit=200&tag_slug=weather",
    "https://gamma-api.polymarket.com/events?closed=false&limit=200&tag_slug=temperature",
    "https://gamma-api.polymarket.com/events?closed=false&limit=200&tag_slug=daily-temperature",
    "https://gamma-api.polymarket.com/public-search?q=highest%20temperature&events_status=active&limit_per_type=50",
    "https://gamma-api.polymarket.com/public-search?q=temperature%20in&events_status=active&limit_per_type=50",
  ];
  for (const url of urls) {
    try {
      const body = (await getJson(url)) as unknown;
      const events = (Array.isArray(body) ? body : (body as { events?: unknown[] } | null)?.events ?? []) as Array<{ markets?: Array<Record<string, unknown>> }>;
      for (const ev of events) {
        for (const raw of ev.markets ?? []) {
          const mk = parsePolymarketMarket(raw, now);
          if (mk && !seen.has(mk.id)) seen.set(mk.id, mk);
        }
      }
    } catch (e) {
      lastError = e instanceof Error ? e.message : "failed";
    }
  }
  return { markets: [...seen.values()], error: seen.size === 0 ? lastError : null };
}

/** Did Yes win? null until the venue has settled it. */
export async function fetchWeatherResult(platform: WeatherMarket["platform"], key: string): Promise<boolean | null> {
  try {
    if (platform === "kalshi") {
      const j = (await getJson(`https://api.elections.kalshi.com/trade-api/v2/markets/${encodeURIComponent(key)}`)) as { market?: Record<string, unknown> };
      const r = String(j.market?.result ?? "");
      return r === "yes" ? true : r === "no" ? false : null;
    }
    const j = (await getJson(`https://gamma-api.polymarket.com/markets/${encodeURIComponent(key)}`)) as Record<string, unknown>;
    if (j.closed !== true) return null;
    const prices = JSON.parse(String(j.outcomePrices ?? "[]")) as unknown[];
    const y = num(prices[0], NaN);
    const n = num(prices[1], NaN);
    if (y >= 0.99 && n <= 0.01) return true;
    if (n >= 0.99 && y <= 0.01) return false;
    return null;
  } catch {
    return null;
  }
}
