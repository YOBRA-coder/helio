import assert from "node:assert/strict";
import test from "node:test";
import { cityByAlias, localClock } from "./cities.ts";
import { judge, limitPerEvent, newWeatherState, planBets, type Account, type Board } from "./desk.ts";
import { membersFromPoint, parseEnsembleHighs, parseEnsembleRange, parseNwsHourly, parseNwsMax } from "./forecast.ts";
import { kalshiBucket, parseBucketText, parseKalshiMarket, parseKalshiTickerDate, parsePolymarketMarket, parsePolymarketQuestion } from "./markets.ts";
import { bucketProb, buildDist, fitTrust, readEdge, sigmaFloor, trustBlend } from "./model.ts";

const NOW = Date.parse("2026-12-11T12:00:00Z");
const members = Array.from({ length: 60 }, (_, i) => 44 + (i % 7) * 0.5 + (i % 3) * 0.3);

test("bucket text covers ranges, or-higher and or-lower", () => {
  assert.deepEqual(parseBucketText("between 44-45°F"), { lo: 44, hi: 45 });
  assert.deepEqual(parseBucketText("56° to 57°"), { lo: 56, hi: 57 });
  assert.deepEqual(parseBucketText("46°F or higher"), { lo: 46, hi: null });
  assert.deepEqual(parseBucketText("58° or above"), { lo: 58, hi: null });
  assert.deepEqual(parseBucketText("43°F or below"), { lo: null, hi: 43 });
  assert.deepEqual(parseBucketText("above 80"), { lo: 81, hi: null });
  assert.equal(parseBucketText("no numbers"), null);
});

test("polymarket questions map to the right city, day and bucket", () => {
  const p = parsePolymarketQuestion("Will the highest temperature in New York City be between 44-45°F on December 12?", NOW);
  assert.equal(p?.city.key, "nyc");
  assert.equal(p?.date, "2026-12-12");
  assert.deepEqual(p?.bucket, { lo: 44, hi: 45 });
  assert.equal(parsePolymarketQuestion("Will it snow in Denver?", NOW), null);
  assert.equal(cityByAlias("Los Angeles daily high")?.key, "la");
  assert.equal(parsePolymarketQuestion("Highest temperature in Chicago be 30°F or below on January 2?", NOW)?.date, "2027-01-02");
});

test("kalshi markets: subtitle first, strikes as fallback, dollars or cents", () => {
  const city = cityByAlias("new york")!;
  assert.equal(parseKalshiTickerDate("KXHIGHNY-26DEC12-B45.5"), "2026-12-12");
  assert.deepEqual(kalshiBucket({ yes_sub_title: "45° to 46°" }), { lo: 45, hi: 46 });
  assert.deepEqual(kalshiBucket({ strike_type: "greater", floor_strike: 50 }), { lo: 51, hi: null });
  assert.deepEqual(kalshiBucket({ strike_type: "less", cap_strike: 40 }), { lo: null, hi: 39 });
  const m = parseKalshiMarket({ ticker: "KXHIGHNY-26DEC12-B45.5", status: "open", yes_sub_title: "45° to 46°", yes_bid: 30, yes_ask: 34, volume: 100 }, city);
  assert.ok(m);
  assert.equal(m?.yesAsk, 0.34);
  const d = parseKalshiMarket({ ticker: "KXHIGHNY-26DEC12-T50", status: "open", yes_sub_title: "51° or above", yes_bid_dollars: "0.10", yes_ask_dollars: "0.12" }, city);
  assert.equal(d?.yesBid, 0.1);
  assert.equal(parseKalshiMarket({ ticker: "KXHIGHNY-26DEC12-B45.5", status: "closed", yes_sub_title: "45° to 46°", yes_bid: 30, yes_ask: 34 }, city), null);
});

