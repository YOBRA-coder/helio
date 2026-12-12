/**
 * Node-only persistence shared by the worker (writer) and the server functions (reader/enqueuer).
 * One writer: the worker. Everything else sends commands through the queue directory.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile, appendFile, copyFile } from "node:fs/promises";
import { join } from "node:path";
import type { DeskCommand, DeskCore } from "./types.ts";

/** A saved desk older than this means the worker is not keeping it up. 45s rides out one slow network step without a false alarm. */
export const HEARTBEAT_STALE_MS = 45_000;
/** The worker process itself reports in this often, whether or not a trading step is slow. */
export const PULSE_FRESH_MS = 15_000;

export interface WorkerPulse {
  at: number;
  startedAt: number;
  pid: number;
  dataDir: string;
  desks: number;
  lastStepOkAt: number;
}

/** worker-pulse.json: proof the worker PROCESS is alive and which data folder it is using. */
export async function writePulse(root: string, pulse: WorkerPulse) {
  await mkdir(root, { recursive: true });
  await writeAtomic(join(root, "worker-pulse.json"), JSON.stringify(pulse));
}

export async function readPulse(root: string): Promise<WorkerPulse | null> {
  try {
    const p = JSON.parse(await readFile(join(root, "worker-pulse.json"), "utf8")) as WorkerPulse;
    return p && typeof p.at === "number" ? p : null;
  } catch {
    return null;
  }
}

/** up: saving normally. slow: the process is alive but this desk has not saved lately. down: no sign of the worker. */
export function workerState(deskAgeMs: number | null, pulseAgeMs: number | null): "up" | "slow" | "down" {
  if (deskAgeMs != null && deskAgeMs < HEARTBEAT_STALE_MS) return "up";
  if (pulseAgeMs != null && pulseAgeMs < PULSE_FRESH_MS) return "slow";
  return "down";
}

export function dataDir(env: Record<string, string | undefined> = process.env) {
  return env.HELIOS_DATA_DIR?.trim() || join(process.cwd(), "data");
}

export interface Snapshot {
  core: DeskCore;
  heartbeat: number;
  workerStartedAt: number;
  workerVersion: string;
  tapeAt: number;
  quotesAt: number;
  feedError: string | null;
  liveEnv: { enabled: boolean; hasKey: boolean; hasFunder: boolean; hasOwnerToken: boolean };
  lastCommandNote: string | null;
  health?: WorkerHealth;
}

export interface WorkerHealth {
  venues: Array<{ name: string; state: string; used: boolean; ageMs: number | null }>;
  book: { state: string; tokens: number; quotes: number } | null;
}

