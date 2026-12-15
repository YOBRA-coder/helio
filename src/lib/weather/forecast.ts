/**
 * Forecast and observation data for the weather desk (server side).
 *
 * Why this file is careful: the free Open-Meteo API answers HTTP 429 when asked too often, and the first version asked
 * once per city and day on every scan. A 429 left the desk with no forecast and, worse, no reading of the day so far,
 * so it priced today's markets as if the day had not started. Now:
 *   - ONE request per station covers today and the next three days (about 16x fewer calls),
 *   - answers are cached (45 min for forecasts, models only update every few hours) and saved to disk,
 *   - after a 429 the source is left alone for a while (Retry-After honoured) and the last good answer is used,
 *   - if Open-Meteo is unavailable the US National Weather Service point forecast is the fallback,
 *   - every answer says where it came from and how old it is, so the screen can show it.
 */
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeAtomic } from "../trading/desk-io.ts";
import type { Station } from "./cities.ts";

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);

export type ForecastSource = "ensemble" | "nws" | "stale-ensemble" | "stale-nws" | "none";

export interface DayForecast {
  members: number[];
  source: ForecastSource;
  /** when this answer was fetched (ms) */
  at: number;
  note: string | null;
}

/** Open-Meteo ensemble answer for a date range -> { date: member highs (°F) }. */
export function parseEnsembleRange(json: unknown): Record<string, number[]> {
  const daily = (json as { daily?: Record<string, unknown> } | null)?.daily;
  const times = daily?.time;
  if (!daily || !Array.isArray(times)) return {};
  const out: Record<string, number[]> = {};
  times.forEach((d) => {
    if (typeof d === "string") out[d] = [];
  });
  for (const [k, v] of Object.entries(daily)) {
    if (!k.startsWith("temperature_2m_max") || !Array.isArray(v)) continue;
    (times as unknown[]).forEach((d, i) => {
      const x = num(v[i]);
      if (typeof d === "string" && Number.isFinite(x)) out[d].push(x);
    });
  }
  return out;
}

/** Back-compat helper (single day): every member's high for the first day in the answer. */
export function parseEnsembleHighs(json: unknown): number[] {
  const r = parseEnsembleRange(json);
  const first = Object.keys(r).sort()[0];
  if (first) return r[first];
  // very old shape without a time axis
  const daily = (json as { daily?: Record<string, unknown> } | null)?.daily;
  if (!daily) return [];
  return Object.entries(daily).filter(([k, v]) => k.startsWith("temperature_2m_max") && Array.isArray(v)).map(([, v]) => num((v as unknown[])[0])).filter(Number.isFinite);
}

/** NWS hourly point forecast -> { date: forecast high (°F) } using the station's local calendar day. */
export function parseNwsHourly(json: unknown, tz: string): Record<string, number> {
  const periods = (json as { properties?: { periods?: Array<{ startTime?: string; temperature?: number; temperatureUnit?: string }> } } | null)?.properties?.periods;
  if (!Array.isArray(periods)) return {};
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  const out: Record<string, number> = {};
  for (const p of periods) {
    if (!p.startTime || typeof p.temperature !== "number") continue;
    const f = p.temperatureUnit === "C" ? (p.temperature * 9) / 5 + 32 : p.temperature;
    const d = fmt.format(new Date(p.startTime));
    out[d] = Math.max(out[d] ?? -Infinity, f);
  }
  return out;
}

/** NWS observation list -> highest reading on `localDate` (°F). */
export function parseNwsMax(json: unknown, localDate: string, tz: string): number | null {
  const feats = (json as { features?: Array<{ properties?: { timestamp?: string; temperature?: { value?: number | null } } }> } | null)?.features;
  if (!Array.isArray(feats)) return null;
  let max: number | null = null;
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  for (const f of feats) {
    const ts = f.properties?.timestamp;
    const c = f.properties?.temperature?.value;
    if (!ts || typeof c !== "number" || !Number.isFinite(c)) continue;
    if (fmt.format(new Date(ts)) !== localDate) continue;
    const fahr = (c * 9) / 5 + 32;
    max = max == null ? fahr : Math.max(max, fahr);
  }
  return max;
}

/** A point forecast has no ensemble; fake members are spread by the honest error floor so the model stays calibrated. */
export function membersFromPoint(mu: number, sd: number, n = 31): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const q = (i + 0.5) / n;
    // inverse-normal by a rational approximation (Acklam, central region is enough here)
    const z = invNorm(q);
    out.push(mu + z * sd);
  }
  return out;
}