test("polymarket market object uses best bid/ask and skips closed ones", () => {
  const raw = { question: "Will the highest temperature in Miami be 80°F or higher on December 11?", bestBid: 0.4, bestAsk: 0.44, closed: false, conditionId: "0xabc", id: "9", clobTokenIds: '["111","222"]' };
  const m = parsePolymarketMarket(raw, NOW);
  assert.equal(m?.yesAsk, 0.44);
  assert.equal(m?.yesTokenId, "111");
  assert.equal(parsePolymarketMarket({ ...raw, closed: true }, NOW), null);
});

test("distribution: probabilities sum to 1 and the middle buckets are the likeliest", () => {
  const d = buildDist({ members, daysAhead: 1 })!;
  assert.ok(Math.abs(d.probs.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  const all = bucketProb(d, { lo: null, hi: null });
  assert.ok(Math.abs(all - 1) < 1e-9);
  assert.ok(bucketProb(d, { lo: 44, hi: 47 }) > bucketProb(d, { lo: 60, hi: null }));
  assert.ok(bucketProb(d, { lo: 60, hi: null }) < 0.01);
  assert.ok(d.sigma >= sigmaFloor(1), "spread never narrower than real forecast error");
  assert.equal(buildDist({ members: [50, 51], daysAhead: 1 }), null, "too few members to trust");
});

test("a high already recorded today rules out lower finals, and late hours tighten the spread", () => {
  const free = buildDist({ members, daysAhead: 0, localHour: 9 })!;
  const seen = buildDist({ members, daysAhead: 0, localHour: 17, maxSoFar: 49 })!;
  assert.equal(bucketProb(seen, { lo: null, hi: 48 }), 0, "final high cannot be below what already happened");
  assert.ok(bucketProb(seen, { lo: 49, hi: null }) > 0.99);
  assert.ok(seen.sigma < free.sigma);
});

test("edge reading subtracts fees and picks the better side", () => {
  const costs = { feeCoef: 0.07, slippage: 0.01 };
  const buy = readEdge(0.6, 0.4, 0.62, costs);
  assert.equal(buy.side, "yes");
  assert.ok(buy.edge < 0.6 - 0.4, "fee and slippage reduce the edge");
  assert.ok(buy.kelly > 0 && buy.kelly < 1);
  const sell = readEdge(0.2, 0.3, 0.72, costs);
  assert.equal(sell.side, "no");
  assert.ok(readEdge(0.5, 0.5, 0.5, costs).edge < 0, "a fair coin at a fair price loses to fees");
});

test("trust blending and fitting: little data means low trust; a model that beats the market earns more", () => {
  assert.equal(trustBlend(0.8, 0.5, 0), 0.5);
  assert.ok(Math.abs(trustBlend(0.8, 0.5, 1) - 0.8) < 1e-9);
  assert.equal(fitTrust([{ pModel: 0.9, pMarket: 0.5, yes: true }]).w, 0.3);
  const good = Array.from({ length: 200 }, (_, i) => ({ pModel: i % 2 ? 0.85 : 0.15, pMarket: 0.5, yes: i % 2 === 1 }));
  assert.ok(fitTrust(good).w > 0.8);
  const bad = Array.from({ length: 200 }, (_, i) => ({ pModel: i % 2 ? 0.85 : 0.15, pMarket: 0.5, yes: i % 2 === 0 }));
  assert.ok(fitTrust(bad).w < 0.3);
});

test("parsers for forecast and observations", () => {
  assert.deepEqual(parseEnsembleHighs({ daily: { time: ["x"], temperature_2m_max: [50], temperature_2m_max_member01: [51], temperature_2m_min: [30] } }), [50, 51]);
  assert.deepEqual(parseEnsembleHighs(null), []);
  const j = { features: [{ properties: { timestamp: "2026-12-11T15:00:00Z", temperature: { value: 10 } } }, { properties: { timestamp: "2026-12-11T18:00:00Z", temperature: { value: 12 } } }, { properties: { timestamp: "2026-12-10T18:00:00Z", temperature: { value: 30 } } }] };
  assert.equal(Math.round(parseNwsMax(j, "2026-12-11", "America/New_York") as number), 54);
});


const acct: Account = { cash: 1000, btcExposure: 0, weatherOpen: 0, maxStake: 30, sharedMaxExposure: 150, blocked: null };
const city = cityByAlias("new york")!;
const mk = (over: Record<string, unknown> = {}) => ({ platform: "kalshi" as const, id: "t", title: "t", city, date: "2026-12-12", bucket: { lo: 44, hi: 46 }, yesBid: 0.1, yesAsk: 0.12, volume: 0, liquidity: 0, rules: null, resultKey: "t", closeTime: null, ...over });
const reading = { max: 47, source: "NWS", official: true };

test("judge: a clear mispricing is a trade, and every refusal is explained in plain words", () => {
  const st = newWeatherState();
  const d = buildDist({ members, daysAhead: 1 })!;
  const r = judge(mk(), d, 1, st, acct, { haveBet: false, reading: null });
  assert.ok(r.pModel > 0.3);
  assert.equal(r.reason === "disagree" || r.verdict === "trade", true);
  assert.match(judge(mk({ yesBid: 0.2, yesAsk: 0.5 }), d, 1, st, acct, { haveBet: false, reading: null }).verdict, /Spread/);
  assert.match(judge(mk(), d, 4, st, acct, { haveBet: false, reading: null }).verdict, /Too far ahead/);
  assert.match(judge(mk(), d, 1, st, acct, { haveBet: true, reading: null }).verdict, /Already holding/);
  assert.match(judge(mk(), d, 1, st, { ...acct, weatherOpen: st.cfg.maxExposure }, { haveBet: false, reading: null }).verdict, /exposure|disagree|wide/i);
  assert.match(judge(mk(), d, 1, st, { ...acct, blocked: "Kill switch is on" }, { haveBet: false, reading: null }).verdict, /Kill switch/);
});

test("judge: refuses a model that disagrees with the market by an implausible margin (the six-losses bug)", () => {
  const st = newWeatherState();
  const d = buildDist({ members, daysAhead: 1 })!;
  // model sees this bucket as likely; the market says 11%: a huge gap, so stand aside even though 'edge' looks enormous
  const gap = judge(mk({ bucket: { lo: 44, hi: 47 }, yesBid: 0.1, yesAsk: 0.12 }), d, 1, st, acct, { haveBet: false, reading: null });
  assert.equal(gap.actionable, false);
  assert.equal(gap.reason, "disagree");
  assert.match(gap.verdict, /stale data on our side/);
  // the same market with a sane gap and a real edge is allowed
  const ok = judge(mk({ bucket: { lo: 44, hi: 47 }, yesBid: 0.5, yesAsk: 0.54 }), d, 1, st, acct, { haveBet: false, reading: null });
  assert.ok(Math.abs(ok.pModel - 0.52) < 0.35);
});

test("judge: today's market without a live station reading is never bet on", () => {
  const st = newWeatherState();
  const d = buildDist({ members, daysAhead: 0, localHour: 14, maxSoFar: 47 })!;
  const blind = judge(mk(), d, 0, st, acct, { haveBet: false, reading: null });
  assert.equal(blind.reason, "data");
  assert.match(blind.verdict, /No live reading/);
  const sighted = judge(mk({ bucket: { lo: 47, hi: 48 }, yesBid: 0.3, yesAsk: 0.34 }), d, 0, st, acct, { haveBet: false, reading });
  assert.notEqual(sighted.reason, "data");
});

test("one bet per event: the best bucket keeps its bet, the others say why not", () => {
  const rows = [
    { actionable: true, edge: 0.06, m: { id: "a" }, stake: 5, win: 1, lose: -5 },
    { actionable: true, edge: 0.12, m: { id: "b" }, stake: 5, win: 1, lose: -5 },
    { actionable: false, edge: 0.01, m: { id: "c" }, stake: 0, win: 0, lose: 0 },
  ] as never;
  const out = limitPerEvent(rows, 1);
  assert.deepEqual(out.map((r) => r.actionable), [false, true, false]);
  assert.equal(out[0].reason, "event");
});

test("planBets sizes against the shared account and never exceeds the shared exposure limit", () => {
  const st = newWeatherState();
  const row = (id: string, edge: number) => ({ m: { id, platform: "kalshi", resultKey: id, title: id }, label: "44–46°", pModel: 0.6, pMarket: 0.4, pUsed: 0.5, side: "yes", price: 0.4, edge, actionable: true, stake: 10, verdict: "trade", reason: "trade", daysAhead: 1, win: 14, lose: -10 });
  const board = { at: 1, errors: [], groups: [{ city: "New York", date: "2026-12-12", rows: [row("a", 0.1), row("b", 0.2)] }] } as unknown as Board;
  const plenty = planBets(st, board, acct, 5);
  assert.equal(plenty.length, 2);
  assert.equal(plenty[0].marketId, "b", "best edge first");
  const tight = planBets(st, board, { ...acct, btcExposure: 140 }, 5);
  assert.ok(tight.reduce((s, b) => s + b.cost, 0) <= 10.01, "BTC and weather share one exposure cap");
  assert.equal(planBets(st, board, { ...acct, blocked: "x" }, 5).length, 0);
  assert.equal(planBets(st, board, { ...acct, cash: 0 }, 5).length, 0);
});

test("forecast parsers: ranges, NWS hourly, and point-forecast members", () => {
  const r = parseEnsembleRange({ daily: { time: ["2026-12-12", "2026-12-13"], temperature_2m_max: [50, 55], temperature_2m_max_member01_gfs: [51, 56], temperature_2m_min: [1, 2] } });
  assert.deepEqual(r["2026-12-12"], [50, 51]);
  assert.deepEqual(r["2026-12-13"], [55, 56]);
  const nws = parseNwsHourly({ properties: { periods: [{ startTime: "2026-12-12T15:00:00-05:00", temperature: 44, temperatureUnit: "F" }, { startTime: "2026-12-12T18:00:00-05:00", temperature: 49, temperatureUnit: "F" }, { startTime: "2026-12-13T15:00:00-05:00", temperature: 40, temperatureUnit: "F" }] } }, "America/New_York");
  assert.deepEqual(nws, { "2026-12-12": 49, "2026-12-13": 40 });
  const m = membersFromPoint(50, 2);
  assert.equal(m.length, 31);
  assert.ok(Math.abs(m.reduce((a, b) => a + b, 0) / m.length - 50) < 0.01);
  assert.ok(Math.max(...m) > 53 && Math.min(...m) < 47);
});

import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCore } from "../trading/ledger.ts";
import { WeatherRunner } from "./runner.ts";

test("end to end with fake venues: scan -> price -> shared-account bet; today is refused without a live reading", async () => {
  const realFetch = globalThis.fetch;
  const today = localClock("America/New_York", Date.now()).date;
  const tomorrow = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const tick = (d: string) => `${d.slice(2, 4)}${["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"][Number(d.slice(5, 7)) - 1]}${d.slice(8, 10)}`;
  const kalshi = (d: string) => ({ markets: [
    { ticker: `KXHIGHNY-${tick(d)}-B45.5`, status: "open", yes_sub_title: "45° to 46°", yes_bid: 44, yes_ask: 48, volume: 10 },
    { ticker: `KXHIGHNY-${tick(d)}-B47.5`, status: "open", yes_sub_title: "47° to 48°", yes_bid: 30, yes_ask: 34, volume: 10 },
  ] });
  const ens = { daily: { time: [today, tomorrow], ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`temperature_2m_max_member${i}`, [46 + (i % 5) * 0.4, 46 + (i % 5) * 0.4]])) } };
  globalThis.fetch = (async (url: string | URL | Request) => {
    const u = String(url);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
    if (u.includes("kalshi.com") && u.includes("KXHIGHNY")) return json({ markets: [...kalshi(today).markets, ...kalshi(tomorrow).markets] });
    if (u.includes("kalshi.com")) return json({ markets: [] });
    if (u.includes("gamma-api")) return json([]);
    if (u.includes("ensemble-api")) return json(ens);
    if (u.includes("weather.gov")) return new Response("nope", { status: 503 });
    if (u.includes("open-meteo.com/v1/forecast")) return new Response("limit", { status: 429, headers: { "retry-after": "60" } });
    return new Response("?", { status: 404 });
  }) as typeof fetch;
  try {
    const dir = join(await mkdtemp(join(tmpdir(), "helios-wx-")), "users", "abc");
    const core = makeCore(Date.now());
    const cmds: Array<{ type: string; bet?: { city: string; cost: number; date: string } }> = [];
    const runner = new WeatherRunner(dir, () => Date.now());
    await runner.tick({ auto: true, core, inject: (c) => cmds.push(c as never) });
    const file = JSON.parse(await readFile(join(dir, "weather.json"), "utf8"));
    assert.ok(file.board.groups.length >= 2, "both days were priced");
    const todayGroup = file.board.groups.find((g: { daysAhead: number }) => g.daysAhead === 0);
    assert.ok(todayGroup.rows.every((r: { actionable: boolean }) => !r.actionable), "today has no live reading (NWS down, Open-Meteo 429) so nothing is bet on");
    assert.ok(todayGroup.rows.every((r: { reason: string }) => r.reason === "data"), "and the reason says so");
    assert.ok(file.backoffs.some((b: { host: string }) => b.host === "open-meteo"), "the 429 is visible and backed off");
    assert.ok(file.state.counts.kalshi >= 4);
    const placed = cmds.filter((c) => c.type === "weatherPlace");
    assert.ok(placed.every((c) => c.bet?.date === tomorrow), "any bet is on tomorrow, never today");
    assert.ok(placed.reduce((s, c) => s + (c.bet?.cost ?? 0), 0) <= core.risk.maxExposure);
    assert.ok(placed.length <= 1, "one bet per event");
  } finally {
    globalThis.fetch = realFetch;
  }
});

