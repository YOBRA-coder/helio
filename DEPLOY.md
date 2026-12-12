# Deploying Helios Desk on a VPS (24/7)

Two processes must run all the time: the **web app** (the UI) and the **worker** (the trading desk loop). Both read the same
data folder. Pick Option A (Docker, easiest) or Option B (plain Node + systemd).

## Before you start
- A small Linux VPS is enough (1 vCPU, 1 GB RAM, Ubuntu 22.04/24.04). Choose a region where Polymarket allows trading.
  Run `npm run doctor` on the server afterwards; it prints whether Polymarket would block live orders from there.
- A domain name pointed at the server (A record) if you want HTTPS. Do not expose the app over plain http: it handles passwords and trading keys.
- Generate the master key (it encrypts saved keys; keep a copy somewhere safe, losing it makes saved keys unreadable):
  `openssl rand -base64 32`

## Option A: Docker
```bash
# 1. install docker
curl -fsSL https://get.docker.com | sh

# 2. put the project on the server (scp/rsync/git), then:
cd Helios-grok
cp .env.example .env
nano .env        # set HELIOS_MASTER_KEY, HELIOS_COOKIE_SECURE=1, and HELIOS_ALLOW_SIGNUP=1 for now
nano Caddyfile   # put your domain in

docker compose up -d --build
docker compose logs -f worker      # should show the desk loop starting
```
Open `https://your-domain`, create your account, then set `HELIOS_ALLOW_SIGNUP=0` in `.env` and run `docker compose up -d` so nobody else can sign up.

Update later: copy the new files, `docker compose up -d --build`. Your data lives in the `helios-data` volume and survives rebuilds.

## Option B: Node + systemd
```bash
# Node 22
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs

sudo useradd -r -m -d /opt/helios helios
# copy the project into /opt/helios/app, then as the helios user:
cd /opt/helios/app && cp .env.example .env && nano .env   # HELIOS_MASTER_KEY, HELIOS_DATA_DIR=/opt/helios/data, HELIOS_COOKIE_SECURE=1
npm ci && npm run build:vps
mkdir -p /opt/helios/data
```
`/etc/systemd/system/helios-web.service`
```ini
[Unit]
Description=Helios web
After=network-online.target
[Service]
User=helios
WorkingDirectory=/opt/helios/app
EnvironmentFile=/opt/helios/app/.env
Environment=PORT=3000 HOST=127.0.0.1 NODE_ENV=production
ExecStart=/usr/bin/node .output/server/index.mjs
Restart=always
[Install]
WantedBy=multi-user.target
```
`/etc/systemd/system/helios-worker.service`
```ini
[Unit]
Description=Helios worker
After=network-online.target
[Service]
User=helios
WorkingDirectory=/opt/helios/app
EnvironmentFile=/opt/helios/app/.env
ExecStart=/usr/bin/node --experimental-strip-types --no-warnings worker/desk-worker.ts
Restart=always
[Install]
WantedBy=multi-user.target
```
```bash
sudo systemctl daemon-reload && sudo systemctl enable --now helios-web helios-worker
journalctl -u helios-worker -f
```
HTTPS: install Caddy (`sudo apt install caddy`), put the `Caddyfile` from this folder at `/etc/caddy/Caddyfile` with your domain, `sudo systemctl reload caddy`.

## Lock the server down
```bash
sudo ufw allow OpenSSH && sudo ufw allow 80 && sudo ufw allow 443 && sudo ufw enable
```
- SSH keys only, no password logins. Keep the OS updated.
- Never open port 3000 to the internet; only Caddy talks to it.
- Back up the data folder (or use Account > Download backup) regularly. The master key must be backed up separately and never stored next to the data.

## Going live from a server
- Saved Polymarket keys sit on this machine, encrypted, but the master key is on the same machine. If someone gets into the server they can get the keys.
  Use a dedicated wallet with only the money you are prepared to lose.
- Live also needs `HELIOS_LIVE_ENABLED=1` in `.env`, a passed paper trial, and arming from the Live page. Run dry-run first.
- Check `npm run doctor` (or `docker compose exec web npm run doctor`) shows the geoblock line as allowed.

## Health checks
- Worker alive: the top bar of the app shows the worker status; it turns stale if the heartbeat is older than 20 seconds.
- Phone alerts: set an ntfy URL on the Account page. You get a message the moment a trade is placed (or needs approval in Manual mode), when trades settle, and a daily summary. Messages sent close together are joined, not dropped. Controls > Trade notifications adds on-device notifications while the app is open. A silent day can mean the worker died, so also check the app.

## No persistent disk? Use Neon (free Postgres)
Helios keeps its data as files. On a host without a disk those files vanish on every restart (you get signed out and your account disappears).
Setting a Postgres URL makes the container save them to Postgres and restore them at boot, so no disk is needed.
1. Create a free project at neon.com, copy the **connection string** (use the *pooled* one if offered).
2. In your service's environment add `HELIOS_DATABASE_URL=<that string>`. Keep `HELIOS_MASTER_KEY` fixed forever.
3. Redeploy. The logs should say `Postgres storage is on` and `restored N file(s)`.
4. Check anytime with `npm run neon:check` (shows the saved files).

What gets saved, and when:
- Accounts, sessions and saved exchange keys (encrypted): within about 10 seconds of a change.
- The paper desk (book, scores, limits): every 15 minutes (`HELIOS_CHECKPOINT_MIN`) and once more when the container shuts down cleanly (redeploys, restarts).
- If the container is killed without warning you can lose up to 15 minutes of paper-trade history.

Why 15 minutes and not every few seconds: Neon's free plan gives 100 compute-hours a month and sleeps after 5 idle minutes. Constant writes would keep it awake all month and use the quota up.

