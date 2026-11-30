import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../../app.mjs";
import { backupDatabase, listBackups } from "../../backup.mjs";

const serverEntry = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server.mjs");

function seeded(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "horizon.db");
  const db = openDatabase(dbPath);
  db.exec(`INSERT INTO users (id, email, pw_hash, created_at) VALUES ('u', 'a@example.com', 'x', 1);
    INSERT INTO records (user_id, id, type, data, updated_at, seq) VALUES ('u', 'r1', 'task', '{}', 1, 1);
    INSERT INTO counters VALUES ('u', 1);`);
  return { dir, dbPath, db, backups: path.join(dir, "backups") };
}

const run = (env, args = ["backup"]) =>
  spawnSync(process.execPath, [serverEntry, ...args], { env: { ...process.env, ...env }, encoding: "utf8" });

test("`backup` writes a snapshot of the database, rotates, and exits 0", t => {
  const { dbPath, db, backups } = seeded(t);
  for (let i = 0; i < 3; i++) backupDatabase(db, backups, { now: new Date(Date.UTC(2026, 9, 1 + i)) });
  db.close();
  const r = run({ DB_PATH: dbPath, BACKUP_DIR: backups, BACKUP_KEEP: "2" });
  assert.equal(r.status, 0, r.stderr);
  const file = /^Backed up to (.+)$/m.exec(r.stdout)?.[1];
  assert.ok(file, r.stdout);
  assert.deepEqual(listBackups(backups).map(b => b.file), [file, path.join(backups, "horizon-20261003-000000-000.db")]);
  const snap = new DatabaseSync(file, { readOnly: true });
  try {
    assert.deepEqual(snap.prepare("SELECT id FROM records").all().map(r => r.id), ["r1"]);
  } finally {
    snap.close();
  }
});

test("a BACKUP_INTERVAL_HOURS that isn't a finite number of hours is refused", t => {
  const { dbPath, db, backups } = seeded(t);
  db.close();
  for (const hours of ["Infinity", "-1", "daily"]) {
    const r = run({ DB_PATH: dbPath, BACKUP_DIR: backups, BACKUP_INTERVAL_HOURS: hours });
    assert.notEqual(r.status, 0, hours);
    assert.match(r.stderr, /BACKUP_INTERVAL_HOURS/, hours);
  }
  assert.equal(listBackups(backups).length, 0);
});

test("an empty BACKUP_INTERVAL_HOURS means the default (24 hours), not 0 (off)", async t => {
  const { dbPath, db, backups } = seeded(t);
  db.close();
  const child = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, DB_PATH: dbPath, BACKUP_DIR: backups, BACKUP_INTERVAL_HOURS: "", PORT: "0" },
  });
  let out = "";
  try {
    await new Promise((resolve, reject) => {
      child.stdout.on("data", d => { out += d; if (out.includes("Horizon server on")) resolve(); });
      child.on("exit", code => reject(new Error(`server exited with ${code}: ${out}`)));
      setTimeout(() => reject(new Error(`no start within 10s: ${out}`)), 10_000).unref();
    });
  } finally {
    child.kill();
    await new Promise(resolve => child.exitCode !== null ? resolve() : child.once("exit", resolve));
  }
  assert.match(out, /Backed up to /);
  assert.equal(listBackups(backups).length, 1);
});
