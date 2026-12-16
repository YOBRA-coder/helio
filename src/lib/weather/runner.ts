import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeAtomic } from "../trading/desk-io.ts";
import { exposureOf } from "../trading/ledger.ts";
import type { DeskCommand, DeskCore } from "../trading/types.ts";
import { learn, newWeatherState, normalizeState, planBets, resolveOpen, scan, type Account, type Board, type WeatherState } from "./desk.ts";
import { flushForecastCache, forecastStatus, loadForecastCache } from "./forecast.ts";

export const WEATHER_SCAN_MS = 5 * 60_000;

export interface WeatherFile {
  state: WeatherState;
  board: Board | null;
  /** data sources that are currently being rate-limited */
  backoffs: Array<{ host: string; minutes: number }>;
  /** why the desk is not placing bets right now (Auto off, kill switch...), shown above the board */
  idleReason: string | null;
}

export async function readWeather(dir: string): Promise<WeatherFile | null> {
  try {
    const j = JSON.parse(await readFile(join(dir, "weather.json"), "utf8")) as Partial<WeatherFile>;
    const state = normalizeState(j?.state);
    // a file from an older version reads as "no file": the next scan writes a current one
    if (!state) return null;
    return { state, board: j.board && Array.isArray(j.board.groups) ? j.board : null, backoffs: Array.isArray(j.backoffs) ? j.backoffs : [], idleReason: j.idleReason ?? null };
  } catch {
    return null;
  }
}

export interface WeatherTickCtx {
  auto: boolean;
  core: DeskCore;
  inject: (cmd: DeskCommand) => void;
}

/** One weather desk per user. The worker calls tick() every second; it only does real work every few minutes. */
export class WeatherRunner {
  private file: WeatherFile | null = null;
  private busy = false;
  private last = 0;
  private cacheReady = false;
  private dir: string;
  private now: () => number;
  constructor(dir: string, now: () => number) {
    this.dir = dir;
    this.now = now;
  }

  async tick(ctx: WeatherTickCtx) {
    if (this.busy || this.now() - this.last < WEATHER_SCAN_MS) return;
    this.busy = true;
    this.last = this.now();
    try {
      if (!this.cacheReady) {
        await loadForecastCache(join(this.dir, "..", ".."));
        this.cacheReady = true;
      }
      if (!this.file) this.file = (await readWeather(this.dir)) ?? { state: newWeatherState(), board: null, backoffs: [], idleReason: null };
      const t = this.now();
      const core = ctx.core;
      const bets = core.weatherBets ?? [];

      // 1. book the bets the venues have settled (the shared ledger pays them out)
      const open = bets.filter((b) => b.status === "open");
      for (const r of await resolveOpen(open.slice(0, 30))) ctx.inject({ type: "weatherSettle", id: r.id, yesWon: r.yesWon });

      // 2. learn from everything priced so far
      let st = await learn(this.file.state, t, bets);

      // 3. price the menu against the shared account
      const blocked = core.killed ? "Kill switch is on: no new bets until you clear it" : core.circuitKind ? "A loss breaker is active on the account: no new bets until it clears" : null;
      const weatherOpen = open.reduce((s, b) => s + b.cost, 0);
      const acct: Account = {
        cash: core.cash,
        btcExposure: exposureOf(core.positions, core.orders),
        weatherOpen,
        maxStake: core.risk.maxStake,
        sharedMaxExposure: core.risk.maxExposure,
        blocked,
      };
      const held = new Set(open.map((b) => b.marketId));
      const scanned = await scan(st, acct, (id) => held.has(id), t);
      st = { ...scanned.st, lastScanAt: t, scanError: scanned.board.errors.length ? scanned.board.errors.join(" · ") : null };

      // 4. bet only while Auto is on; the board shows the same decisions either way
      let idleReason: string | null = null;
      if (!ctx.auto) idleReason = "Auto is off, so nothing is placed. The board shows what the desk would do.";
      else if (blocked) idleReason = blocked;
      else if (!st.cfg.enabled) idleReason = "The weather desk is switched off.";
      if (!idleReason) {
        const plan = planBets(st, scanned.board, acct, t);
        const ids = new Set(plan.map((b) => b.marketId));
        for (const b of plan) ctx.inject({ type: "weatherPlace", bet: b });
        st = { ...st, scores: st.scores.map((s) => (ids.has(s.id) ? { ...s, bet: true } : s)) };
      }

      this.file = { state: st, board: scanned.board, backoffs: forecastStatus().backoffs, idleReason };
      await mkdir(this.dir, { recursive: true });
      await writeAtomic(join(this.dir, "weather.json"), JSON.stringify(this.file));
      await flushForecastCache();
    } catch (e) {
      console.error("[helios-worker] weather tick failed:", e instanceof Error ? e.message : e);
    } finally {
      this.busy = false;
    }
  }
}
