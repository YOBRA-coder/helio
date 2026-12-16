# Helios Desk upgrade (0.6 -> 0.7)

## Fixed
- **Limits reset to default after save + refresh.** The form compared your draft with the *default* limits that show before the server copy arrives, decided you had "unsaved changes", and stopped following the real values. Pressing Save then wrote defaults over your limits. It now tracks whether *you* edited, is disabled until the server copy loads, and says "Saved on the server" only after the server confirms.
- **Your choices (Auto/Manual, limits, kill switch, demo balance) survive restarts.** They are written to `users/<id>/settings.json` the moment they are applied and win over the big `desk.json` checkpoint (which is only copied to Postgres every ~15 min).
- **Accounts that stalled forever (never past ~100 trades).** The drawdown breaker stopped all trading and could only be left by winning, which a stopped desk can never do. After a 6 h cool-down with nothing open it now re-bases the peak and resumes (audit + alert).
- **Counter stuck at 0 then closing late.** Open trades whose window ended now show "Closing", where BTC sits versus the open and "leaning win/loss", then "Settling (slow)" after 6 min. Polymarket's result is polled every ~4 s once a window has ended (was 15-20 s). Settlement itself still waits for Polymarket: that is the honest number.
- **"Auto stops when the app is closed".** The server worker already trades 24/7. If it is not running for your account the desk silently falls back to a copy inside the browser tab, which stops when you close it. The Auto banner now says so, and `/healthz` returns 503 when the worker has stopped saving (point UptimeRobot at it).
- Boot loader instead of the big image while the app opens.

## Added
- Account > Demo balance ($20 / $100 / $500 / $1,000 / $10,000 / custom). Default stays $10,000. Optionally sizes limits to the balance. Starts a fresh trial so P&L stays honest.
- Charts page: BTC candles (1m/5m/15m/1h), 20-candle average, window open lines, your buys and results.
- Learning from your own trades (`segments.ts`): window length x price band. Confidently losing segments are skipped with the reason shown; confident winners get slightly larger size; small samples are never judged.
- Weather desk (Kalshi + Polymarket daily-high markets): own engine (Open-Meteo ensembles for the exact settlement station, honest spread, today's observed high, fees, price band, learned trust). Paper only, runs in the worker while Auto is on. Page: /weather.

## Verify before trusting
- Weather network code (Kalshi/Polymarket/Open-Meteo/NWS endpoints and field names) could not be run from the build sandbox. Parsers are unit-tested on realistic shapes; the first live scan is the real test. Check the "Settles on" station against each market's rules.
- Run `npm test`. 8 platform tests in `scripts/` (og/PWA head injection) fail; they are in files this upgrade does not touch.

## 0.7.1 (worker liveness)
- Worker writes `worker-pulse.json` every 3 s on its own timer. The site now distinguishes **up**, **slow** (process alive, this desk not saving; shows the worker's data folder) and **down**. Stale window raised 20 s -> 45 s, and "offline" appears only after ~10 s of consecutive stale polls.
- One banner instead of two when the worker is down (and it says Auto resumes by itself).
- BTC reference price falls back through Coinbase, Coinbase Exchange, Kraken, Bitstamp before raising "reference print unavailable".
- `/healthz` reports pulse age and both data folders. `ecosystem.config.cjs` (pm2) added; DEPLOY.md explains the shared `HELIOS_DATA_DIR`.
- Fixed in 0.7.1: the 0.7 weather runner used a TypeScript constructor shorthand that the worker's Node runtime rejects, which stopped the worker from starting. Do not deploy the first 0.7 zip.

## 0.8.0 (weather rebuilt, one account)
**Why the first weather bets all lost.** Today's markets were priced from a full-day forecast without the readings already recorded at the station (the data requests were being rate-limited, HTTP 429), and the desk then trusted a model that disagreed with a liquid market by 50+ points. The market knew the day's high so far; the model did not.

**One account.** Weather bets are now part of the BTC ledger (`DeskCore.weatherBets`): same cash, same Limits page caps (max stake, shared open-exposure cap), same daily-loss and drawdown breakers, same kill switch, Book and Desk totals include them. The separate $1,000 weather balance is gone. Going live: only the BTC Polymarket path exists; weather bets stay paper until a weather order path is built and tested (Kalshi would need its own account and keys).

**Data.** One request per station covers four days (was one per city/day/platform), 45-minute cache saved to disk, 429 back-off honouring Retry-After, National Weather Service point forecast as a fallback, last-good forecast reused when everything is down, 4-minute station-reading cache, and the Weather page shows which source each forecast used and when a source is being rate-limited. Polymarket discovery tries tag listings plus text search.

**Safer decisions.** Today's market needs a live station reading; model-vs-market gaps over 25 points are refused (and shown); one bet per event; price band, spread, fee and slippage as before; stake limited by min(Weather cap, Limits max stake, quarter-Kelly, shared exposure room).

**Learning.** Every priced market (not only the ones bet on) is scored when it settles, so trust is learned without selection bias; per-station forecast bias is learned from observed highs; trust starts at 20% instead of 30%.

**Page.** Status strip (Auto, market counts per venue, forecast sources, 429 notices), P&L curve, "why not betting" bars, city x day forecast outlook grid, per-event probability chart (model per degree, market bucket segments, forecast mean, day-so-far line), model-vs-market scorecard and calibration chart, P&L by city, open-bet outlook (expected, best, worst), bets with win/lose payoff bars.

Also: header now shows `app 0.8.0` so you can tell which build a server runs.

## 0.8.1 (fix: Weather page "Cannot read properties of undefined (reading 'kalshi')")
0.8.0 read the `weather.json` that 0.7 had saved as if it were current. That file has a different shape (no `counts`, its own balance and bets), so the page crashed and the worker's weather step failed on every pass, which meant the file was never rewritten. Saved weather state now carries a version; anything older is treated as "no file" and a fresh current one is written on the next scan (within 5 minutes). The old 0.7 weather bets belonged to its separate $1,000 balance and are not carried over. The page also tolerates missing fields, and "no data" days now show in the outlook grid.
