import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { openDatabase } from "../../app.mjs";
import { startServer, rec } from "../helpers.mjs";

function tmpDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-db-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "horizon.db");
}
const epochOf = db => db.prepare("SELECT value FROM meta WHERE key = 'epoch'").get().value;

test("opening a database another connection is writing to does not fail (e.g. `backup` beside the server)", t => {
  const p = tmpDb(t);
  openDatabase(p).close();
  const server = new DatabaseSync(p);
  server.exec("BEGIN IMMEDIATE");
  try {
    const db = openDatabase(p);
    db.close();
  } finally {
    server.exec("ROLLBACK");
    server.close();
  }
});

test("reopening a database keeps its epoch", t => {
  const p = tmpDb(t);
  const db = openDatabase(p);
  const epoch = epochOf(db);
  db.close();
  const again = openDatabase(p);
  try {
    assert.equal(epochOf(again), epoch);
  } finally {
    again.close();
  }
});

test("a file that isn't a database is refused, and the handle is closed", t => {
  const p = tmpDb(t);
  fs.writeFileSync(p, "not a database ".repeat(100));
  assert.throws(() => openDatabase(p));
  fs.rmSync(p); // fails on Windows while a handle is still open
});

test("a database from before device ids migrates, keeps its records, and syncs", async t => {
  const p = tmpDb(t);
  const old = new DatabaseSync(p);
  old.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, pw_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL, last_used INTEGER NOT NULL);
    CREATE TABLE records (user_id TEXT NOT NULL, id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (user_id, id));
    CREATE TABLE counters (user_id TEXT PRIMARY KEY, seq INTEGER NOT NULL);
    INSERT INTO users VALUES ('u', 'a@example.com', 'scrypt$x$y', 1);
    INSERT INTO records VALUES ('u', 'r1', 'task', '{"title":"t"}', 0, 5, 1);
    INSERT INTO counters VALUES ('u', 1);
  `);
  // Dated now: sessions expire (90 idle days, a year in all), and this test is about the migration.
  old.prepare("INSERT INTO sessions VALUES (?, 'u', ?, ?)").run(crypto.createHash("sha256").update("tok").digest("hex"), Date.now(), Date.now());
  old.close();

  const s = await startServer({ dbPath: p });
  try {
    const pull = await s.call("POST", "/api/sync", { cursor: 0, changes: [] }, "tok");
    assert.deepEqual(pull.body.changes.map(c => [c.id, c.device]), [["r1", ""]]);
    // An equal timestamp from a device beats the legacy row, which has no device.
    const r = await s.call("POST", "/api/sync", { epoch: pull.body.epoch, cursor: 1, changes: [rec("r1", 5, { title: "new" }, { device: "d" })] }, "tok");
    assert.equal(r.body.reset, false);
    assert.deepEqual(r.body.changes.map(c => c.data.title), ["new"]);
  } finally {
    await s.close();
  }
});
