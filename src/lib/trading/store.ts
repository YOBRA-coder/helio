import { create } from "zustand";
import { isTheme, MODEL_VERSION, runBacktest, STARTING_CASH } from "./engine.ts";
import { applyCommand, applyQuotes, applyTape, hydrateCore, makeCore, tickCore } from "./ledger.ts";
import { getDesk, sendCommand, type DeskView } from "./desk-api.ts";
import { fetchResolutionsFn, fetchTape } from "./tape.ts";
import { DEFAULT_GATE, calibrationNote, evaluateGate, powerNote, summarize } from "./trial.ts";
import type { LiveQuote } from "./book-socket.ts";
import type { BacktestReport, BrierBasis, DeskCommand, DeskCore, Mode, RiskConfig, ThemeId } from "./types.ts";

const STORAGE_KEY = "helios-desk-v2";
const THEME_KEY = "helios-theme";

export type DeskSource = "connecting" | "server" | "server-offline" | "local";

export interface DeskState extends DeskCore {
  theme: ThemeId;
  booted: boolean;
  now: number;
  source: DeskSource;
  workerAlive: boolean;
  workerVersion: string | null;
  health: import("./desk-io.ts").WorkerHealth | null;
  heartbeatAgeMs: number | null;
  workerState: "up" | "slow" | "down";
  workerDataDir: string | null;
  commandNote: string | null;
  liveStatus: "idle" | "loading" | "ok" | "error";
  liveError: string | null;
  liveFetchedAt: number;
  bookStatus: "idle" | "connecting" | "live" | "down";
  backtest: BacktestReport | null;
  trial: NonNullable<DeskView["trial"]> | null;
  liveEnv: DeskView["liveEnv"];
  signedIn: boolean;
  email: string | null;
  setEmail: (e: string | null) => void;
  boot: () => void;
  syncServer: () => Promise<void>;
  /** advance `now` by the browser clock (server mode only changes `now` every poll otherwise) */
  tickClock: () => void;
  tick: () => void;
  refreshLive: () => Promise<void>;
  applyLiveQuotes: (quotes: LiveQuote[]) => void;
  setBookStatus: (status: DeskState["bookStatus"]) => void;
  dispatch: (cmd: DeskCommand) => Promise<void>;
  approve: (signalId: string) => void;
  reject: (signalId: string) => void;
  setMode: (mode: Mode) => void;
  setGateBasis: (basis: BrierBasis) => void;
  setKilled: (on: boolean) => void;
  updateRisk: (partial: Partial<RiskConfig>) => void;
  setTheme: (theme: ThemeId) => void;
  runStudy: () => void;
  flatten: (positionId: string) => void;
  simulateMismatch: () => void;
  clearMismatch: () => void;
  markAlertsRead: () => void;
  resetTrial: () => void;
}

const CORE_KEYS: Array<keyof DeskCore> = [
  "risk", "mode", "gateBasis", "killed", "cash", "simMarkets", "liveMarkets", "signals", "orders", "fills", "positions", "alerts",
  "audit", "curve", "dayKey", "dayStartEquity", "peakEquity", "circuitKind", "reconcileNote", "spot", "spotSource",
  "spots", "spotDtMs", "tickCount", "scores", "blend", "hist", "context", "trialStartedAt", "live", "startingCash", "circuitAt", "weatherBets",
];

function pickCore(s: DeskState): DeskCore {
  const out: Record<string, unknown> = {};
  for (const k of CORE_KEYS) out[k] = s[k];
  return out as unknown as DeskCore;
}

function readLocal(): unknown {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

function writeLocal(core: DeskCore) {
  try {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...core, simMarkets: [], liveMarkets: [], scores: core.scores.slice(0, 500), curve: core.curve.slice(-300), audit: core.audit.slice(0, 120), spots: core.spots.slice(-120) }),
    );
  } catch {
    /* storage can be blocked or full; the desk still runs */
  }
}

let pending: { risk?: Partial<RiskConfig>; mode?: Mode; gateBasis?: BrierBasis; killed?: boolean; at: number } | null = null;
/** version of the last desk snapshot we downloaded; sent back so an unchanged snapshot is not downloaded again */
let lastRev: string | undefined;
/** server clock minus this browser's clock, so countdowns can tick every second between polls */
let clockSkew = 0;
/** how long a just-changed setting stays on screen while the worker catches up (it applies commands within ~1s, saves within ~5s) */
const HOLD_MS = 30_000;

function localTrial(core: DeskCore, now: number): DeskState["trial"] {
  const summary = summarize(core, now, core.startingCash ?? STARTING_CASH);
  const gate = evaluateGate(summary, core.risk.drawdownLimit, DEFAULT_GATE);
  return { summary, checks: gate.checks, eligible: gate.eligible, power: powerNote(summary), calibration: calibrationNote(summary), recent: core.scores.slice(0, 40) };
}

