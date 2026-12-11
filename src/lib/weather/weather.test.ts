import assert from "node:assert/strict";
import test from "node:test";
import { cityByAlias } from "./cities.ts";
import { judge, newWeatherState, settleBets } from "./desk.ts";
import { parseEnsembleHighs, parseNwsMax } from "./forecast.ts";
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

test("judge explains each refusal in plain words", () => {
  const st = newWeatherState();
  const d = buildDist({ members, daysAhead: 1 })!;
  const city = cityByAlias("new york")!;
  const base = { platform: "kalshi" as const, id: "t", title: "t", city, date: "2026-12-12", bucket: { lo: 44, hi: 46 }, yesBid: 0.1, yesAsk: 0.12, volume: 0, liquidity: 0, rules: null, resultKey: "t", closeTime: null };
  const r = judge(base, d, 1, st, 0, false);
  assert.ok(r.pModel > 0.3, "model sees this bucket as likely");
  assert.equal(r.verdict, "trade", "a clear mispricing is a trade");
  assert.ok(r.stake >= 1 && r.stake <= st.cfg.maxStake);
  assert.match(judge({ ...base, yesBid: 0.2, yesAsk: 0.5 }, d, 1, st, 0, false).verdict, /Spread/);
  assert.match(judge(base, d, 4, st, 0, false).verdict, /Too far ahead/);
  assert.match(judge(base, d, 1, st, 0, true).verdict, /Already holding/);
  assert.match(judge(base, d, 1, st, st.cfg.maxExposure, false).verdict, /exposure/i);
  const fair = judge({ ...base, yesBid: 0.55, yesAsk: 0.57 }, d, 1, st, 0, false);
  assert.notEqual(fair.verdict, "trade");
});

test("parsers for forecast and observations", () => {
  assert.deepEqual(parseEnsembleHighs({ daily: { time: ["x"], temperature_2m_max: [50], temperature_2m_max_member01: [51], temperature_2m_min: [30] } }), [50, 51]);
  assert.deepEqual(parseEnsembleHighs(null), []);
  const j = { features: [{ properties: { timestamp: "2026-12-11T15:00:00Z", temperature: { value: 10 } } }, { properties: { timestamp: "2026-12-11T18:00:00Z", temperature: { value: 12 } } }, { properties: { timestamp: "2026-12-10T18:00:00Z", temperature: { value: 30 } } }] };
  assert.equal(Math.round(parseNwsMax(j, "2026-12-11", "America/New_York") as number), 54);
});

test("settling books wins and losses and refits trust", async () => {
  let st = newWeatherState();
  st = { ...st, cash: 900, bets: [{ id: "a", platform: "kalshi", marketId: "m", resultKey: "m", title: "t", city: "c", date: "d", bucket: "b", side: "yes", price: 0.4, fee: 0.01, quantity: 100, cost: 41, pModel: 0.7, pMarket: 0.4, pUsed: 0.5, edge: 0.1, at: 0, status: "open", yesWon: null, pnl: 0, settledAt: null }] };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ market: { result: "yes" } }), { status: 200 })) as typeof fetch;
  try {
    const out = await settleBets(st, 1);
    assert.equal(out.bets[0].status, "settled");
    assert.equal(out.bets[0].pnl, 59);
    assert.equal(out.cash, 1000);
  } finally {
    globalThis.fetch = realFetch;
  }
});
