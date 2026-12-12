import assert from "node:assert/strict";
import test from "node:test";
import { realizedVol, momentumProbability } from "./engine.ts";
import { applyCommand, applyTape, makeCore, tickCore } from "./ledger.ts";
import { planLiveOrder, reconcileLive, submitLive, roundUpToTick, type ClobSdk } from "./live.ts";
import { DeskRunner } from "./runner.ts";
import { calibrationNote, evaluateGate, summarize } from "./trial.ts";
import { parseCrowd, parseWmMarkets, pickIndex } from "./context.ts";
import { parseResolution, type TapePayload } from "./tape-fetch.ts";
import type { Market, ScoreRow } from "./types.ts";

const T0 = 1_800_000_000_000;

function tape(now: number, ask = 0.45, endIn = 600_000): TapePayload {
  return {
    spot: 100_000,
    spotSource: "test",
    fetchedAt: now,
    error: null,
    markets: [
      {
        id: "m1", question: "Bitcoin Up or Down - test window", slug: "s", eventSlug: "e", eventTitle: "t",
        outcomes: ["Up", "Down"], yesPrice: 0.5, bestBid: ask - 0.02, bestAsk: ask, liquidity: 20_000, volume: 1000,
        endAt: now + endIn, startAt: now - 60_000, description: "x".repeat(80), group: "15m", restricted: false,
        yesTokenId: "111111111111", noTokenId: "222222222222", conditionId: "0xc", booked: true,
      },
    ],
  };
}

test("sim windows settle and score; real positions settle only on venue resolution", () => {
  let s = applyTape(makeCore(T0), tape(T0), { "poly-m1": 100_000 }, T0);
  s = { ...s, mode: "auto" };
  for (let i = 1; i <= 60; i += 1) s = tickCore(s, { now: T0 + i * 1000, spot: 100_000, spotFresh: true, spotDtMs: 1000 });
  const livePos = s.positions.filter((p) => p.kind === "live");
  // price 0.45 vs fair 0.5 minus costs: may or may not trade; if it did, it must remain open w/o resolution
  for (const p of livePos) assert.equal(p.status, "open");
  const later = tickCore(s, { now: T0 + 700_000, spot: 100_000, resolutions: { m1: true } });
  for (const p of later.positions.filter((x) => x.kind === "live")) assert.equal(p.status, "settled");
  assert.ok(later.scores.every((r) => Number.isFinite(r.pnl)));
});

test("kill switch cancels resting orders and disarms live", () => {
  let s = makeCore(T0);
  s = { ...s, live: { ...s.live, status: "armed", auto: true, armedAt: T0 } };
  s = applyCommand(s, { type: "setKilled", on: true }, T0 + 1);
  assert.equal(s.live.status, "off");
  assert.equal(s.live.auto, false);
});

test("resetTrial clears scores but keeps limits", () => {
  let s = makeCore(T0);
  s = applyCommand(s, { type: "updateRisk", risk: { maxStake: 50 } }, T0);
  s = { ...s, scores: [{ id: "a" } as ScoreRow] };
  s = applyCommand(s, { type: "resetTrial" }, T0 + 5);
  assert.equal(s.scores.length, 0);
  assert.equal(s.risk.maxStake, 50);
});

function row(i: number, pnl: number, yes: boolean, kind: ScoreRow["kind"] = "live"): ScoreRow {
  return {
    id: `r${i}`, venue: "paper", marketId: "m", group: "5m", kind, side: "yes", entryAt: T0, settledAt: T0 + i,
    minutesToExpiry: 5, entryPrice: 0.5, quantity: 10, fees: 0.1, pnl, pYesBase: 0.6, pYesCtx: 0.6, marketMid: 0.5,
    yesWon: yes, edgeAtEntry: 0.03, official: true,
  };
}

test("trial summary ignores sim rows and gate stays closed early", () => {
  const scores = [row(1, 5, true), row(2, -5, false), row(3, 100, true, "sim-window")];
  const sum = summarize({ scores, trialStartedAt: T0 }, T0 + 86_400_000, 10_000);
  assert.equal(sum.trades, 2);
  assert.equal(sum.sim.trades, 1);
  const gate = evaluateGate(sum, 600);
  assert.equal(gate.eligible, false);
  assert.ok(gate.checks.find((c) => c.id === "days" && !c.pass));
});

test("gate can open when every criterion holds", () => {
  const scores: ScoreRow[] = [];
  for (let i = 0; i < 120; i += 1) {
    const win = i % 3 !== 0; // 80 wins / 40 losses at the sample
    scores.push({ ...row(i, win ? 4 : -3, win), pYesBase: win ? 0.8 : 0.3, marketMid: 0.5 });
  }
  const sum = summarize({ scores, trialStartedAt: T0 }, T0 + 8 * 86_400_000, 10_000);
  const gate = evaluateGate(sum, 600);
  assert.equal(gate.eligible, true, JSON.stringify(gate.checks.filter((c) => !c.pass)));
});