const noEnv = { enabled: false, hasKey: false, hasFunder: false, hasOwnerToken: false };

/**
 * One stale poll is not an outage: a slow step or a page opening a moment after a save can look stale for a second.
 * Only after this many stale polls in a row (about 10 s) does the screen say the worker is offline.
 */
const OFFLINE_AFTER_POLLS = 3;
let staleStreak = 0;
function sourceFor(alive: boolean): DeskSource {
  if (alive) {
    staleStreak = 0;
    return "server";
  }
  staleStreak += 1;
  return staleStreak >= OFFLINE_AFTER_POLLS ? "server-offline" : "server";
}

export const useDesk = create<DeskState>((set, get) => ({
  ...makeCore(0),
  theme: "orchard",
  booted: false,
  now: 0,
  source: "connecting",
  workerAlive: false,
  workerVersion: null,
  health: null,
  heartbeatAgeMs: null,
  workerState: "up",
  workerDataDir: null,
  commandNote: null,
  liveStatus: "idle",
  liveError: null,
  liveFetchedAt: 0,
  bookStatus: "idle",
  backtest: null,
  trial: null,
  liveEnv: noEnv,
  signedIn: false,
  email: null,
  setEmail: (e) => set({ email: e }),

  boot: () => {
    if (get().booted) return;
    let theme: ThemeId = "orchard";
    try {
      const t = window.localStorage.getItem(THEME_KEY);
      if (isTheme(t)) theme = t;
    } catch {
      /* ignore */
    }
    const now = Date.now();
    const core = hydrateCore(readLocal(), now);
    document.documentElement.dataset.theme = theme;
    set({ ...core, theme, booted: true, now });
    void get().syncServer();
  },

  syncServer: async () => {
    try {
      const view = await getDesk({ data: { since: lastRev } });
      if (view.now) clockSkew = view.now - Date.now();
      if (view.unchanged) {
        // the worker has not saved since the last poll: refresh only what changes between saves
        set({
          source: sourceFor(view.alive),
          workerAlive: view.alive,
          workerState: view.workerState ?? "up",
          workerDataDir: view.workerDataDir ?? null,
          workerVersion: view.workerVersion ?? null,
          health: view.health ?? null,
          heartbeatAgeMs: view.heartbeatAgeMs,
          commandNote: view.lastCommandNote,
          now: view.now,
          liveFetchedAt: view.tapeAt,
          bookStatus: view.quotesAt && view.now - view.quotesAt < 10_000 ? "live" : view.alive ? "connecting" : "down",
        });
        return;
      }
      lastRev = view.rev;
      if (view.core) {
        const alive = view.alive;
        // keep a just-changed setting on screen until the worker has applied it
        const hold = pending && Date.now() - pending.at < HOLD_MS ? pending : null;
        if (pending && !hold) pending = null;
        if (hold?.risk && Object.entries(hold.risk).every(([k, v]) => (view.core!.risk as unknown as Record<string, unknown>)[k] === v)) pending = null;
        set({
          ...view.core,
          ...(hold?.risk ? { risk: { ...view.core.risk, ...hold.risk } } : {}),
          ...(hold?.mode ? { mode: hold.mode } : {}),
          ...(hold?.gateBasis ? { gateBasis: hold.gateBasis } : {}),
          ...(hold?.killed != null ? { killed: hold.killed } : {}),
          source: sourceFor(alive),
          workerAlive: alive,
          workerState: view.workerState ?? "up",
          workerDataDir: view.workerDataDir ?? null,
          workerVersion: view.workerVersion ?? null,
          health: view.health ?? null,
          heartbeatAgeMs: view.heartbeatAgeMs,
          commandNote: view.lastCommandNote,
          trial: view.trial,
          liveEnv: view.liveEnv,
          signedIn: view.signedIn,
          now: view.now,
          liveStatus: view.feedError && view.core.liveMarkets.length === 0 ? "error" : view.core.liveMarkets.length ? "ok" : "loading",
          liveError: view.feedError,
          liveFetchedAt: view.tapeAt,
          bookStatus: view.quotesAt && view.now - view.quotesAt < 10_000 ? "live" : alive ? "connecting" : "down",
        });
        return;
      }
      // No worker has ever written state: run the same ledger in this tab.
      set({ source: "local", liveEnv: view.liveEnv, signedIn: view.signedIn, workerAlive: false });
    } catch {
      if (get().source === "connecting") set({ source: "local" });
    }
  },

  tickClock: () => {
    const s = get();
    if (!s.booted || s.source === "local" || s.source === "connecting") return;
    set({ now: Date.now() + clockSkew });
  },

  tick: () => {
    const s = get();
    if (!s.booted || s.source !== "local") return;
    const now = Date.now();
    const core = tickCore(pickCore(s), { now, spot: s.spot || null });
    set({ ...core, now, trial: localTrial(core, now) });
    if (core.tickCount % 5 === 0) writeLocal(core);
  },

  refreshLive: async () => {
    const s = get();
    if (s.source !== "local") return;
    if (s.liveStatus !== "ok") set({ liveStatus: "loading" });
    try {
      const tape = await fetchTape();
      const now = Date.now();
      let core = applyTape(pickCore(get()), tape, {}, now);
      const held = core.positions.filter((p) => p.status === "open" && p.kind === "live").map((p) => p.marketId.replace(/^poly-/, ""));
      let resolutions: Record<string, boolean> = {};
      if (held.length) resolutions = await fetchResolutionsFn({ data: { ids: held } }).catch(() => ({}));
      core = tickCore(core, { now, spot: tape.spot, spotSource: tape.spotSource, spotFresh: Boolean(tape.spot), spotDtMs: 12_000, resolutions });
      set({
        ...core,
        now,
        liveStatus: tape.error && core.liveMarkets.length === 0 ? "error" : "ok",
        liveError: tape.error,
        liveFetchedAt: tape.fetchedAt,
        trial: localTrial(core, now),
      });
    } catch {
      set({ liveStatus: "error", liveError: "Could not reach the public market feed." });
    }
  },

  applyLiveQuotes: (quotes) => {
    if (get().source !== "local" || quotes.length === 0) return;
    set(applyQuotes(pickCore(get()), quotes, Date.now()));
  },

  setBookStatus: (status) => {
    if (get().source !== "local" || get().bookStatus === status) return;
    set({ bookStatus: status });
  },

  dispatch: async (cmd) => {
    const s = get();
    if (s.source === "local") {
      if (cmd.type.startsWith("live")) {
        set({ commandNote: s.signedIn ? "The worker has not picked up your desk yet. Start it with npm run worker; live needs it." : "Sign in to use the server desk and live trading. The browser desk is paper only." });
        return;
      }
      const now = Date.now();
      const core = applyCommand(pickCore(s), cmd, now);
      set({ ...core, now, trial: localTrial(core, now) });
      writeLocal(core);
      return;
    }
    // show the change immediately; the worker confirms it a moment later
    if (cmd.type === "updateRisk") {
      pending = { ...pending, risk: { ...pending?.risk, ...cmd.risk }, at: Date.now() };
      set({ risk: { ...s.risk, ...cmd.risk } });
    } else if (cmd.type === "setMode") {
      pending = { ...pending, mode: cmd.mode, at: Date.now() };
      set({ mode: cmd.mode });
    } else if (cmd.type === "setGateBasis") {
      pending = { ...pending, gateBasis: cmd.basis, at: Date.now() };
      set({ gateBasis: cmd.basis });
    } else if (cmd.type === "setKilled") {
      pending = { ...pending, killed: cmd.on, at: Date.now() };
      set({ killed: cmd.on });
    }
    if (s.source === "server-offline") {
      set({ commandNote: "The desk worker is offline. Start it with npm run worker; commands queue until it is back." });
    }
    try {
      const res = await sendCommand({ data: { cmd } });
      set({ commandNote: res.ok ? null : (res.error ?? "Command refused") });
      window.setTimeout(() => void get().syncServer(), 600);
    } catch {
      set({ commandNote: "Could not reach the server." });
    }
  },

  approve: (signalId) => void get().dispatch({ type: "approve", signalId }),
  reject: (signalId) => void get().dispatch({ type: "reject", signalId }),
  setMode: (mode) => void get().dispatch({ type: "setMode", mode }),
  setGateBasis: (basis) => void get().dispatch({ type: "setGateBasis", basis }),
  setKilled: (on) => void get().dispatch({ type: "setKilled", on }),
  updateRisk: (risk) => void get().dispatch({ type: "updateRisk", risk }),
  flatten: (positionId) => void get().dispatch({ type: "flatten", positionId }),
  simulateMismatch: () => void get().dispatch({ type: "simulateMismatch" }),
  clearMismatch: () => void get().dispatch({ type: "clearMismatch" }),
  markAlertsRead: () => void get().dispatch({ type: "markAlertsRead" }),
  resetTrial: () => void get().dispatch({ type: "resetTrial" }),

  setTheme: (theme) => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem(THEME_KEY, theme);
    } catch {
      /* ignore */
    }
    set({ theme });
  },

  runStudy: () => set({ backtest: runBacktest(get().risk) }),
}));

export { MODEL_VERSION };
