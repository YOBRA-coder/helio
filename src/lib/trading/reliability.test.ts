import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeView, LATE_AFTER_MS } from "./closing.ts";
import { readSettings, settingsOf, withSettings, writeSettings } from "./desk-io.ts";
import { DEFAULT_RISK } from "./engine.ts";
import { applyCommand, DRAWDOWN_COOLDOWN_MS, hydrateCore, makeCore, resetTrialCore, riskForBalance, sanitizeRisk, tickCore } from "./ledger.ts";

const T0 = 1_800_000_000_000;

test("a drawdown stop releases itself after the cool-down instead of freezing the desk forever", () => {
  let core = makeCore(T0);
  core = { ...core, cash: core.cash - 250, peakEquity: 10_000 }; // 250 under the peak, limit is 200
  core = tickCore(core, { now: T0, spot: 0, sim: false });
  assert.equal(core.circuitKind, "drawdown", "the breaker trips");
  core = tickCore(core, { now: T0 + 60 * 60_000, spot: 0, sim: false });
  assert.equal(core.circuitKind, "drawdown", "still holding after an hour: a stopped desk cannot earn its way out");
  core = tickCore(core, { now: T0 + DRAWDOWN_COOLDOWN_MS + 1000, spot: 0, sim: false });
  assert.equal(core.circuitKind, null, "released after the cool-down");
  assert.equal(core.peakEquity, 9_750, "the peak is re-based to today's balance");
  assert.ok(core.audit.some((a) => a.action === "Drawdown stop released"));
});

test("the drawdown stop does not release while a position is still open", () => {
  let core = makeCore(T0);
  core = { ...core, cash: core.cash - 250, peakEquity: 10_000 };
  core = tickCore(core, { now: T0, spot: 0, sim: false });
  const open = { id: "p", marketId: "poly-1", side: "yes", quantity: 1, averageCost: 0.5, fees: 0, status: "open", question: "q", kind: "live", lastMark: 0.5, realized: 0, entryYesProb: 0.5, settledAt: null, settleNote: null, yesWon: null, pYesBase: 0.5, pYesCtx: 0.5, entryMid: 0.5, entryAt: T0, endAt: T0 + 9e9, group: "5m", edgeAtEntry: 0, modelVersion: "x", mode: "auto" } as never;
  core = { ...core, positions: [open] };
  core = tickCore(core, { now: T0 + DRAWDOWN_COOLDOWN_MS + 1000, spot: 0, sim: false });
  assert.equal(core.circuitKind, "drawdown");
});

test("a custom demo balance starts a clean trial and keeps mode, kill switch and (by default) limits", () => {
  let core = makeCore(T0);
  core = applyCommand(core, { type: "setMode", mode: "auto" }, T0);
  core = applyCommand(core, { type: "updateRisk", risk: { maxStake: 50 } }, T0);
  const next = applyCommand(core, { type: "setBalance", amount: 20 }, T0 + 1);
  assert.equal(next.cash, 20);
  assert.equal(next.startingCash, 20);
  assert.equal(next.peakEquity, 20);
  assert.equal(next.mode, "auto");
  assert.equal(next.risk.maxStake, 50, "limits are only resized when asked");
  assert.equal(next.scores.length, 0);
  assert.equal(resetTrialCore(next, T0 + 2).startingCash, 20, "a later trial reset keeps the chosen balance");
});

test("scaled limits fit a $20 account, and large balances keep the limits as chosen", () => {
  const small = riskForBalance(20, DEFAULT_RISK);
  assert.ok(small.maxStake <= 2 && small.maxStake >= 1);
  assert.ok(small.maxExposure <= 10);
  assert.ok(small.drawdownLimit < 20, "the drawdown stop is below the balance, so it can actually trip");
  const next = applyCommand(makeCore(T0), { type: "setBalance", amount: 20, scaleLimits: true }, T0);
  assert.equal(next.risk.maxStake, small.maxStake);
  assert.deepEqual(riskForBalance(10_000, DEFAULT_RISK), DEFAULT_RISK);
  assert.equal(sanitizeRisk({ ...DEFAULT_RISK, drawdownLimit: 5 }).drawdownLimit, 5, "small accounts can set a small stop");
});