export async function writeAtomic(path: string, data: string) {
  const tmp = `${path}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  await writeFile(tmp, data, "utf8");
  await rename(tmp, path);
}

export async function writeSnapshot(dir: string, snap: Snapshot) {
  await mkdir(dir, { recursive: true });
  await writeAtomic(join(dir, "desk.json"), JSON.stringify(snap));
}

export async function backupSnapshot(dir: string) {
  try {
    await copyFile(join(dir, "desk.json"), join(dir, "desk.bak.json"));
  } catch {
    /* nothing to back up yet */
  }
}

export async function readSnapshot(dir: string): Promise<Snapshot | null> {
  for (const name of ["desk.json", "desk.bak.json"]) {
    try {
      const parsed = JSON.parse(await readFile(join(dir, name), "utf8")) as Snapshot;
      if (parsed && typeof parsed === "object" && parsed.core) return parsed;
    } catch {
      /* try the backup */
    }
  }
  return null;
}

const snapCache = new Map<string, { rev: string; snap: Snapshot }>();

/**
 * Same as readSnapshot, but the file is only parsed again when it actually changed on disk (the worker rewrites it every
 * ~5s). The web server used to re-read and re-parse a multi-megabyte file on every poll from every open tab; now a
 * poll costs one stat(). `rev` identifies the version so the browser can skip the download when nothing changed.
 */
export async function readSnapshotCached(dir: string): Promise<{ snap: Snapshot; rev: string } | null> {
  try {
    const st = await stat(join(dir, "desk.json"));
    const rev = `${Math.round(st.mtimeMs)}-${st.size}`;
    const hit = snapCache.get(dir);
    if (hit && hit.rev === rev) return hit;
    const snap = await readSnapshot(dir);
    if (!snap) return null;
    const entry = { rev, snap };
    snapCache.set(dir, entry);
    return entry;
  } catch {
    const snap = await readSnapshot(dir); // desk.json missing or mid-rename: fall back to the backup
    return snap ? { snap, rev: `bak-${snap.heartbeat}` } : null;
  }
}

/**
 * The few things you choose (Auto/Manual, limits, kill switch, demo balance) live in their own tiny file, written the
 * moment a change is applied. desk.json is a big snapshot that is only checkpointed to Postgres every ~15 minutes, so
 * after a restart or redeploy an older copy could bring back the old limits or switch Auto off. settings.json wins.
 */
export interface DeskSettings {
  at: number;
  mode: DeskCore["mode"];
  risk: DeskCore["risk"];
  killed: boolean;
  gateBasis: DeskCore["gateBasis"];
  startingCash?: number;
}

export const settingsOf = (core: DeskCore, at: number): DeskSettings => ({ at, mode: core.mode, risk: core.risk, killed: core.killed, gateBasis: core.gateBasis, startingCash: core.startingCash });

export async function writeSettings(dir: string, settings: DeskSettings) {
  await mkdir(dir, { recursive: true });
  await writeAtomic(join(dir, "settings.json"), JSON.stringify(settings));
}

export async function readSettings(dir: string): Promise<DeskSettings | null> {
  try {
    const s = JSON.parse(await readFile(join(dir, "settings.json"), "utf8")) as DeskSettings;
    return s && typeof s === "object" && s.risk && typeof s.risk === "object" && (s.mode === "auto" || s.mode === "manual") ? s : null;
  } catch {
    return null;
  }
}

/** Overlay the saved choices on a (possibly older) desk snapshot. */
export function withSettings<T extends Partial<DeskCore>>(core: T | undefined, settings: DeskSettings | null): T | undefined {
  if (!core || !settings) return core;
  return { ...core, mode: settings.mode, risk: { ...(core.risk ?? {}), ...settings.risk }, killed: settings.killed, gateBasis: settings.gateBasis, ...(settings.startingCash != null ? { startingCash: settings.startingCash } : {}) };
}

export async function appendJournal(dir: string, rows: unknown[]) {
  if (rows.length === 0) return;
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, "journal.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

export async function enqueueCommand(dir: string, cmd: DeskCommand) {
  const qdir = join(dir, "commands");
  await mkdir(qdir, { recursive: true });
  const name = `${Date.now().toString().padStart(15, "0")}-${randomBytes(4).toString("hex")}.json`;
  await writeAtomic(join(qdir, name), JSON.stringify(cmd));
  return name;
}

export async function drainCommands(dir: string): Promise<DeskCommand[]> {
  const qdir = join(dir, "commands");
  let names: string[] = [];
  try {
    names = (await readdir(qdir)).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const out: DeskCommand[] = [];
  for (const name of names.slice(0, 50)) {
    const path = join(qdir, name);
    try {
      const cmd = JSON.parse(await readFile(path, "utf8")) as DeskCommand;
      if (cmd && typeof cmd === "object" && typeof cmd.type === "string") out.push(cmd);
    } catch {
      /* malformed: drop it */
    }
    await unlink(path).catch(() => {});
  }
  return out;
}

export async function writeRestore(dir: string, text: string) {
  await mkdir(dir, { recursive: true });
  await writeAtomic(join(dir, "restore.json"), text);
}

/** Returns the pending restore payload (and removes the file), or null. */
export async function takeRestore(dir: string): Promise<unknown | null> {
  const path = join(dir, "restore.json");
  try {
    const raw = await readFile(path, "utf8");
    await unlink(path).catch(() => {});
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