function invNorm(p: number): number {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - lo) return -invNorm(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

class HttpError extends Error {
  status: number;
  retryAfterMs: number | null;
  constructor(status: number, retryAfterMs: number | null) {
    super(`HTTP ${status}`);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

async function getJson(url: string, ms = 10_000): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { accept: "application/geo+json, application/json", "user-agent": "helios-desk/0.8 (paper-trading research; contact owner)" } });
    if (!res.ok) {
      const ra = Number(res.headers.get("retry-after"));
      throw new HttpError(res.status, Number.isFinite(ra) && ra > 0 ? ra * 1000 : null);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// ---- cache + backoff ------------------------------------------------------------------------------------------
interface Entry<T> {
  at: number;
  v: T;
}
const FORECAST_TTL = 45 * 60_000;
const STALE_OK = 12 * 3_600_000;
const mem = new Map<string, Entry<unknown>>();
const backoff = new Map<string, number>();
let cacheFile: string | null = null;
let dirty = false;

/** Call once with the data folder: loads the saved cache so a restart does not re-ask for everything. */
export async function loadForecastCache(dir: string) {
  cacheFile = join(dir, "weather-cache.json");
  try {
    const j = JSON.parse(await readFile(cacheFile, "utf8")) as Record<string, Entry<unknown>>;
    for (const [k, v] of Object.entries(j)) if (v && typeof v.at === "number" && Date.now() - v.at < STALE_OK) mem.set(k, v);
  } catch {
    /* no cache yet */
  }
}

export async function flushForecastCache() {
  if (!cacheFile || !dirty) return;
  dirty = false;
  await mkdir(join(cacheFile, ".."), { recursive: true });
  await writeAtomic(cacheFile, JSON.stringify(Object.fromEntries(mem)));
}

function remember<T>(key: string, v: T) {
  mem.set(key, { at: Date.now(), v });
  dirty = true;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Spacing between calls to the same host so a scan of many stations is not a burst. */
const lastCall = new Map<string, number>();
async function polite(host: string, gapMs = 400) {
  const wait = (lastCall.get(host) ?? 0) + gapMs - Date.now();
  lastCall.set(host, Math.max(Date.now(), (lastCall.get(host) ?? 0) + gapMs));
  if (wait > 0) await sleep(wait);
}

async function guarded<T>(host: string, fn: () => Promise<T>): Promise<T> {
  const until = backoff.get(host) ?? 0;
  if (Date.now() < until) throw new Error(`${host} is rate-limiting us; waiting ${Math.ceil((until - Date.now()) / 60_000)} min`);
  await polite(host);
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpError && (e.status === 429 || e.status >= 500)) backoff.set(host, Date.now() + Math.max(e.retryAfterMs ?? 0, e.status === 429 ? 15 * 60_000 : 2 * 60_000));
    throw e;
  }
}

export const forecastStatus = () => ({ backoffs: [...backoff.entries()].filter(([, t]) => t > Date.now()).map(([h, t]) => ({ host: h, minutes: Math.ceil((t - Date.now()) / 60_000) })) });

// ---- forecasts ------------------------------------------------------------------------------------------------
async function ensembleRange(s: Station, tz: string, start: string, end: string): Promise<Record<string, number[]>> {
  return guarded("open-meteo", async () => {
    const url = `https://ensemble-api.open-meteo.com/v1/ensemble?latitude=${s.lat}&longitude=${s.lon}&daily=temperature_2m_max&temperature_unit=fahrenheit&timezone=${encodeURIComponent(tz)}&start_date=${start}&end_date=${end}&models=gfs_seamless,icon_seamless,ecmwf_ifs025`;
    return parseEnsembleRange(await getJson(url));
  });
}

async function nwsRange(s: Station, tz: string): Promise<Record<string, number>> {
  return guarded("weather.gov", async () => {
    const pt = (await getJson(`https://api.weather.gov/points/${s.lat.toFixed(4)},${s.lon.toFixed(4)}`)) as { properties?: { forecastHourly?: string } };
    const url = pt.properties?.forecastHourly;
    if (!url) throw new Error("no NWS hourly forecast for this point");
    return parseNwsHourly(await getJson(url), tz);
  });
}

/** Days from `startDate` for `count` days, as YYYY-MM-DD. */
export const dateRange = (startDate: string, count: number) => Array.from({ length: count }, (_, i) => new Date(Date.parse(`${startDate}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10));

/**
 * Forecast for one station and day. Order of preference: fresh ensemble, fresh NWS, stale ensemble, stale NWS.
 * `sdFloor` is the honest error used to spread an NWS point forecast into members.
 */
export async function getDayForecast(s: Station, tz: string, localToday: string, date: string, sdFloor: number): Promise<DayForecast> {
  const ensKey = `ens:${s.icao}:${localToday}`;
  const nwsKey = `nws:${s.icao}:${localToday}`;
  const now = Date.now();
  const fresh = (k: string) => {
    const e = mem.get(k);
    return e && now - e.at < FORECAST_TTL ? (e as Entry<Record<string, unknown>>) : null;
  };
  let ens = fresh(ensKey) as Entry<Record<string, number[]>> | null;
  if (!ens) {
    try {
      const v = await ensembleRange(s, tz, localToday, dateRange(localToday, 4)[3]);
      if (Object.values(v).some((m) => m.length >= 3)) {
        remember(ensKey, v);
        ens = mem.get(ensKey) as Entry<Record<string, number[]>>;
      }
    } catch {
      /* fall through to the fallback */
    }
  }
  if (ens?.v[date] && ens.v[date].length >= 3) return { members: ens.v[date], source: "ensemble", at: ens.at, note: null };

  let nws = fresh(nwsKey) as Entry<Record<string, number>> | null;
  if (!nws) {
    try {
      const v = await nwsRange(s, tz);
      if (Object.keys(v).length) {
        remember(nwsKey, v);
        nws = mem.get(nwsKey) as Entry<Record<string, number>>;
      }
    } catch {
      /* fall through to stale data */
    }
  }
  if (nws && typeof nws.v[date] === "number") return { members: membersFromPoint(nws.v[date], sdFloor), source: "nws", at: nws.at, note: "Open-Meteo unavailable: using the National Weather Service point forecast (one model, wider spread)." };

  // last resort: the most recent good answer we ever saved for this station, as long as it is not ancient
  for (const [k, e] of mem) {
    if (!k.startsWith(`ens:${s.icao}:`) || now - e.at > STALE_OK) continue;
    const v = (e as Entry<Record<string, number[]>>).v[date];
    if (v && v.length >= 3) return { members: v, source: "stale-ensemble", at: e.at, note: `Using a forecast saved ${Math.round((now - e.at) / 60_000)} min ago because live forecast sources are not answering.` };
  }
  for (const [k, e] of mem) {
    if (!k.startsWith(`nws:${s.icao}:`) || now - e.at > STALE_OK) continue;
    const v = (e as Entry<Record<string, number>>).v[date];
    if (typeof v === "number") return { members: membersFromPoint(v, sdFloor), source: "stale-nws", at: e.at, note: `Using an NWS forecast saved ${Math.round((now - e.at) / 60_000)} min ago.` };
  }
  return { members: [], source: "none", at: now, note: forecastStatus().backoffs.length ? "Forecast sources are rate-limiting this server; the desk will retry automatically." : "No forecast source answered." };
}

// ---- observations ---------------------------------------------------------------------------------------------
export interface Reading {
  max: number | null;
  source: string;
  /** false when the number is a model analysis rather than the station's own report */
  official: boolean;
}

/** Highest reading so far today at the station: the station's own reports first, model analysis as a fallback. */
export async function getMaxSoFar(s: Station, tz: string, date: string, localHour: number): Promise<Reading> {
  const key = `obs:${s.icao}:${date}`;
  const e = mem.get(key) as Entry<Reading> | undefined;
  if (e && Date.now() - e.at < 4 * 60_000) return e.v;
  let out: Reading = { max: null, source: "none", official: false };
  try {
    const j = await guarded("weather.gov", () => getJson(`https://api.weather.gov/stations/${s.icao}/observations?limit=72`));
    const m = parseNwsMax(j, date, tz);
    if (m != null) out = { max: m, source: `NWS station ${s.icao} reports`, official: true };
  } catch {
    /* try the model analysis */
  }
  if (out.max == null) {
    try {
      const v = await guarded("open-meteo", async () => {
        const j = (await getJson(`https://api.open-meteo.com/v1/forecast?latitude=${s.lat}&longitude=${s.lon}&hourly=temperature_2m&temperature_unit=fahrenheit&timezone=${encodeURIComponent(tz)}&start_date=${date}&end_date=${date}`)) as { hourly?: { temperature_2m?: unknown[] } };
        return (j.hourly?.temperature_2m ?? []).slice(0, localHour + 1).map(num).filter(Number.isFinite);
      });
      if (v.length) out = { max: Math.max(...v), source: "Open-Meteo hourly (model analysis, approximate)", official: false };
    } catch {
      /* none */
    }
  }
  if (out.max != null) remember(key, out);
  else if (e && Date.now() - e.at < 40 * 60_000) return { ...e.v, source: `${e.v.source} (saved ${Math.round((Date.now() - e.at) / 60_000)} min ago)` };
  return out;
}

/** What the day's high turned out to be (approximate, from model analysis) so forecast bias can be learned. */
export async function getObservedHigh(s: Station, tz: string, date: string): Promise<number | null> {
  const key = `hi:${s.icao}:${date}`;
  const e = mem.get(key) as Entry<number> | undefined;
  if (e) return e.v;
  try {
    const v = await guarded("open-meteo", async () => {
      const j = (await getJson(`https://api.open-meteo.com/v1/forecast?latitude=${s.lat}&longitude=${s.lon}&daily=temperature_2m_max&temperature_unit=fahrenheit&timezone=${encodeURIComponent(tz)}&past_days=3&forecast_days=1`)) as { daily?: { time?: string[]; temperature_2m_max?: unknown[] } };
      const i = (j.daily?.time ?? []).indexOf(date);
      return i >= 0 ? num(j.daily?.temperature_2m_max?.[i]) : NaN;
    });
    if (Number.isFinite(v)) {
      remember(key, v);
      return v;
    }
  } catch {
    /* try again next scan */
  }
  return null;
}