test("realizedVol needs data and stays bounded", () => {
  assert.equal(realizedVol([1, 2, 3], 5000), null);
  const xs = Array.from({ length: 100 }, (_, i) => 100_000 * (1 + 0.0001 * Math.sin(i)));
  const v = realizedVol(xs, 5000);
  assert.ok(v != null && v >= 0.25 && v <= 1.6);
});

const market: Market = {
  ...(applyTape(makeCore(T0), tape(T0), { "poly-m1": 100_000 }, T0).liveMarkets[0] as Market),
};

function sig(over = {}) {
  return {
    id: "sig1", marketId: "poly-m1", createdAt: T0, expiresAt: T0, modelVersion: "t", probability: 0.6, uncertainty: 0.05,
    side: "yes" as const, executablePrice: 0.47, stake: 80, shares: 100, debit: 47, expectedValue: 0.05, edge: 0.05,
    rationale: [], risks: [], pYesBase: 0.6, pYesCtx: 0.6, marketMid: 0.44, status: "executed" as const,
    rejectedReason: null, question: "q", kind: "live" as const, mode: "auto" as const, ...over,
  };
}

test("live plan: refuses when off, stale, unaffordable; clamps size to caps", () => {
  const core = { killed: false, circuitKind: null };
  const base = makeCore(T0).live;
  const fresh = { ...market, updatedAt: T0, source: "Polymarket CLOB" };
  assert.ok("refused" in planLiveOrder(core, base, sig(), fresh, { now: T0, eligible: true }));
  const armed = { ...base, status: "armed" as const };
  assert.ok("refused" in planLiveOrder(core, armed, sig(), fresh, { now: T0, eligible: false }));
  assert.ok("refused" in planLiveOrder(core, armed, sig(), fresh, { now: T0 + 60_000, eligible: true }));
  const ok = planLiveOrder(core, armed, sig(), fresh, { now: T0, eligible: true });
  assert.ok("plan" in ok);
  if ("plan" in ok) {
    assert.ok(ok.plan.cost <= armed.maxStake + 1e-9);
    assert.equal(ok.plan.tokenId, "111111111111");
  }
  const no = planLiveOrder(core, armed, sig({ side: "no" }), fresh, { now: T0, eligible: true });
  if ("plan" in no) assert.equal(no.plan.tokenId, "222222222222");
  assert.ok("refused" in planLiveOrder({ killed: true, circuitKind: null }, armed, sig(), fresh, { now: T0, eligible: true }));
});

test("roundUpToTick keeps limit marketable", () => {
  assert.equal(roundUpToTick(0.471, 0.01), 0.48);
  assert.equal(roundUpToTick(0.47, 0.01), 0.47);
});

function mockSdk(log: string[], matched = "10"): ClobSdk {
  return {
    BUY: "BUY", GTC: "GTC", COLLATERAL: "C",
    client: {
      getTickSize: async () => "0.01",
      getNegRisk: async () => false,
      createOrder: async () => { log.push("create"); return {}; },
      createAndPostOrder: async () => { log.push("post"); return { success: true, orderID: "ex1", status: "live" }; },
      getOrder: async () => ({ status: "MATCHED", size_matched: matched, original_size: "10", price: "0.47" }),
      cancelOrder: async () => { log.push("cancel"); return {}; },
      getBalanceAllowance: async () => ({ balance: "12500000" }),
    },
  };
}

test("dry run signs but never posts; armed posts; reconcile settles on resolution", async () => {
  const log: string[] = [];
  const sdk = mockSdk(log);
  const plan = { tokenId: "111111111111", price: 0.47, size: 10, cost: 4.7 };
  const dry = await submitLive(sdk, { ...makeCore(T0).live, status: "dry" }, sig(), market, plan, T0);
  assert.equal(dry.status, "dry");
  assert.deepEqual(log, ["create"]);
  const real = await submitLive(sdk, { ...makeCore(T0).live, status: "armed" }, sig(), market, plan, T0, async () => ({ blocked: false, where: "" }));
  assert.equal(real.status, "open");
  assert.ok(log.includes("post"));
  const book = { ...makeCore(T0).live, status: "armed" as const, orders: [real] };
  const rec = await reconcileLive(sdk, book, { m1: true }, T0 + 1000);
  assert.equal(rec.lastReconcileOk, true);
  assert.equal(rec.orders[0].settled, true);
  assert.ok(Math.abs((rec.orders[0].pnl ?? 0) - 10 * (1 - 0.47)) < 1e-9);
  assert.equal(rec.exchangeCash, 12.5);
});

