/**
 * Cities with daily-high markets. A market settles on ONE station's reading, so the forecast must be for that
 * station, not the city centre. The two venues do not always use the same station (for example New York), so each
 * venue has its own entry. The market's own rules text is shown on the Weather page so you can confirm the station.
 */
export interface Station {
  icao: string;
  lat: number;
  lon: number;
  label: string;
}

export interface City {
  key: string;
  name: string;
  /** IANA time zone, for "which day is it there" */
  tz: string;
  /** words that identify the city in a market title */
  aliases: string[];
  polymarket: Station;
  kalshi: Station & { series: string };
}

const st = (icao: string, lat: number, lon: number, label: string): Station => ({ icao, lat, lon, label });

export const CITIES: City[] = [
  { key: "nyc", name: "New York", tz: "America/New_York", aliases: ["new york city", "new york", "nyc"], polymarket: st("KLGA", 40.7769, -73.874, "LaGuardia Airport"), kalshi: { ...st("KNYC", 40.7789, -73.9692, "Central Park"), series: "KXHIGHNY" } },
  { key: "chicago", name: "Chicago", tz: "America/Chicago", aliases: ["chicago"], polymarket: st("KORD", 41.9742, -87.9073, "O'Hare Airport"), kalshi: { ...st("KMDW", 41.7868, -87.7522, "Midway Airport"), series: "KXHIGHCHI" } },
  { key: "miami", name: "Miami", tz: "America/New_York", aliases: ["miami"], polymarket: st("KMIA", 25.7959, -80.287, "Miami Intl Airport"), kalshi: { ...st("KMIA", 25.7959, -80.287, "Miami Intl Airport"), series: "KXHIGHMIA" } },
  { key: "la", name: "Los Angeles", tz: "America/Los_Angeles", aliases: ["los angeles", "la"], polymarket: st("KLAX", 33.9416, -118.4085, "LAX Airport"), kalshi: { ...st("KLAX", 33.9416, -118.4085, "LAX Airport"), series: "KXHIGHLAX" } },
  { key: "denver", name: "Denver", tz: "America/Denver", aliases: ["denver"], polymarket: st("KDEN", 39.8561, -104.6737, "Denver Intl Airport"), kalshi: { ...st("KDEN", 39.8561, -104.6737, "Denver Intl Airport"), series: "KXHIGHDEN" } },
  { key: "austin", name: "Austin", tz: "America/Chicago", aliases: ["austin"], polymarket: st("KAUS", 30.1945, -97.6699, "Austin-Bergstrom Airport"), kalshi: { ...st("KAUS", 30.1945, -97.6699, "Austin-Bergstrom Airport"), series: "KXHIGHAUS" } },
  { key: "houston", name: "Houston", tz: "America/Chicago", aliases: ["houston"], polymarket: st("KHOU", 29.6454, -95.2789, "Hobby Airport"), kalshi: { ...st("KHOU", 29.6454, -95.2789, "Hobby Airport"), series: "KXHIGHTHOU" } },
  { key: "sf", name: "San Francisco", tz: "America/Los_Angeles", aliases: ["san francisco"], polymarket: st("KSFO", 37.6213, -122.379, "SFO Airport"), kalshi: { ...st("KSFO", 37.6213, -122.379, "SFO Airport"), series: "KXHIGHTSFO" } },
  { key: "seattle", name: "Seattle", tz: "America/Los_Angeles", aliases: ["seattle"], polymarket: st("KSEA", 47.4502, -122.3088, "Sea-Tac Airport"), kalshi: { ...st("KSEA", 47.4502, -122.3088, "Sea-Tac Airport"), series: "KXHIGHTSEA" } },
  { key: "atlanta", name: "Atlanta", tz: "America/New_York", aliases: ["atlanta"], polymarket: st("KATL", 33.6407, -84.4277, "Hartsfield-Jackson Airport"), kalshi: { ...st("KATL", 33.6407, -84.4277, "Hartsfield-Jackson Airport"), series: "KXHIGHTATL" } },
  { key: "dallas", name: "Dallas", tz: "America/Chicago", aliases: ["dallas"], polymarket: st("KDAL", 32.8471, -96.8518, "Love Field"), kalshi: { ...st("KDFW", 32.8998, -97.0403, "DFW Airport"), series: "KXHIGHTDAL" } },
];

export const cityByAlias = (text: string): City | null => {
  const t = text.toLowerCase();
  let best: { c: City; len: number } | null = null;
  for (const c of CITIES) {
    for (const a of c.aliases) {
      const re = new RegExp(`\\b${a.replace(/\s+/g, "\\s+")}\\b`);
      if (re.test(t) && (!best || a.length > best.len)) best = { c, len: a.length };
    }
  }
  return best?.c ?? null;
};

/** Local calendar date (YYYY-MM-DD) and hour in a time zone. */
export function localClock(tz: string, now: number): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date(now));
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { date: `${g("year")}-${g("month")}-${g("day")}`, hour: Number(g("hour")) };
}

export const daysBetween = (fromDate: string, toDate: string) => Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / 86_400_000);
