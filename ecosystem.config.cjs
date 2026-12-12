// pm2: keeps the website and the 24/7 desk worker running, and restarts either if it dies.
//   npm i -g pm2 && npm run build:vps
//   HELIOS_DATA_DIR=/var/lib/helios pm2 start ecosystem.config.cjs && pm2 save && pm2 startup
// Both processes MUST use the same HELIOS_DATA_DIR, or the site shows "worker offline" while the worker runs happily.
const dataDir = process.env.HELIOS_DATA_DIR || "/var/lib/helios";
module.exports = {
  apps: [
    { name: "helios-web", script: ".output/server/index.mjs", env: { NODE_ENV: "production", HELIOS_DATA_DIR: dataDir, PORT: "3000", HOST: "127.0.0.1" }, autorestart: true, max_restarts: 50, restart_delay: 2000 },
    { name: "helios-worker", script: "worker/desk-worker.ts", interpreter: "node", interpreter_args: "--experimental-strip-types --no-warnings", env: { NODE_ENV: "production", HELIOS_DATA_DIR: dataDir }, autorestart: true, max_restarts: 1000, restart_delay: 2000, kill_timeout: 15000 },
  ],
};