test("parsers: resolution, crowd, world monitor", () => {
  assert.equal(parseResolution({ closed: true, outcomePrices: '["1","0"]' }), true);
  assert.equal(parseResolution({ closed: true, outcomePrices: ["0", "1"] }), false);
  assert.equal(parseResolution({ closed: false, outcomePrices: ["1", "0"] }), null);
  assert.equal(parseResolution({ closed: true, outcomePrices: ["0.5", "0.5"] }), null);
  const crowd = parseCrowd([{ question: "Will Bitcoin hit 150k?", outcomePrices: '["0.12","0.88"]', volume24hr: 5 }, { question: "Super Bowl", outcomePrices: '["0.5","0.5"]' }]);
  assert.equal(crowd.length, 1);
  const wm = parseWmMarkets({ markets: [{ id: "a", title: "T", yes_price: 0.3, volume: 9, url: "u" }] });
  assert.equal(wm[0].yes, 0.3);
  assert.equal(pickIndex({ data: { value: 22 } }), 22);
  assert.equal(pickIndex({ value: 500 }), null);
});

test("runner: commands apply, live never resumes after restart, arming is refused without gate", async () => {
  let now = T0;
  const persisted: unknown[] = [];
  const queue: Array<import("./types.ts").DeskCommand> = [];
  const deps = {
    now: () => now,
    loadTape: async () => tape(now),
    fetchQuotes: async () => [],
    fetchResolutions: async () => ({}),
    fetchSpotAt: async () => 100_000,
    loadContext: async () => { throw new Error("offline"); },
    getSdk: async () => mockSdk([]),
    liveEnv: () => ({ enabled: true, hasKey: true, hasFunder: true, hasOwnerToken: true }),
    persist: async (c: unknown) => { persisted.push(c); },
    journal: async () => {},
    drainCommands: async () => queue.splice(0),
  };
  const armedCore = { ...makeCore(T0), live: { ...makeCore(T0).live, status: "armed" as const, auto: true } };
  const r = new DeskRunner(deps, armedCore);
  assert.equal(r.core.live.status, "off");
  queue.push({ type: "liveSetStatus", status: "armed", confirm: "I understand this trades real money" });
  now += 1000;
  await r.step();
  assert.equal(r.core.live.status, "off", "gate must block arming on an empty trial");
  queue.push({ type: "liveSetStatus", status: "dry" });
  now += 1000;
  await r.step();
  assert.equal(r.core.live.status, "dry");
  queue.push({ type: "liveUpdate", maxStake: 9999 });
  now += 1000;
  await r.step();
  assert.equal(r.core.live.maxStake, 25);
  assert.ok(persisted.length > 0);
});

import { mkdtemp, readFile as rf } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as pjoin } from "node:path";
import { AccountStore } from "../accounts/store.ts";
import { open as openBlob, seal as sealBlob } from "../accounts/crypto.ts";

test("accounts: sign up/in, session, sealed secrets, isolation", async () => {
  const root = await mkdtemp(pjoin(tmpdir(), "helios-"));
  const env = { HELIOS_MASTER_KEY: "unit-test-master-key-123456" };
  const st = new AccountStore(root, env);
  assert.ok((await st.signUp("bad", "longenoughpw")).error);
  assert.ok((await st.signUp("a@b.co", "short")).error);
  const a = await st.signUp("A@b.co", "correct horse battery");
  assert.ok(a.user?.admin);
  assert.ok((await st.signUp("a@b.co", "another long pw!!")).error, "duplicate email");
  const b = await st.signUp("c@d.co", "correct horse battery");
  assert.equal(b.user?.admin, false);
  assert.ok((await st.signIn("a@b.co", "wrong password!!")).error);
  const ok = await st.signIn("a@b.co", "correct horse battery");
  assert.ok(ok.token);
  assert.equal((await st.userForToken(ok.token))?.id, a.user?.id);
  assert.equal(await st.userForToken("nope"), null);
  await st.saveSecrets(a.user!.id, { polyPrivateKey: "0xabc", polyFunder: "0xdef" });
  const raw = await rf(pjoin(st.userDir(a.user!.id), "secrets.enc"), "utf8");
  assert.ok(!raw.includes("0xabc"), "secret must not be on disk in clear");
  assert.equal((await st.loadSecrets(a.user!.id)).polyPrivateKey, "0xabc");
  assert.deepEqual(await st.loadSecrets(b.user!.id), {});
  assert.throws(() => openBlob(sealBlob("x", "user-a", env), "user-b", env), "AAD must bind to the owner");
  await st.signOut(ok.token);
  assert.equal(await st.userForToken(ok.token), null);
  await st.saveSecrets(a.user!.id, { clear: ["polyPrivateKey"] });
  assert.equal((await st.loadSecrets(a.user!.id)).polyPrivateKey, undefined);
});

