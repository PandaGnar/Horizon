// Decision J: on POSIX, files and folders left readable by an older release are tightened at startup.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { startServer } from "../helpers.mjs";

const skip = process.platform === "win32" && "file modes don't apply on Windows";
const serverEntry = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server.mjs");
const mode = file => (fs.statSync(file).mode & 0o7777).toString(8);

/** A data folder as an older release left it: everything readable by group and others. */
function looseDataFolder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hz-sec3-perm-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const backups = path.join(data, "backups");
  fs.mkdirSync(backups, { recursive: true });
  const dbPath = path.join(data, "horizon.db");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1);");
  // Leave -wal and -shm behind by copying them while the database is open.
  for (const ext of ["-wal", "-shm"]) if (fs.existsSync(dbPath + ext)) fs.copyFileSync(dbPath + ext, `${dbPath}${ext}.keep`);
  db.close();
  for (const ext of ["-wal", "-shm"]) if (fs.existsSync(`${dbPath}${ext}.keep`)) fs.renameSync(`${dbPath}${ext}.keep`, dbPath + ext);
  fs.writeFileSync(`${dbPath}.history`, "{}");
  fs.writeFileSync(path.join(backups, "horizon-20260101-000000-000.db"), "");
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}.history`]) if (fs.existsSync(file)) fs.chmodSync(file, 0o644);
  fs.chmodSync(data, 0o755);
  fs.chmodSync(backups, 0o755);
  return { root, data, backups, dbPath };
}

test("startup makes an existing database, its -wal, -shm and .history 0600 and the data folder 0700", { skip }, async t => {
  const f = looseDataFolder(t);
  const s = await startServer({ dbPath: f.dbPath });
  t.after(() => s.close());
  for (const file of [f.dbPath, `${f.dbPath}-wal`, `${f.dbPath}-shm`, `${f.dbPath}.history`])
    if (fs.existsSync(file)) assert.equal(mode(file), "600", file);
  assert.equal(mode(f.data), "700");
});

test("server startup makes an existing backup folder 0700", { skip }, async t => {
  const f = looseDataFolder(t);
  const child = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", DB_PATH: f.dbPath, BACKUP_DIR: f.backups,
      HISTORY_PATH: path.join(f.root, "state"), BACKUP_INTERVAL_HOURS: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on("data", d => { out += d; if (out.includes("Horizon server on")) resolve(); });
      child.on("exit", code => reject(new Error(`server exited with ${code}`)));
      setTimeout(() => reject(new Error(`no start within 10s: ${out}`)), 10_000).unref();
    });
  } finally {
    child.kill();
    await new Promise(resolve => child.exitCode !== null ? resolve() : child.once("exit", resolve));
  }
  assert.equal(mode(f.backups), "700");
});

test("a shared (sticky) folder holding the database is left as it is", { skip }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hz-sec3-perm-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.chmodSync(root, 0o1777);
  const s = await startServer({ dbPath: path.join(root, "horizon.db") });
  t.after(() => s.close());
  assert.equal(mode(root), "1777");
  assert.equal(mode(path.join(root, "horizon.db")), "600");
});
