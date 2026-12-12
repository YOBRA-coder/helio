import { createServerFn } from "@tanstack/react-start";
import type { DeskCommand, DeskCore } from "./types.ts";
import type { GateCheck, TrialSummary } from "./trial.ts";

/** What the browser sees: the core with the heavy arrays trimmed, plus server-computed trial stats. */
export interface DeskView {
  /** version of the snapshot this answer describes; send it back as `since` to skip an unchanged download */
  rev?: string;
  /** true when `since` matched: nothing but the liveness fields below is filled in */
  unchanged?: boolean;
  alive: boolean;
  /** up / slow (process alive, this desk not saving) / down */
  workerState?: "up" | "slow" | "down";
  /** where the worker says its data folder is; shown when it is running but this desk is stale */
  workerDataDir?: string | null;
  heartbeatAgeMs: number | null;
  workerStartedAt: number | null;
  tapeAt: number;
  quotesAt: number;
  feedError: string | null;
  lastCommandNote: string | null;
  workerVersion?: string | null;
  health?: import("./desk-io.ts").WorkerHealth | null;
  core: DeskCore | null;
  trial: {
    summary: TrialSummary;
    checks: GateCheck[];
    eligible: boolean;
    power: string;
    calibration: string;
    recent: DeskCore["scores"];
  } | null;
  liveEnv: { enabled: boolean; hasKey: boolean; hasFunder: boolean; hasOwnerToken: boolean };
  signedIn: boolean;
  now: number;
}

const COMMAND_TYPES = new Set([
  "approve", "reject", "setMode", "setGateBasis", "setKilled", "updateRisk", "flatten", "simulateMismatch",
  "clearMismatch", "markAlertsRead", "resetTrial", "setBalance", "liveSetStatus", "liveUpdate", "liveSend",
]);

/** The parsed, trimmed and summarised view of one snapshot version, so a poll between worker writes costs almost nothing. */
const viewCache = new Map<string, { rev: string; parts: Pick<DeskView, "workerVersion" | "health" | "workerStartedAt" | "tapeAt" | "quotesAt" | "feedError" | "lastCommandNote" | "core" | "trial" | "liveEnv"> }>();

export const getDesk = createServerFn({ method: "GET" })
  .validator((input: { since?: string } | undefined) => ({ since: typeof input?.since === "string" ? input.since : undefined }))
  .handler(async ({ data }): Promise<DeskView> => {
    const { readSnapshotCached, HEARTBEAT_STALE_MS, readPulse, workerState, dataDir } = await import("./desk-io.ts");
    const sess = await import("../accounts/session.server.ts");
    const { summarize, evaluateGate, powerNote, calibrationNote, DEFAULT_GATE } = await import("./trial.ts");
    const { STARTING_CASH } = await import("./engine.ts");
    const { liveEnv } = await import("./live.ts");
    const now = Date.now();
    const user = await sess.currentUser();
    const env = { ...liveEnv(), hasOwnerToken: true };
    const dir = user ? sess.accounts().userDir(user.id) : null;
    const hit = dir ? await readSnapshotCached(dir) : null;
    if (!hit || !dir) {
      return {
        alive: false, heartbeatAgeMs: null, workerStartedAt: null, tapeAt: 0, quotesAt: 0, feedError: null,
        lastCommandNote: null, core: null, trial: null, liveEnv: env, signedIn: Boolean(user), now,
      };
    }
    const { snap, rev } = hit;
    const age = snap.heartbeat > 0 ? now - snap.heartbeat : null;
    const alive = age != null && age < HEARTBEAT_STALE_MS;
    const pulse = alive ? null : await readPulse(dataDir());
    const ws = workerState(age, pulse ? now - pulse.at : null);
    const extra = { workerState: ws, workerDataDir: pulse?.dataDir ?? null };
    if (data.since && data.since === rev) {
      return {
        rev, unchanged: true, alive, ...extra, heartbeatAgeMs: age, workerStartedAt: snap.workerStartedAt, tapeAt: snap.tapeAt, quotesAt: snap.quotesAt,
        feedError: snap.feedError, lastCommandNote: snap.lastCommandNote, workerVersion: snap.workerVersion, health: snap.health ?? null, core: null, trial: null, liveEnv: snap.liveEnv, signedIn: true, now,
      };
    }
    let cached = viewCache.get(dir);
    if (!cached || cached.rev !== rev) {
      const summary = summarize(snap.core, now, snap.core.startingCash ?? STARTING_CASH);
      const gate = evaluateGate(summary, snap.core.risk.drawdownLimit, DEFAULT_GATE);
      const trimmed: DeskCore = {
        ...snap.core,
        scores: [],
        hist: Object.fromEntries(Object.entries(snap.core.hist ?? {}).map(([k, v]) => [k, v.slice(-150)])),
        curve: snap.core.curve.slice(-600),
        audit: snap.core.audit.slice(0, 120),
        signals: snap.core.signals.slice(0, 60),
        orders: snap.core.orders.slice(0, 60),
        fills: snap.core.fills.slice(0, 60),
        positions: snap.core.positions.slice(0, 200),
        spots: snap.core.spots.slice(-120),
      };
      cached = {
        rev,
        parts: {
          workerVersion: snap.workerVersion, health: snap.health ?? null,
          workerStartedAt: snap.workerStartedAt, tapeAt: snap.tapeAt, quotesAt: snap.quotesAt, feedError: snap.feedError,
          lastCommandNote: snap.lastCommandNote, core: trimmed, liveEnv: snap.liveEnv,
          trial: { summary, checks: gate.checks, eligible: gate.eligible, power: powerNote(summary), calibration: calibrationNote(summary), recent: snap.core.scores.slice(0, 200) },
        },
      };
      viewCache.set(dir, cached);
    }
    return { rev, alive, ...extra, heartbeatAgeMs: age, ...cached.parts, signedIn: true, now };
  });