test("accounts: lockout after repeated failures", async () => {
  const root = await mkdtemp(pjoin(tmpdir(), "helios-"));
  const st = new AccountStore(root, { HELIOS_MASTER_KEY: "unit-test-master-key-123456" });
  await st.signUp("x@y.co", "correct horse battery");
  for (let i = 0; i < 5; i += 1) await st.signIn("x@y.co", "wrong wrong wrong", "1.1.1.1");
  const r = await st.signIn("x@y.co", "correct horse battery", "1.1.1.1");
  assert.match(r.error ?? "", /Too many/);
});

import { fetchDataset, parseCandles, parsePriceHistory, parseResolvedEvent, type Dataset, type HistMarket } from "./history.ts";
import { runRealBacktest } from "./backtest.ts";
import { mulberry32, yesProbability } from "./engine.ts";

function synthDataset(n: number, efficient: boolean | "sluggish"): Dataset {
  const rand = mulberry32(7);
  const T = 1_800_000_000_000;
  const candles: Dataset["candles"] = [];
  const markets: HistMarket[] = [];
  let px = 100_000;
  const total = n * 5 + 120;
  const cl: number[] = [];
  for (let i = 0; i < total; i += 1) {
    const o = px;
    px *= 1 + (rand() - 0.5) * 0.002;
    candles.push([T + i * 60_000, o, Math.max(o, px), Math.min(o, px), px]);
    cl.push(px);
  }
  for (let k = 0; k < n; k += 1) {
    const s = T + (k * 5 + 60) * 60_000;
    const e = s + 5 * 60_000;
    const openIdx = k * 5 + 60;
    const closeIdx = openIdx + 4;
    const yesWon = candles[closeIdx][4] > candles[openIdx][1];
    const prices: Array<[number, number]> = [];
    for (let m = 0; m <= 6; m += 1) {
      const ts = (s - 60_000 + m * 60_000) / 1000;
      let mid = 0.5;
      if (efficient === "sluggish" && m >= 1) {
        // a crowd that only prices in about half of what BTC has already done
        const spotNow = candles[Math.min(openIdx + m - 2, closeIdx)][4];
        const mk = { kind: "live", question: "Up or Down", openSpot: candles[openIdx][1], endAt: e, startAt: s, strikeLow: null, strikeHigh: null } as unknown as Market;
        const pm = yesProbability(mk, spotNow, s + (m - 1) * 60_000).p;
        mid = Math.min(0.97, Math.max(0.03, 0.5 + 0.5 * (pm - 0.5) + (rand() - 0.5) * 0.02));
      } else if (efficient === true && m >= 1) {
        // an efficient market prices the same information the model sees, plus a little noise
        const spotNow = candles[Math.min(openIdx + m - 2, closeIdx)][4];
        const mk = { kind: "live", question: "Up or Down", openSpot: candles[openIdx][1], endAt: e, startAt: s, strikeLow: null, strikeHigh: null } as unknown as Market;
        mid = Math.min(0.97, Math.max(0.03, yesProbability(mk, spotNow, s + (m - 1) * 60_000).p + (rand() - 0.5) * 0.02));
      }
      prices.push([ts, mid]);
    }
    markets.push({ id: `h${k}`, question: "Bitcoin", group: "5m", startAt: s, endAt: e, yesTokenId: "1".repeat(12), yesWon, liquidity: 10_000, prices });
  }
  return { fetchedAt: T, from: T, to: T + total * 60_000, candles, markets, notes: [] };
}

test("real backtest runs chronologically, produces three slices and a verdict", () => {
  const r = runRealBacktest(synthDataset(400, true));
  assert.equal(r.periods.map((p) => p.name).join(), "train,validation,test");
  assert.equal(r.marketsUsed, 400);
  assert.ok(r.brier && r.brier.n === 400);
  assert.ok(r.sweep.length === 18);
  assert.ok(typeof r.verdict === "string" && r.verdict.length > 10);
  // efficient market that already prices the spot move: no edge after costs, so no gold mine
  assert.ok(r.periods[2].netPnl < 150, `suspiciously profitable vs an efficient market: ${r.periods[2].netPnl}`);
});

test("against a sluggish market that only half-prices BTC's move, the replay does find the (real) edge", () => {
  const r = runRealBacktest(synthDataset(400, "sluggish"));
  assert.ok(r.periods[2].trades > 20 && r.periods[2].netPnl > 0, `expected positive, got ${r.periods[2].netPnl}`);
  assert.ok(r.brier && r.brier.model < r.brier.market);
});

test("backtest cannot see the future: prices that leak the outcome only after decision time do not help", () => {
  const ds = synthDataset(300, true);
  // leak: add a final price at settlement (after any decision) revealing the outcome
  for (const m of ds.markets) m.prices.push([m.endAt / 1000, m.yesWon ? 1 : 0]);
  const r = runRealBacktest(ds);
  assert.ok(r.periods[2].netPnl < 150);
});

