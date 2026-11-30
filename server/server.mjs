// Entry point. `node server/server.mjs` runs the server; `node server/server.mjs backup` takes one snapshot and exits.
//
// Environment:
//   PORT (4320), HOST (127.0.0.1), DB_PATH (data/horizon.db), ALLOW_SIGNUP=1 to allow accounts beyond the first,
//   BACKUP_DIR (data/backups), BACKUP_KEEP (14), BACKUP_INTERVAL_HOURS (24; 0 turns scheduled backups off).
//   PUBLIC_HOSTS: comma-separated host names the server answers to besides localhost, *.localhost and IP literals,
//   e.g. `tasks.example.com`. Case and port don't matter. A request for any other name (in Host, or behind a trusted
//   proxy in X-Forwarded-Host) gets 421: that stops DNS rebinding, where a page on an attacker's domain re-points
//   it at this server. Set it to the name people type to reach the app, through a proxy or directly.
//   TRUST_PROXY=1 when the server sits behind exactly one reverse proxy that appends the client's address to
//   X-Forwarded-For (and passes the public host in Host or X-Forwarded-Host). The login throttle and the sign-up
//   limit then key on the last X-Forwarded-For entry instead of the proxy's own address. Leave it off when clients
//   reach the server directly: they could then claim any address.
//   SIGNUPS_PER_HOUR (30): sign-up attempts per address per hour while sign-up is open; a positive whole number.
//   HISTORY_PATH: a folder outside the data folder where a second copy of `<DB_PATH>.history` is kept, so restoring
//   the data folder as a whole is still recognised as a restore. Defaults to the per-user application data folder
//   (%LOCALAPPDATA%\Horizon, ~/Library/Application Support/Horizon, or $XDG_STATE_HOME/horizon).
//   CLAUDE_CHATS_FOR: the email of the one account that may start Claude chats for an action (C in the app). Each
//   runs Claude Code on this computer, as this computer's user: `claude --bg --remote-control`. Off when unset.
//   CLAUDE_BIN (claude): the Claude Code command. CLAUDE_CHATS_DIR (the project folder): the folder chats start in;
//   Claude Code must already trust it (run `claude` there once).
//   An empty variable means its default. Variables can also go in `.env.local` at the project root (this machine's
//   settings, not committed); ones already in the environment win.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, openDatabase, defaultHistoryDir } from "./app.mjs";
import { backupDatabase, backupIfDue, restrictBackupDir } from "./backup.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
if (fs.existsSync(path.join(root, ".env.local"))) process.loadEnvFile(path.join(root, ".env.local"));
const env = process.env;
const DB_PATH = env.DB_PATH || path.join(root, "data", "horizon.db");
const BACKUP_DIR = env.BACKUP_DIR || path.join(root, "data", "backups");
const BACKUP_KEEP = Number(env.BACKUP_KEEP || 14);
const BACKUP_HOURS = Number(env.BACKUP_INTERVAL_HOURS || 24);
const SIGNUPS_PER_HOUR = env.SIGNUPS_PER_HOUR || "30";
const PUBLIC_HOSTS = (env.PUBLIC_HOSTS || "").split(",").map(h => h.trim()).filter(Boolean);

const fail = message => { console.error(message); process.exit(1); };
if (!Number.isInteger(BACKUP_KEEP) || BACKUP_KEEP < 1) fail(`BACKUP_KEEP must be a whole number of at least 1, not "${env.BACKUP_KEEP}".`);
if (!Number.isFinite(BACKUP_HOURS) || BACKUP_HOURS < 0) fail(`BACKUP_INTERVAL_HOURS must be a number of hours, not "${env.BACKUP_INTERVAL_HOURS}".`);
if (!/^[1-9]\d*$/.test(SIGNUPS_PER_HOUR) || !Number.isSafeInteger(Number(SIGNUPS_PER_HOUR)))
  fail(`SIGNUPS_PER_HOUR must be a whole number of at least 1, not "${env.SIGNUPS_PER_HOUR}".`);
for (const host of PUBLIC_HOSTS)
  if (!/^[a-z0-9._-]+(:\d{1,5})?$/i.test(host)) fail(`PUBLIC_HOSTS must be host names separated by commas; "${host}" isn't one.`);

if (process.argv[2] === "backup") {
  // openDatabase would create a missing file, and an empty snapshot would push a real one out of the rotation.
  if (!fs.existsSync(DB_PATH)) fail(`No database at ${DB_PATH}. Check DB_PATH.`);
  const db = openDatabase(DB_PATH);
  console.log(`Backed up to ${backupDatabase(db, BACKUP_DIR, { keep: BACKUP_KEEP })}`);
  db.close();
} else {
  // Left readable by others by an older release, perhaps.
  restrictBackupDir(BACKUP_DIR);
  const app = createApp({
    dbPath: DB_PATH,
    staticDir: path.join(root, "client", "dist"),
    allowSignup: env.ALLOW_SIGNUP === "1",
    trustProxy: env.TRUST_PROXY === "1",
    // Only the e2e harness raises this; it signs up dozens of throwaway accounts from one address.
    signupsPerHour: Number(SIGNUPS_PER_HOUR),
    publicHosts: PUBLIC_HOSTS,
    historyDir: env.HISTORY_PATH || defaultHistoryDir(),
    claudeChats: { email: env.CLAUDE_CHATS_FOR || "", command: [env.CLAUDE_BIN || "claude"], cwd: env.CLAUDE_CHATS_DIR || root },
  });
  const port = Number(env.PORT || 4320);
  const host = env.HOST || "127.0.0.1";
  app.server.listen(port, host, () => console.log(`Horizon server on http://${host}:${port} (db: ${DB_PATH})`));

  if (BACKUP_HOURS > 0) {
    const run = () => {
      try {
        const file = backupIfDue(app.db, BACKUP_DIR, { intervalMs: BACKUP_HOURS * 3600_000, keep: BACKUP_KEEP });
        if (file) console.log(`Backed up to ${file}`);
      } catch (e) {
        console.error("Backup failed:", e);
      }
    };
    run();
    setInterval(run, 15 * 60_000).unref();
  }
}
