/**
 * What an open position looks like once its window is over but Polymarket has not published the result yet.
 * Real settlement still waits for Polymarket (that is the honest number); this only tells you where it is heading,
 * so the screen shows "Closing: leaning WIN" instead of a countdown stuck at 0s.
 */
import type { Market, Position } from "./types.ts";

export type CloseStage = "open" | "closing" | "late";

export interface CloseView {
  stage: CloseStage;
  /** ms until the window ends (0 once over) */
  leftMs: number;
  /** ms since the window ended (0 while open) */
  waitedMs: number;
  /** projected result from BTC vs the window open; null when unknown */
  leaning: "win" | "loss" | null;
  /** plain words for the screen */
  label: string;
  detail: string;
}

/** Polymarket normally publishes a 5m/15m result within a few minutes. Past this we say it is late rather than silently wait. */
export const LATE_AFTER_MS = 6 * 60_000;

export function closeView(p: Pick<Position, "side" | "endAt" | "kind">, market: Pick<Market, "openSpot"> | null | undefined, spot: number, now: number): CloseView {
  const leftMs = Math.max(0, p.endAt - now);
  if (leftMs > 0) {
    return { stage: "open", leftMs, waitedMs: 0, leaning: null, label: "Open", detail: "Window still running." };
  }
  const waitedMs = now - p.endAt;
  const open = market?.openSpot ?? null;
  let leaning: CloseView["leaning"] = null;
  if (open != null && spot > 0 && p.kind === "live") {
    const up = spot >= open;
    leaning = (p.side === "yes") === up ? "win" : "loss";
  }
  const late = waitedMs > LATE_AFTER_MS;
  const secs = Math.round(waitedMs / 1000);
  const lean = leaning === "win" ? "BTC is on your side of the open, so it should settle as a win" : leaning === "loss" ? "BTC is on the other side of the open, so it should settle as a loss" : "waiting for the final result";
  return {
    stage: late ? "late" : "closing",
    leftMs: 0,
    waitedMs,
    leaning,
    label: late ? "Settling (slow)" : "Closing",
    detail: late
      ? `Window ended ${Math.round(waitedMs / 60_000)} min ago and Polymarket has not published the result yet (${lean}). The desk keeps asking every few seconds and will book it the moment it appears.`
      : `Window ended ${secs}s ago. ${lean[0].toUpperCase()}${lean.slice(1)}. Polymarket usually confirms within a few minutes.`,
  };
}