Limits: this fixes durability, not uptime. A free web instance that sleeps still stops the worker, so for a real week-long trial use an always-on instance.
If a Render Disk is attached as well, the files on the disk are used and Postgres is just a backup.

## Render, Railway, Fly (one container)
These hosts run one process per service, so the Docker image's default command (`scripts/start-all.mjs`) starts the web app **and** the worker together.
1. New Web Service from this repo, runtime **Docker**.
2. Environment: `HELIOS_MASTER_KEY` (required), `HELIOS_COOKIE_SECURE=1`, `HELIOS_DATA_DIR=/data`, `HELIOS_ALLOW_SIGNUP=1` until you have an account, then `0`.
3. **Add a persistent disk mounted at `/data`** (or use Neon above). Without one of them, every deploy or restart wipes users, keys and the trial record.
4. **Use an always-on paid instance.** Free instances go to sleep after about 15 minutes without visitors, which also stops the worker, so a "week-long" paper trial would not run.
5. Do not run a separate "background worker" service: services cannot share a disk, so the worker would never see your desk. The single container is correct.
6. Open `https://<your-service>.onrender.com`, sign up, then check the Desk page: the "worker has not started" banner should clear within about 10 seconds.


## Moving from Render to a VPS
Why bother: a Render free instance sleeps, restarts, and (without a disk or Neon) forgets everything, so the desk stops, then resumes, and the trial record can reset. A VPS runs the web app and the worker 24/7 with the data on its own disk.

1. **Save what you have first.** On the old site open Account > Download backup (your paper desk and limits). Keep your `HELIOS_MASTER_KEY`; you need the same value on the VPS to read saved keys.
2. **Set up the VPS** with Option A above (Docker) and fill `.env` with the same `HELIOS_MASTER_KEY`.
3. **Bring your data across**, pick one:
   - *You used Neon on Render:* put the same `HELIOS_DATABASE_URL` in `.env`, run `docker compose run --rm web node scripts/neon-restore.mjs` (plain Node: `npm run neon:restore`), then `docker compose up -d`. Accounts, passwords, saved keys and the desk come across. Remove the database URL afterwards so two copies are not syncing.
   - *You used a Render Disk:* copy the files from `/data` into the `helios-data` volume (Render shell: `tar czf - /data`, then unpack on the VPS).
   - *Neither / the data is gone:* sign up again on the VPS, then Account > Restore from file with the backup from step 1.
4. **Point your domain** at the VPS (Caddy gets the HTTPS certificate on its own), then turn the Render service off so only one desk is trading.
5. **Check it:** `docker compose logs -f worker` shows the desk loop, and the top bar of the app shows the worker alive. `docker compose exec web npm run doctor` shows whether Polymarket is reachable from the server's region.

## Locked out? Reset a password
- Docker: `docker compose exec web npm run reset-password -- you@example.com` (prints a new password; add a second argument to choose your own).
- Plain Node: `npm run reset-password -- you@example.com`.
- Host with no shell (Render): set `HELIOS_RESET_EMAIL` and `HELIOS_RESET_PASSWORD` (10+ characters) in the service environment and redeploy; remove both afterwards.
The account is signed out everywhere. Saved keys and the desk are untouched. Once signed in, change it under Account > Change password.

## Limits: what stops trades
Controls shows each limit's live usage and what blocks a signal. The two that most often cause "trades, then a pause": orders per hour (a rolling 60 minutes) and open exposure. Small bets leave room for many more concurrent trades under the same exposure. Presets: Small bets (more trades), Balanced (default), Big bets (fewer trades). Existing accounts keep their saved limits until you pick a preset.

## Speed and feed notes (upgrade)

- Caddy now compresses responses and caches `/assets/*` as immutable; nitro precompresses public assets. Rebuild and `caddy reload` after pulling.
- The worker needs Node 22+ (websockets). It connects to Coinbase, Binance and Kraken at once, averages them after removing the USDT premium and drops any venue that is more than 15bp off the rest. Control with `HELIOS_FEED_VENUES`.
- Polymarket bids/asks stream from the public order-book websocket (`HELIOS_BOOK_WS=0` falls back to REST).
- If your VPS region blocks Binance, the worker automatically uses the other venues; check the heartbeat log for per-venue status.
- Pages poll every 2s while visible and 10s when the tab is hidden; unchanged snapshots return a tiny response.

## After every update: restart BOTH processes

The web app and the worker are separate. The worker is what trades and records prices, so after `git pull`/unzip run `npm install && npm run build`, then restart the web service **and** the worker (`systemctl restart helio-web helio-worker`, or your own unit names). The Analysis and Signals pages show a "Feed health" card that says "Old worker" if the worker is still on an old build.

Trading pace (Limits page): Selective / Balanced (default) / Active. Balanced acts from 0.75 sd in the last half of a window; Selective is the original strict behaviour.

## "Worker offline" on the site while the worker is running

The site and the worker only talk through files in `HELIOS_DATA_DIR`. Both processes must use the **same folder**. The site's red banner now says which case you are in:

- *worker is offline*: no sign of the worker process at all. Start it, ideally under systemd (above) or pm2 (`ecosystem.config.cjs`) so it restarts itself.
- *worker is running but your desk has not been saved*: the process is alive but writing somewhere else, or a step keeps failing. The banner shows the folder the worker uses; compare it with the website's `HELIOS_DATA_DIR`, and check `journalctl -u helios-worker -n 100`.

`GET /healthz` returns the same facts (`newestSaveAgeSec`, `workerPulseAgeSec`, `workerDataDir`, `webDataDir`) and an HTTP 503 when the desk has stopped saving. Point an uptime monitor at it.