test("an old save with no startingCash still loads as the $10,000 default", () => {
  const core = hydrateCore({ cash: 9000, risk: DEFAULT_RISK, mode: "auto" }, T0);
  assert.equal(core.startingCash, 10_000);
  assert.equal(core.mode, "auto");
});

test("saved settings beat an older snapshot after a restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "helios-"));
  let core = makeCore(T0);
  const stale = { ...core }; // the checkpoint taken before the user changed anything
  core = applyCommand(core, { type: "setMode", mode: "auto" }, T0);
  core = applyCommand(core, { type: "updateRisk", risk: { maxStake: 77, minStake: 7 } }, T0);
  await writeSettings(dir, settingsOf(core, T0));
  const back = hydrateCore(withSettings(stale, await readSettings(dir)), T0 + 1000);
  assert.equal(back.mode, "auto");
  assert.equal(back.risk.maxStake, 77);
  assert.equal(back.risk.minStake, 7);
  assert.equal(await readSettings(await mkdtemp(join(tmpdir(), "helios-"))), null, "no file yet means no override");
});

test("a finished window shows 'closing' with where it is heading, then 'late', never a stuck 0s", () => {
  const pos = { side: "yes" as const, endAt: T0, kind: "live" as const };
  const m = { openSpot: 100_000 };
  assert.equal(closeView(pos, m, 100_050, T0 - 5_000).stage, "open");
  const c = closeView(pos, m, 100_050, T0 + 20_000);
  assert.equal(c.stage, "closing");
  assert.equal(c.leaning, "win");
  assert.equal(closeView({ ...pos, side: "no" }, m, 100_050, T0 + 20_000).leaning, "loss");
  assert.equal(closeView(pos, null, 100_050, T0 + 20_000).leaning, null, "no open price, no guess");
  const late = closeView(pos, m, 100_050, T0 + LATE_AFTER_MS + 1000);
  assert.equal(late.stage, "late");
  assert.match(late.detail, /has not published/);
});

import { learnSegments, readSegment } from "./segments.ts";
import type { ScoreRow } from "./types.ts";

const row = (i: number, group: string, price: number, pnl: number): ScoreRow => ({ id: `s${i}`, venue: "paper", marketId: `m${i}`, group, kind: "live", side: "yes", entryAt: T0, settledAt: T0 + 1, minutesToExpiry: 2, entryPrice: price, quantity: 10, fees: 0.1, pnl, pYesBase: 0.7, pYesCtx: 0.7, marketMid: 0.7, yesWon: pnl > 0, edgeAtEntry: 0.03, official: true });

test("segments: a confident loser is blocked, a confident winner is sized up, small samples are left alone", () => {
  const loser = Array.from({ length: 40 }, (_, i) => row(i, "1h", 0.7, i % 4 === 0 ? 3 : -4));
  const winner = Array.from({ length: 40 }, (_, i) => row(100 + i, "15m", 0.8, i % 10 === 0 ? -6 : 2));
  const few = Array.from({ length: 5 }, (_, i) => row(200 + i, "4h", 0.7, -5));
  const stats = learnSegments([...loser, ...winner, ...few]);
  const l = readSegment(stats, "1h", 0.7);
  assert.equal(l.scale, 0);
  assert.match(l.block ?? "", /Learned from your own trades/);
  assert.ok(readSegment(stats, "15m", 0.8).scale > 1);
  assert.deepEqual(readSegment(stats, "4h", 0.7), { scale: 1, block: null }, "5 trades prove nothing");
  assert.deepEqual(readSegment(stats, "5m", 0.9), { scale: 1, block: null }, "unseen segment is untouched");
});

import { HEARTBEAT_STALE_MS, PULSE_FRESH_MS, readPulse, workerState, writePulse } from "./desk-io.ts";