export const sendCommand = createServerFn({ method: "POST" })
  .validator((input: { cmd: DeskCommand }) => input)
  .handler(async ({ data }): Promise<{ ok: boolean; error?: string }> => {
    const { enqueueCommand } = await import("./desk-io.ts");
    const sess = await import("../accounts/session.server.ts");
    sess.assertSameSite();
    const user = await sess.currentUser();
    if (!user) return { ok: false, error: "Sign in to control the server desk." };
    const cmd = data.cmd;
    if (!cmd || typeof cmd.type !== "string" || !COMMAND_TYPES.has(cmd.type)) return { ok: false, error: "Unknown command" };
    await enqueueCommand(sess.accounts().userDir(user.id), cmd);
    return { ok: true };
  });

export interface BacktestView {
  job: { status: "idle" | "running" | "done" | "error"; phase: string; done: number; total: number; startedAt: number | null; error: string | null; days: number };
  report: import("./backtest.ts").RealBacktestReport | null;
}

export const getBacktest = createServerFn({ method: "GET" }).handler(async (): Promise<BacktestView> => {
  const { jobState, loadReport } = await import("./backtest-job.ts");
  return { job: jobState(), report: await loadReport() };
});

export const startBacktest = createServerFn({ method: "POST" })
  .validator((i: { days: number; max: number }) => i)
  .handler(async ({ data }): Promise<{ ok: boolean; error?: string }> => {
    const sess = await import("../accounts/session.server.ts");
    sess.assertSameSite();
    if (!(await sess.currentUser())) return { ok: false, error: "Sign in to run a real-data backtest." };
    const { jobState, runJob } = await import("./backtest-job.ts");
    if (jobState().status === "running") return { ok: false, error: "A backtest is already running." };
    const days = Math.min(30, Math.max(1, Math.round(Number(data.days) || 7)));
    const max = Math.min(1500, Math.max(50, Math.round(Number(data.max) || 400)));
    void runJob({ days, maxPerSeries: max, useCache: false }).catch(() => {});
    return { ok: true };
  });

const MAX_BACKUP_BYTES = 25 * 1024 * 1024;

/** Everything that makes up the desk (book, scores, trial clock, limits). Keys and passwords are never included. */
export const exportBackup = createServerFn({ method: "POST" }).handler(
  async (): Promise<{ ok: boolean; error?: string; filename?: string; json?: string }> => {
    const { readSnapshot } = await import("./desk-io.ts");
    const sess = await import("../accounts/session.server.ts");
    sess.assertSameSite();
    const user = await sess.currentUser();
    if (!user) return { ok: false, error: "Sign in first." };
    const snap = await readSnapshot(sess.accounts().userDir(user.id));
    if (!snap) return { ok: false, error: "No desk data yet. Start the worker first." };
    const body = { kind: "helios-backup", version: 1, exportedAt: new Date().toISOString(), core: snap.core };
    return { ok: true, filename: `helios-backup-${new Date().toISOString().slice(0, 10)}.json`, json: JSON.stringify(body) };
  },
);

export const restoreBackup = createServerFn({ method: "POST" })
  .validator((i: { json: string }) => i)
  .handler(async ({ data }): Promise<{ ok: boolean; error?: string }> => {
    const { writeRestore, readSnapshot, backupSnapshot } = await import("./desk-io.ts");
    const sess = await import("../accounts/session.server.ts");
    sess.assertSameSite();
    const user = await sess.currentUser();
    if (!user) return { ok: false, error: "Sign in first." };
    if (typeof data.json !== "string" || data.json.length > MAX_BACKUP_BYTES) return { ok: false, error: "That file is too large to be a Helios backup." };
    let parsed: { kind?: unknown; version?: unknown; core?: Record<string, unknown> };
    try {
      parsed = JSON.parse(data.json);
    } catch {
      return { ok: false, error: "That is not valid JSON." };
    }
    const c = parsed.core;
    if (parsed.kind !== "helios-backup" || !c || typeof c !== "object" || !Array.isArray(c.positions) || !Array.isArray(c.scores) || typeof c.cash !== "number") {
      return { ok: false, error: "That file is not a Helios backup." };
    }
    const dir = sess.accounts().userDir(user.id);
    if (await readSnapshot(dir)) await backupSnapshot(dir); // keep the current desk as desk.bak.json before replacing it
    await writeRestore(dir, JSON.stringify({ core: c }));
    return { ok: true };
  });

/** The build the server is running. The browser compares it with its own to offer an update. */
export const getVersion = createServerFn({ method: "GET" }).handler(async (): Promise<{ build: string }> => ({ build: __BUILD_ID__ }));