test("history parsers", () => {
  assert.equal(parsePriceHistory({ history: [{ t: 2, p: 0.6 }, { t: 1, p: 0.5 }, { t: 3, p: 7 }] }).length, 2);
  assert.deepEqual(parseCandles([[60, 1, 3, 2, 2.5, 10]])[0], [60_000, 2, 3, 1, 2.5]);
  const ev = { markets: [{ id: 5, question: "q", closed: true, outcomePrices: '["1","0"]', clobTokenIds: '["1234567890123","9999999999999"]', endDate: "2026-10-01T00:05:00Z", eventStartTime: "2026-10-01T00:00:00Z" }] };
  const m = parseResolvedEvent(ev, "5m", 300_000);
  assert.equal(m.length, 1);
  assert.equal(m[0].yesWon, true);
  assert.equal(m[0].endAt - m[0].startAt, 300_000);
});

test("fetchDataset assembles markets, prices and candles from fake endpoints", async () => {
  const now = Date.parse("2026-10-02T00:00:00Z");
  const get = async (url: string) => {
    if (url.includes("gamma-api") && url.includes("btc-up-or-down-5m")) {
      return url.includes("offset=0")
        ? [{ markets: [{ id: 1, question: "q", closed: true, outcomePrices: ["0", "1"], clobTokenIds: ["1234567890123", "2234567890123"], endDate: "2026-10-01T12:05:00Z" }] }]
        : [];
    }
    if (url.includes("gamma-api")) return [];
    if (url.includes("prices-history")) return { history: [{ t: 1, p: 0.4 }, { t: 2, p: 0.5 }, { t: 3, p: 0.6 }] };
    if (url.includes("candles")) return [[1_790_000_000, 1, 2, 1.5, 1.8, 3]];
    throw new Error("unexpected " + url);
  };
  const ds = await fetchDataset({ days: 2, maxPerSeries: 10, now, getJson: get, sleep: async () => {} });
  assert.equal(ds.markets.length, 1);
  assert.equal(ds.markets[0].yesWon, false);
  assert.ok(ds.candles.length >= 1);
});

test("Up/Down window with no open price is a coin flip, never a confident number", () => {
  const s = applyTape(makeCore(T0), tape(T0), {}, T0 + 400_000);
  const m = { ...s.liveMarkets[0], openSpot: null };
  assert.equal(yesProbability(m, 100_000, T0).p, 0.5);
});

test("real windows can trade with an empty rules text; windows that have not started are skipped", () => {
  const t = tape(T0);
  t.markets[0].description = "";
  t.markets[0].restricted = false;
  let s = applyTape(makeCore(T0), t, { "poly-m1": 100_000 }, T0);
  assert.equal(s.liveMarkets[0].metadataOk, true);
  const future = tape(T0);
  future.markets[0].startAt = T0 + 3_600_000;
  future.markets[0].endAt = T0 + 3_900_000;
  s = applyTape(makeCore(T0), future, {}, T0);
  s = { ...s, mode: "auto" };
  for (let i = 1; i <= 40; i += 1) s = tickCore(s, { now: T0 + i * 1000, spot: 100_000, spotFresh: true, spotDtMs: 1000, sim: false });
  assert.equal(s.signals.length, 0);
});

test("sim:false produces no practice windows", () => {
  let s = makeCore(T0);
  s = tickCore(s, { now: T0 + 1000, spot: 100_000, spotFresh: true, spotDtMs: 1000, sim: false });
  assert.equal(s.simMarkets.length, 0);
});

test("momentum shadow variant nudges at most a few points and stays in bounds", () => {
  const spots = Array.from({ length: 30 }, (_, i) => 100_000 + i * 10);
  const p = momentumProbability(0.5, spots, 100_300, null, 6000);
  assert.ok(p > 0.5 && p <= 0.54);
  assert.equal(momentumProbability(0.5, [], 100_000, null, 6000), 0.5);
});

test("calibration note needs enough data and flags overconfidence", () => {
  const rows: ScoreRow[] = [];
  for (let i = 0; i < 40; i += 1) {
    rows.push({
      id: `c${i}`, marketId: "m", question: "q", kind: "live", group: "5m", side: "yes", entryAt: T0, settledAt: T0 + i,
      minutesToExpiry: 5, entryPrice: 0.5, quantity: 10, fees: 0, pnl: i % 2 ? 5 : -5,
      pYesBase: 0.9, pYesCtx: 0.9, marketMid: 0.5, yesWon: i % 2 === 0, edgeAtEntry: 0.2, official: true, venue: "paper",
    } as unknown as ScoreRow);
  }
  const sum = summarize({ scores: rows, trialStartedAt: T0 }, T0 + 86_400_000, 10_000);
  assert.match(calibrationNote(sum), /overstated/);
  const few = summarize({ scores: rows.slice(0, 5), trialStartedAt: T0 }, T0 + 1000, 10_000);
  assert.match(calibrationNote(few), /Not enough/);
});

