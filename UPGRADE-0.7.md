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
