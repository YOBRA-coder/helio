import { createServerFn } from "@tanstack/react-start";
import { GRANULARITIES, parseCoinbaseCandles, type Candle, type Granularity } from "./candles.ts";

const cache = new Map<string, { at: number; candles: Candle[] }>();

export const getCandles = createServerFn({ method: "GET" })
  .validator((i: { g?: string } | undefined) => ({ g: (i?.g && i.g in GRANULARITIES ? i.g : "5m") as Granularity }))
  .handler(async ({ data }): Promise<{ ok: boolean; g: Granularity; candles: Candle[]; error?: string; at: number }> => {
    const { getJson } = await import("./tape-fetch.ts");
    const hit = cache.get(data.g);
    const now = Date.now();
    // short cache so many open tabs cost one request
    if (hit && now - hit.at < 8_000) return { ok: true, g: data.g, candles: hit.candles, at: hit.at };
    try {
      const raw = await getJson(`https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=${GRANULARITIES[data.g]}`, 7000);
      const candles = parseCoinbaseCandles(raw).slice(-200);
      if (!candles.length) throw new Error("empty answer");
      cache.set(data.g, { at: now, candles });
      return { ok: true, g: data.g, candles, at: now };
    } catch (e) {
      if (hit) return { ok: true, g: data.g, candles: hit.candles, at: hit.at, error: "Showing the last good candles; the price source did not answer." };
      return { ok: false, g: data.g, candles: [], at: now, error: e instanceof Error ? e.message : "Could not load candles" };
    }
  });
