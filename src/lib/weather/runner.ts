import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeAtomic } from "../trading/desk-io.ts";
import { buildBoard, newWeatherState, placeBets, settleBets, type Board, type WeatherState } from "./desk.ts";

export const WEATHER_SCAN_MS = 5 * 60_000;

export interface WeatherFile {
  state: WeatherState;
  board: Board | null;
}

export async function readWeather(dir: string): Promise<WeatherFile | null> {
  try {
    const j = JSON.parse(await readFile(join(dir, "weather.json"), "utf8")) as WeatherFile;
    return j && j.state && Array.isArray(j.state.bets) ? j : null;
  } catch {
    return null;
  }
}

/** One weather desk per user. The worker calls tick() every second; it only does real work every few minutes. */
export class WeatherRunner {
  private file: WeatherFile | null = null;
  private busy = false;
  private last = 0;
  private dir: string;
  private now: () => number;
  constructor(dir: string, now: () => number) {
    this.dir = dir;
    this.now = now;
  }

  async tick(opts: { auto: boolean; killed: boolean }) {
    if (this.busy || this.now() - this.last < WEATHER_SCAN_MS) return;
    this.busy = true;
    this.last = this.now();
    try {
      if (!this.file) this.file = (await readWeather(this.dir)) ?? { state: newWeatherState(), board: null };
      const t = this.now();
      let st = await settleBets(this.file.state, t);
      const { board, markets } = await buildBoard(st, t);
      void markets;
      st = { ...st, lastScanAt: t, scanError: board.errors.length ? board.errors.join(" · ") : null };
      // paper bets are placed only while Auto is on and the kill switch is off; the board is shown either way
      if (opts.auto && !opts.killed) st = placeBets(st, board, t);
      this.file = { state: st, board };
      await mkdir(this.dir, { recursive: true });
      await writeAtomic(join(this.dir, "weather.json"), JSON.stringify(this.file));
    } catch (e) {
      console.error("[helios-worker] weather tick failed:", e instanceof Error ? e.message : e);
    } finally {
      this.busy = false;
    }
  }
}