test("expired unfilled orders do not use up the hourly order cap", () => {
  let s = applyTape(makeCore(T0), tape(T0, 0.2), { "poly-m1": 100_000 }, T0);
  s = { ...s, mode: "auto", risk: { ...s.risk, maxOrdersPerHour: 1 } };
  s = { ...s, orders: [{ id: "o", marketId: "x", status: "cancelled", submittedAt: T0 } as never, ...s.orders] };
  for (let i = 1; i <= 24; i += 1) s = tickCore(s, { now: T0 + i * 1000, spot: 100_000, spotFresh: true, spotDtMs: 1000, sim: false });
  assert.ok(!s.signals.some((x) => /hour is at the cap/.test(x.rejectedReason ?? "")));
});

test("live orders fail closed when the location is blocked or unknown", async () => {
  const sdk = { BUY: "BUY", GTC: "GTC", client: { getTickSize: async () => "0.01", getNegRisk: async () => false, createOrder: async () => ({}), createAndPostOrder: async () => ({ success: true, orderID: "x" }) } } as unknown as ClobSdk;
  const market = { id: "poly-1", question: "q" } as unknown as Market;
  const plan = { tokenId: "1", price: 0.5, size: 5, cost: 2.5 } as never;
  const sig = { id: "s", side: "yes" } as never;
  const live = { ...makeCore(T0).live, status: "armed" as const };
  const blocked = await submitLive(sdk, live, sig, market, plan, T0, async () => ({ blocked: true, where: "XX" }));
  assert.equal(blocked.status, "rejected");
  const unknown = await submitLive(sdk, live, sig, market, plan, T0, async () => ({ blocked: null, where: "" }));
  assert.equal(unknown.status, "rejected");
});

test("max stake can be set as low as $5 and trades size to it (floor is now $1 for small demo accounts)", () => {
  let s = applyTape(makeCore(T0), tape(T0, 0.3), { "poly-m1": 100_000 }, T0);
  s = applyCommand(s, { type: "updateRisk", risk: { ...s.risk, maxStake: 5, minStake: 5, minEdge: 0 } } as never, T0);
  assert.equal(s.risk.maxStake, 5);
  s = { ...s, mode: "auto" };
  for (let i = 1; i <= 40; i += 1) s = tickCore(s, { now: T0 + i * 1000, spot: 100_000, spotFresh: true, spotDtMs: 1000, sim: false });
  const placed = s.signals.filter((x) => x.status === "executed");
  for (const x of placed) assert.ok(x.stake <= 5.0001);
  const tooSmall = applyCommand(s, { type: "updateRisk", risk: { ...s.risk, maxStake: 0.2 } } as never, T0);
  assert.equal(tooSmall.risk.maxStake, 1, "clamped to the new $1 floor");
});

test("min stake never exceeds max stake, and older saves without it get the default", async () => {
  const { sanitizeRisk, hydrateCore } = await import("./ledger.ts");
  const { DEFAULT_RISK } = await import("./engine.ts");
  assert.equal(sanitizeRisk({ ...DEFAULT_RISK, maxStake: 10, minStake: 50 }).minStake, 10);
  assert.equal(sanitizeRisk({ ...DEFAULT_RISK, minStake: 0.2 }).minStake, 1, "floor is $1 so a $20 demo account can trade");
  const old = { ...DEFAULT_RISK } as Record<string, unknown>;
  delete old.minStake;
  assert.equal(hydrateCore({ ...makeCore(T0), risk: old }, T0).risk.minStake, DEFAULT_RISK.minStake);
});

test("sizeStake: conviction scales the bet but never below the min, above the max, the cash, or the exposure room", async () => {
  const { sizeStake } = await import("./engine.ts");
  const r = { maxStake: 30, minStake: 5, maxExposure: 150 };
  assert.equal(sizeStake(r, 1, 1, 1, 1000, 0), 30);
  assert.equal(sizeStake(r, 1, 0.25, 0.3, 1000, 0), 5, "thin edge + low trust floors at the min");
  assert.equal(sizeStake(r, 1, 1, 1, 1000, 140), 10, "only $10 of room left under the cap");
  assert.equal(sizeStake(r, 1, 1, 1, 3, 0), 3, "cash is the last limit");
  assert.equal(sizeStake(r, 0, 1, 1, 1000, 0), 0, "context scale 0 means no bet");
});

test("limitUsage reports the rolling hourly cap, exposure, and when a slot frees", async () => {
  const { limitUsage } = await import("./ledger.ts");
  const base = makeCore(T0);
  const mk = (i: number, at: number) => ({ id: `o${i}`, idempotencyKey: `k${i}`, marketId: "m", signalId: "s", mode: "auto", venue: "paper", side: "yes", limitPrice: 0.6, quantity: 10, debit: 6, status: "filled", submittedAt: at, updatedAt: at, question: "q", kind: "live" }) as never;
  const orders = Array.from({ length: base.risk.maxOrdersPerHour }, (_, i) => mk(i, T0 - 30 * 60_000 + i));
  const u = limitUsage({ ...base, orders }, T0);
  const row = u.rows.find((r) => r.key === "orders")!;
  assert.equal(row.hit, true);
  assert.match(row.note, /about 30 min/);
  assert.equal(limitUsage({ ...base, orders }, T0 + 31 * 60_000).rows.find((r) => r.key === "orders")!.hit, false);
  assert.equal(limitUsage({ ...base, killed: true }, T0).stops.length, 1);
});

