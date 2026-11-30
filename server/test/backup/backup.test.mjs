import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer, rec } from "../helpers.mjs";
import { DatabaseSync } from "node:sqlite";
import { backupDatabase, backupIfDue, listBackups } from "../../backup.mjs";

const day = 24 * 3600_000;
const epochOf = db => db.prepare("SELECT value FROM meta WHERE key = 'epoch'").get().value;

/** A server with one account and two records; `t.after` closes it. */
async function seeded(t) {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  const r = await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("t1", 10, { title: "Buy tile" }), rec("t2", 11, { title: "Call Dana" })] }, token);
  return { s, token, epoch: r.body.epoch, backups: path.join(s.dir, "backups") };
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-backup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Starts a server on a copy of `snapshot`, so the snapshot itself is never opened for writing. */
async function restore(t, snapshot) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-restored-"));
  const copy = path.join(dir, "horizon.db");
  fs.copyFileSync(snapshot, copy);
  const restored = await startServer({ dbPath: copy });
  t.after(async () => {
    await restored.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const pull = await restored.call("POST", "/api/sync", { cursor: 0, changes: [] }, await restored.login());
  return pull.body;
}

test("a snapshot restored into a fresh server serves the same account and records", async t => {
  const { s, backups } = await seeded(t);
  const file = backupDatabase(s.app.db, backups);
  assert.ok(fs.existsSync(file));
  const pulled = await restore(t, file);
  assert.deepEqual(pulled.changes.map(c => c.data.title), ["Buy tile", "Call Dana"]);
});

test("snapshots are not affected by writes made after they were taken", async t => {
  const { s, token, backups } = await seeded(t);
  const file = backupDatabase(s.app.db, backups);
  await s.call("POST", "/api/sync", { cursor: 2, changes: [rec("t3", 12, { title: "After backup" })] }, token);
  const pulled = await restore(t, file);
  assert.deepEqual(pulled.changes.map(c => c.id), ["t1", "t2"]);
});

test("rotation keeps only the newest snapshots", async t => {
  const { s, backups } = await seeded(t);
  const made = [];
  for (let i = 0; i < 5; i++) made.push(backupDatabase(s.app.db, backups, { keep: 3, now: new Date(Date.UTC(2026, 10, 1 + i, 3)) }));
  assert.deepEqual(listBackups(backups).map(b => b.file), made.slice(2).reverse());
});

test("two snapshots in the same millisecond get distinct names, both kept", async t => {
  const { s, backups } = await seeded(t);
  const now = new Date(Date.UTC(2026, 10, 2, 9, 0, 0, 999));
  const a = backupDatabase(s.app.db, backups, { now });
  const b = backupDatabase(s.app.db, backups, { now });
  assert.equal(path.basename(a), "horizon-20261102-090000-999.db");
  assert.equal(path.basename(b), "horizon-20261102-090001-000.db");
  assert.ok(fs.existsSync(a) && fs.existsSync(b));
});

test("listBackups ignores other files and reads the milliseconds in the name", async t => {
  const { s, backups } = await seeded(t);
  fs.mkdirSync(backups, { recursive: true });
  for (const name of ["horizon-20261102-090000-007.db", "horizon-20261102-090000-123.db", "notes.txt",
    "horizon-20261102-090000.db", "horizon-20261102-090000-123.db-wal", "horizon-20261102-090000-123.db.tmp", "xhorizon-20261102-090000-123.db"])
    fs.writeFileSync(path.join(backups, name), "");
  assert.deepEqual(listBackups(backups).map(b => [path.basename(b.file), b.time]), [
    ["horizon-20261102-090000-123.db", Date.UTC(2026, 10, 2, 9, 0, 0, 123)],
    ["horizon-20261102-090000-007.db", Date.UTC(2026, 10, 2, 9, 0, 0, 7)],
  ]);
  assert.deepEqual(listBackups(path.join(s.dir, "missing")), []);
});

test("scheduled backups run once the interval has passed, and not before", async t => {
  const { s, backups } = await seeded(t);
  const t0 = new Date(Date.UTC(2026, 10, 2, 9));
  const at = ms => new Date(t0.getTime() + ms);
  assert.ok(backupIfDue(s.app.db, backups, { intervalMs: day, now: t0 }), "first run always backs up");
  assert.equal(backupIfDue(s.app.db, backups, { intervalMs: day, now: at(day - 1) }), null);
  assert.equal(path.basename(backupIfDue(s.app.db, backups, { intervalMs: day, now: at(day) })), "horizon-20261103-090000-000.db");
  assert.equal(listBackups(backups).length, 2);
});

test("a snapshot dated in the future (clock was ahead) does not stop scheduled backups", async t => {
  const { s, backups } = await seeded(t);
  backupDatabase(s.app.db, backups, { now: new Date(Date.UTC(2027, 0, 1)) });
  const now = new Date(Date.UTC(2026, 10, 2));
  const file = backupIfDue(s.app.db, backups, { intervalMs: day, now });
  assert.ok(file && fs.existsSync(file));
  assert.equal(backupIfDue(s.app.db, backups, { intervalMs: day, now: new Date(now.getTime() + 1000) }), null);
});

test("a snapshot gets its own epoch; the live database keeps its own", async t => {
  const { s, token, epoch, backups } = await seeded(t);
  assert.equal(epochOf(s.app.db), epoch);
  const file = backupDatabase(s.app.db, backups);
  const snap = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(typeof epochOf(snap), "string");
    assert.notEqual(epochOf(snap), epoch);
  } finally {
    snap.close();
  }
  assert.equal(epochOf(s.app.db), epoch);
  const r = await s.call("POST", "/api/sync", { epoch, cursor: 2, changes: [] }, token);
  assert.deepEqual([r.body.epoch, r.body.reset], [epoch, false]);
});

test("a keep that isn't a whole number of at least 1 is refused before anything is written", async t => {
  const { s, backups } = await seeded(t);
  for (const keep of [NaN, 0, 2.5]) assert.throws(() => backupDatabase(s.app.db, backups, { keep }), RangeError);
  assert.equal(fs.existsSync(backups) ? fs.readdirSync(backups).length : 0, 0);
});

test("a snapshot that can't be marked is not left behind under a snapshot name", async t => {
  const dir = tmpDir(t);
  // A meta table that refuses the new epoch makes marking fail after VACUUM INTO has written the copy.
  const odd = new DatabaseSync(path.join(dir, "odd.db"));
  const backups = path.join(dir, "backups");
  try {
    odd.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL CHECK (length(value) < 5))");
    assert.throws(() => backupDatabase(odd, backups));
  } finally {
    odd.close();
  }
  assert.deepEqual(fs.readdirSync(backups), []);
});
