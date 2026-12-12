/**
 * GET /healthz: for an uptime monitor (UptimeRobot, Better Stack, a cron curl). 200 when the 24/7 worker has saved a
 * desk recently, 503 when it has gone quiet, so you hear about a dead worker before a missed trading day.
 * It reveals no account data: only counts and ages.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

interface Ev {
  url: URL;
  req: { method: string };
}

const STALE_MS = 45_000;

export default async function healthMiddleware(event: Ev, next: () => unknown | Promise<unknown>): Promise<unknown> {
  if (event.url.pathname !== "/healthz" || (event.req.method ?? "GET").toUpperCase() !== "GET") return next();
  const root = process.env.HELIOS_DATA_DIR?.trim() || join(process.cwd(), "data");
  const now = Date.now();
  let desks = 0;
  let newest = 0;
  try {
    const dirs = await readdir(join(root, "users"));
    for (const d of dirs) {
      try {
        const st = await stat(join(root, "users", d, "desk.json"));
        desks += 1;
        newest = Math.max(newest, st.mtimeMs);
      } catch {
        /* a user who has no desk yet */
      }
    }
  } catch {
    /* no users folder yet */
  }
  const ageSec = newest ? Math.round((now - newest) / 1000) : null;
  let pulseAgeSec: number | null = null;
  let workerDataDir: string | null = null;
  try {
    const p = JSON.parse(await readFile(join(root, "worker-pulse.json"), "utf8")) as { at: number; dataDir?: string };
    pulseAgeSec = Math.round((now - p.at) / 1000);
    workerDataDir = p.dataDir ?? null;
  } catch {
    /* worker has never reported */
  }
  const ok = desks === 0 || (ageSec != null && ageSec * 1000 < STALE_MS);
  return new Response(JSON.stringify({ ok, desks, newestSaveAgeSec: ageSec, workerPulseAgeSec: pulseAgeSec, workerDataDir, webDataDir: root, staleAfterSec: STALE_MS / 1000 }), {
    status: ok ? 200 : 503,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}