test("a window noticed mid-way never takes the current price as its open", () => {
  const t = tape(T0);
  t.markets[0].startAt = T0 - 20_000; // started 20s ago
  const s = applyTape(makeCore(T0), t, {}, T0);
  assert.equal(s.liveMarkets[0].openSpot, null);
  assert.equal(s.liveMarkets[0].metadataOk, false);
});

test("model far from the market (25+ points) is blocked as a data problem", () => {
  // late in the window with BTC well clear of the open, but a market that prices the move at 20%: a data problem
  let s = applyTape(makeCore(T0), tape(T0, 0.2, 100_000), { "poly-m1": 100_000 }, T0);
  s = { ...s, mode: "auto", risk: { ...s.risk, minEdge: 0 } };
  for (let i = 1; i <= 40; i += 1) s = tickCore(s, { now: T0 + i * 1000, spot: 100_300, spotFresh: true, spotDtMs: 1000, sim: false });
  assert.ok(!s.signals.some((x) => x.kind === "live" && x.status === "executed"));
  assert.ok(s.signals.some((x) => /disagree by over 25 points/.test(x.rejectedReason ?? "")));
});

import { fitBlend } from "./blend.ts";
import { feePerShare } from "./engine.ts";

test("fee follows Polymarket's curve: about 1.75c per share at 50c, tiny near the edges", () => {
  const r = { feeRate: 0, feeCoef: 0.07 };
  assert.ok(Math.abs(feePerShare(0.5, r) - 0.0175) < 1e-9);
  assert.ok(feePerShare(0.95, r) < 0.004);
  assert.ok(feePerShare(0.2, r) > feePerShare(0.9, r));
});

test("blend weight is learned from settled trades: 0 when the model adds nothing, high when it does", () => {
  const mk = (i: number, p: number, mid: number, yes: boolean): ScoreRow => ({
    id: `b${i}`, marketId: "m", question: "q", kind: "live", group: "5m", side: "yes", entryAt: T0, settledAt: T0 + i, minutesToExpiry: 5,
    entryPrice: 0.5, quantity: 1, fees: 0, pnl: 0, pYesBase: p, pYesCtx: p, marketMid: mid, yesWon: yes, edgeAtEntry: 0.1, official: true,
  } as unknown as ScoreRow);
  let seed = 7;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  // model is pure noise around a market that is right
  const noise: ScoreRow[] = [];
  for (let i = 0; i < 300; i += 1) {
    const truth = rnd() < 0.5;
    noise.push(mk(i, rnd() < 0.5 ? 0.85 : 0.15, truth ? 0.8 : 0.2, rnd() < (truth ? 0.8 : 0.2)));
  }
  assert.ok(fitBlend(noise, T0).w < 0.3, `noise model should be trusted little, got ${fitBlend(noise, T0).w}`);
  // model is informative where the market is flat
  const good: ScoreRow[] = [];
  for (let i = 0; i < 300; i += 1) {
    const yes = rnd() < 0.5;
    good.push(mk(i, yes ? 0.8 : 0.2, 0.5, rnd() < (yes ? 0.8 : 0.2)));
  }
  assert.ok(fitBlend(good, T0).w > 0.7);
  assert.equal(fitBlend(good.slice(0, 10), T0).w, 0.5);
});

test("real markets: longshot band, believable-edge cap and loss-streak cool-off", async () => {
  const { evaluateOpportunity, DEFAULT_RISK } = await import("./engine.ts");
  const m = { ...applyTape(makeCore(T0), tape(T0, 0.15), { "poly-m1": 100_000 }, T0).liveMarkets[0] };
  const o = evaluateOpportunity({ ...m, updatedAt: T0 + 200_000, endAt: T0 + 900_000, startAt: T0 - 400_000 }, 100_000, T0 + 200_000, DEFAULT_RISK, 10_000, 0, 0, false, null, { blendW: 0.5, coolOff: "Cooling off for an hour after 4 losing trades in a row" });
  assert.ok(o.hardFail);
  assert.ok(/Cooling off|band|disagree/.test(o.hardFail ?? ""));
});