test("worker state tells a dead worker from one that is running but not saving", async () => {
  assert.equal(workerState(5_000, null), "up");
  assert.equal(workerState(HEARTBEAT_STALE_MS - 1, null), "up", "one slow step is not an outage");
  assert.equal(workerState(60_000, 3_000), "slow", "process alive, desk stale: wrong folder or a failing step");
  assert.equal(workerState(60_000, PULSE_FRESH_MS + 1), "down");
  assert.equal(workerState(null, null), "down");
  const dir = await mkdtemp(join(tmpdir(), "helios-"));
  assert.equal(await readPulse(dir), null);
  await writePulse(dir, { at: T0, startedAt: T0 - 5, pid: 1, dataDir: dir, desks: 2, lastStepOkAt: T0 });
  assert.equal((await readPulse(dir))?.desks, 2);
});

import type { WeatherBetRow } from "./types.ts";

const wbet = (over: Partial<WeatherBetRow> = {}): WeatherBetRow => ({ id: "w1", platform: "kalshi", marketId: "m1", resultKey: "m1", title: "t", city: "New York", date: "2026-12-12", bucket: "44–46°", side: "no", price: 0.4, fee: 0.01, quantity: 50, cost: 20.5, pModel: 0.2, pMarket: 0.6, pUsed: 0.5, edge: 0.1, at: T0, status: "open", yesWon: null, pnl: 0, settledAt: null, ...over });

test("weather bets live in the one shared account: cash, equity, exposure and the kill switch all apply", async () => {
  const { equityOf, exposureOf } = await import("./ledger.ts");
  let core = makeCore(T0);
  const start = core.cash;
  core = applyCommand(core, { type: "weatherPlace", bet: wbet() }, T0);
  assert.equal(core.cash, start - 20.5, "paid from the same cash as BTC trades");
  assert.equal(equityOf(core.cash, core.positions, core.orders, core.weatherBets), start, "an open bet is carried at cost, equity does not jump");
  assert.equal(exposureOf(core.positions, core.orders, core.weatherBets), 20.5, "counts against the shared exposure limit");
  assert.equal(applyCommand(core, { type: "weatherPlace", bet: wbet({ id: "w2" }) }, T0).weatherBets?.length, 1, "no second bet on the same market");
  assert.equal(applyCommand({ ...makeCore(T0), killed: true }, { type: "weatherPlace", bet: wbet() }, T0).weatherBets?.length, 0, "kill switch blocks it");
  assert.equal(applyCommand(makeCore(T0), { type: "weatherPlace", bet: wbet({ cost: 99_999 }) }, T0).weatherBets?.length, 0, "cannot spend more than the account has");
  const won = applyCommand(core, { type: "weatherSettle", id: "w1", yesWon: false }, T0 + 1);
  assert.equal(won.cash, start - 20.5 + 50, "a No bet pays out when Yes loses");
  assert.equal(won.weatherBets?.[0].pnl, 29.5);
  const lost = applyCommand(core, { type: "weatherSettle", id: "w1", yesWon: true }, T0 + 1);
  assert.equal(lost.cash, start - 20.5);
  assert.equal(lost.weatherBets?.[0].pnl, -20.5);
  assert.equal(applyCommand(lost, { type: "weatherSettle", id: "w1", yesWon: false }, T0 + 2).cash, lost.cash, "settles only once");
  assert.equal(resetTrialCore(core, T0 + 3).weatherBets?.length, 0, "a fresh trial clears them with everything else");
  assert.equal(hydrateCore(JSON.parse(JSON.stringify(core)), T0).weatherBets?.length, 1, "survives a save and reload");
});

test("a weather loss feeds the same drawdown breaker as a BTC loss", () => {
  let core = makeCore(T0);
  core = { ...core, risk: { ...core.risk, drawdownLimit: 10 } };
  core = applyCommand(core, { type: "weatherPlace", bet: wbet({ cost: 40, quantity: 80 }) }, T0);
  core = applyCommand(core, { type: "weatherSettle", id: "w1", yesWon: true }, T0 + 1);
  core = tickCore(core, { now: T0 + 2, spot: 0, sim: false });
  assert.equal(core.circuitKind, "drawdown");
});