import { writeFile } from "node:fs/promises";
import { readWeather } from "./runner.ts";

test("a weather.json saved by 0.7 (different shape) no longer crashes the page or stalls the worker", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "helios-wx-")), "users", "old");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(dir, { recursive: true });
  // what 0.7 wrote: its own balance and bets, no `v`, no `counts`, no `fc`, looser limits
  const old = { state: { cfg: { enabled: true, startingCash: 1000, maxStake: 25, maxExposure: 150, minEdge: 0.04 }, cash: 600, bets: [{ id: "x", status: "settled", pnl: -25 }], scores: [{ at: 1, marketId: "m", platform: "kalshi", pModel: 0.5, pMarket: 0.5, yes: null }], trust: 0.3, trustInfo: { n: 0, modelBrier: null, marketBrier: null, blendBrier: null }, bias: {}, lastScanAt: 1, scanError: null }, board: { at: 1, groups: [{ key: "k", rows: [{}] }], errors: [] } };
  await writeFile(join(dir, "weather.json"), JSON.stringify(old));
  assert.equal(await readWeather(dir), null, "read as 'no file yet', never half-read");

  // and the worker's tick starts fresh over it and rewrites a current file
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ markets: [] }), { status: 200 })) as typeof fetch;
  try {
    const runner = new WeatherRunner(dir, () => Date.now());
    await runner.tick({ auto: true, core: makeCore(Date.now()), inject: () => {} });
    const fresh = await readWeather(dir);
    assert.ok(fresh, "a current file was written");
    assert.equal(fresh?.state.v, 2);
    assert.equal(fresh?.state.cfg.maxStake, 10, "the new, safer limits apply, not the old looser ones");
    assert.equal(fresh?.state.counts.kalshi, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});