test("gate yardstick: choosing model + context re-scores history without wiping it", () => {
  // base model is worse than the market, the context-adjusted one is better, on the same trades
  const rows = Array.from({ length: 40 }, (_, i) => ({ ...row(i, 1, i % 2 === 0), pYesBase: 0.7, pYesCtx: 0.52, marketMid: 0.5 }));
  const base = summarize({ scores: rows, trialStartedAt: T0 }, T0 + 86_400_000, 10_000);
  assert.ok((base.brierEdge ?? 0) < 0);
  const ctx = summarize({ scores: rows, gateBasis: "ctx", trialStartedAt: T0 }, T0 + 86_400_000, 10_000);
  assert.equal(ctx.brierBasis, "ctx");
  assert.ok((ctx.brierEdge ?? 0) < 0.01 && ctx.brierChosen != null);
  assert.equal(ctx.trades, base.trades);
  const ctxMkt = summarize({ scores: rows.map((r) => ({ ...r, pYesCtx: 0.4 })), gateBasis: "ctx", trialStartedAt: T0 }, T0 + 1, 10_000);
  const brier = evaluateGate(ctxMkt, 600).checks.find((c) => c.id === "brier")!;
  assert.match(brier.label, /Model \+ context/);

  let s = makeCore(T0);
  s = applyCommand(s, { type: "setGateBasis", basis: "ctx" }, T0 + 1);
  assert.equal(s.gateBasis, "ctx");
  assert.match(s.audit[0].action, /yardstick/);
  s = { ...s, scores: [{ id: "a" } as ScoreRow] };
  s = applyCommand(s, { type: "resetTrial" }, T0 + 5);
  assert.equal(s.gateBasis, "ctx"); // reset keeps the chosen yardstick
  s = applyCommand(s, { type: "setGateBasis", basis: "bogus" as never }, T0 + 6);
  assert.equal(s.gateBasis, "model");
});

test("momentum yardstick needs 10+ scored windows", () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ ...row(i, 1, true), pYesAlt: 0.7 }));
  const sum = summarize({ scores: rows, gateBasis: "alt", trialStartedAt: T0 }, T0 + 1, 10_000);
  assert.equal(sum.brierEdge, null);
  assert.equal(evaluateGate(sum, 600).checks.find((c) => c.id === "brier")!.pass, false);
});

test("runner notifies when an order is placed, once, and not for history after a restart", async () => {
  const sent: string[] = [];
  let now = T0;
  const base = {
    now: () => now,
    loadTape: async () => tape(now),
    fetchQuotes: async () => [],
    fetchResolutions: async () => ({}),
    fetchSpotAt: async () => 100_000,
    liveSpot: () => ({ price: 100_000, at: now }),
    loadContext: async () => ({ fetchedAt: now, fearGreed: null, tilt: 0, stakeScale: 1, blockReason: null, items: [], crowd: [], worldMonitor: { status: "off" as const, detail: "", at: now } }),
    getSdk: async () => { throw new Error("no sdk"); },
    liveEnv: () => ({ enabled: false, hasKey: false, hasFunder: false, hasOwnerToken: true }),
    persist: async () => {},
    journal: async () => {},
    drainCommands: async () => [],
    notify: (t: string) => void sent.push(t),
  };
  const r = new DeskRunner(base);
  r.core = { ...r.core, mode: "auto" };
  await r.step(); // primes: nothing announced
  assert.equal(sent.length, 0);
  const fake = { id: "ord-x", idempotencyKey: "k", marketId: "poly-m1", signalId: "s", mode: "auto" as const, venue: "paper" as const, side: "yes" as const, limitPrice: 0.45, quantity: 11.1, debit: 5, status: "open" as const, submittedAt: now, updatedAt: now, question: "Bitcoin Up or Down - test", kind: "live" as const };
  r.core = { ...r.core, orders: [fake, ...r.core.orders] };
  now += 1000;
  await r.step();
  assert.equal(sent.filter((t) => /trade placed/i.test(t)).length, 1);
  assert.match(sent.join(" "), /Auto/);
  now += 1000;
  await r.step();
  assert.equal(sent.filter((t) => /trade placed/i.test(t)).length, 1); // not repeated
  const restarted = new DeskRunner(base, r.core);
  const before = sent.length;
  now += 1000;
  await restarted.step();
  assert.equal(sent.length, before);
});

test("webhook bursts are joined, not dropped", async () => {
  const { sendWebhook } = await import("./hub.ts");
  const calls: string[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (_u: unknown, init?: { body?: string }) => { calls.push(String(init?.body)); return new Response("ok"); }) as typeof fetch;
  try {
    const gate: { at: number; buf?: string[]; timer?: ReturnType<typeof setTimeout> } = { at: 0 };
    await sendWebhook("https://ntfy.sh/x", "one", gate, 100_000);
    await sendWebhook("https://ntfy.sh/x", "two", gate, 100_100);
    await sendWebhook("https://ntfy.sh/x", "three", gate, 100_200);
    assert.equal(calls.length, 1);
    assert.deepEqual(gate.buf, ["two", "three"]);
    if (gate.timer) clearTimeout(gate.timer);
  } finally {
    globalThis.fetch = orig;
  }
});
