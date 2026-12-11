/** Forecast and observation fetchers (server side, network). Parsing is pure and tested. */
import type { Station } from "./cities.ts";

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);

/** Open-Meteo ensemble answer -> each member's daily high for the requested single day (°F). */
export function parseEnsembleHighs(json: unknown): number[] {
  const daily = (json as { daily?: Record<string, unknown> } | null)?.daily;
  if (!daily) return [];
  const out: number[] = [];
  for (const [k, v] of Object.entries(daily)) {
    if (!k.startsWith("temperature_2m_max") || !Array.isArray(v)) continue;
    const x = num(v[0]);
    if (Number.isFinite(x)) out.push(x);
  }
  return out;
}

/** NWS observation list -> highest reading today (°F), using whole-°C station values converted the way reports are. */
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

async function getJson(url: string, ms = 9000, headers: Record<string, string> = {}): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { accept: "application/json", "user-agent": "helios-desk/0.7 (paper-trading research)", ...headers } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

const cache = new Map<string, { at: number; v: unknown }>();
async function cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.v as T;
  const v = await fn();
  cache.set(key, { at: Date.now(), v });
  return v;
}

/** Members' forecast highs for a station and day: GFS + ICON + ECMWF ensembles pooled (about 100 members). */
export function fetchEnsembleHighs(s: Station, tz: string, date: string): Promise<number[]> {
  return cached(`ens:${s.icao}:${date}`, 15 * 60_000, async () => {
    const url = `https://ensemble-api.open-meteo.com/v1/ensemble?latitude=${s.lat}&longitude=${s.lon}&daily=temperature_2m_max&temperature_unit=fahrenheit&timezone=${encodeURIComponent(tz)}&start_date=${date}&end_date=${date}&models=gfs_seamless,icon_seamless,ecmwf_ifs025`;
    return parseEnsembleHighs(await getJson(url));
  });
}

/** Highest reading so far today at the station: real NWS observations first, model analysis as a fallback. */
export function fetchMaxSoFar(s: Station, tz: string, date: string, localHour: number): Promise<{ max: number | null; source: string }> {
  return cached(`obs:${s.icao}:${date}:${localHour}`, 5 * 60_000, async () => {
    try {
      const j = await getJson(`https://api.weather.gov/stations/${s.icao}/observations?limit=60`, 8000);
      const m = parseNwsMax(j, date, tz);
      if (m != null) return { max: m, source: `NWS ${s.icao} observations` };
    } catch {
      /* fall through */
    }
    try {
      const j = (await getJson(`https://api.open-meteo.com/v1/forecast?latitude=${s.lat}&longitude=${s.lon}&hourly=temperature_2m&temperature_unit=fahrenheit&timezone=${encodeURIComponent(tz)}&start_date=${date}&end_date=${date}`)) as { hourly?: { temperature_2m?: unknown[] } };
      const t = (j.hourly?.temperature_2m ?? []).slice(0, localHour + 1).map(num).filter(Number.isFinite);
      if (t.length) return { max: Math.max(...t), source: "Open-Meteo hourly (model analysis, approximate)" };
    } catch {
      /* none */
    }
    return { max: null, source: "none" };
  });
}
