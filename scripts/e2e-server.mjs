// Server for end-to-end tests: serves the built app with a fresh, throwaway database each run.
import fs from "node:fs";

fs.rmSync("data/e2e", { recursive: true, force: true });
Object.assign(process.env, {
  PORT: process.env.E2E_PORT || "4399",
  DB_PATH: "data/e2e/horizon.db",
  BACKUP_DIR: "data/e2e/backups",
  ALLOW_SIGNUP: "1",
  BACKUP_INTERVAL_HOURS: "0",
  SIGNUPS_PER_HOUR: "100000",
  HISTORY_PATH: "data/e2e/history", // keep the outside history copy out of the user's real app-data folder
});
await import("../server/server.mjs");
