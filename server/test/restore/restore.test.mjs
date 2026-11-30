import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer, rec } from "../helpers.mjs";
import { backupDatabase } from "../../backup.mjs";

const ids = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

/** A database path that outlives the servers started on it, so a restore can replace the file in place. */
function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-restore-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "horizon.db");
}

/** What an operator does: with the server stopped, copy a file over the database and drop the WAL leftovers. */
function restoreFile(from, dbPath) {
  fs.copyFileSync(from, dbPath);
  for (const ext of ["-wal", "-shm"]) fs.rmSync(dbPath + ext, { force: true });
}

/** A plain copy of a live database (file-system snapshot, rsync, VM rollback), not a `backupDatabase` snapshot. */
function copyLive(s, to) {
  s.app.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  fs.copyFileSync(s.dbPath, to);
}

async function serverWithRecords(dbPath, n) {
  const s = await startServer({ dbPath });
  const token = await s.signup();
  const r = await s.call("POST", "/api/sync", { cursor: 0, changes: ids("old", n).map(id => rec(id, 1)) }, token);
  return { s, token, epoch: r.body.epoch };
}

test("a cursor past this database's seq is reset even when the epoch matches (plain file copy)", async t => {
  const dbPath = home(t);
  const { s, epoch } = await serverWithRecords(dbPath, 5);
  const copy = dbPath + ".copy";
  copyLive(s, copy);
  await s.close();

  const restored = await startServer({ dbPath: copy });
  try {
    const r = await restored.call("POST", "/api/sync", { epoch, cursor: 50, changes: [] }, await restored.login());
    assert.equal(r.body.reset, true);
    assert.deepEqual(r.body.changes.map(c => c.id), ids("old", 5));
  } finally {
    await restored.close();
  }
});

test("a plain file copy restored over the database starts a new epoch, so a device that was ahead is reset", async t => {
  const dbPath = home(t);
  const { s, token, epoch } = await serverWithRecords(dbPath, 5);
  const copy = dbPath + ".copy";
  copyLive(s, copy);
  const later = await s.call("POST", "/api/sync", { epoch, cursor: 5, changes: ids("lost", 5).map(id => rec(id, 2)) }, token);
  assert.equal(later.body.cursor, 10);
  await s.close();

  restoreFile(copy, dbPath);
  const restored = await startServer({ dbPath });
  try {
    // Another device writes first, so seq catches up with the stale cursor of 10.
    await restored.call("POST", "/api/sync", { cursor: 5, changes: ids("fromB", 5).map(id => rec(id, 4)) }, await restored.login());
    const r = await restored.call("POST", "/api/sync", { epoch, cursor: 10, changes: [] }, await restored.login());
    assert.notEqual(r.body.epoch, epoch);
    assert.equal(r.body.reset, true);
    assert.deepEqual(r.body.changes.map(c => c.id).sort(), [...ids("old", 5), ...ids("fromB", 5)].sort());
  } finally {
    await restored.close();
  }
});

test("restoring the same snapshot a second time is detected, even after seq catches up", async t => {
  const dbPath = home(t);
  const { s } = await serverWithRecords(dbPath, 5);
  const snap = backupDatabase(s.app.db, path.join(path.dirname(dbPath), "backups"));
  await s.close();

  restoreFile(snap, dbPath);
  let first = await startServer({ dbPath });
  const r1 = await first.call("POST", "/api/sync", { cursor: 0, changes: ids("r", 5).map(id => rec(id, 9)) }, await first.login());
  assert.equal(r1.body.cursor, 10);
  await first.close();

  restoreFile(snap, dbPath);
  const second = await startServer({ dbPath });
  try {
    await second.call("POST", "/api/sync", { cursor: 5, changes: ids("fromB", 5).map(id => rec(id, 4)) }, await second.login());
    const r = await second.call("POST", "/api/sync", { epoch: r1.body.epoch, cursor: 10, changes: [] }, await second.login());
    assert.notEqual(r.body.epoch, r1.body.epoch);
    assert.equal(r.body.reset, true);
  } finally {
    await second.close();
  }
});

test("restarting the server without a restore keeps the epoch and the cursor", async t => {
  const dbPath = home(t);
  const { s, token, epoch } = await serverWithRecords(dbPath, 5);
  await s.call("POST", "/api/sync", { epoch, cursor: 5, changes: [rec("more", 2)] }, token);
  await s.close();

  const again = await startServer({ dbPath });
  try {
    const r = await again.call("POST", "/api/sync", { epoch, cursor: 6, changes: [rec("after", 3)] }, await again.login());
    assert.equal(r.body.epoch, epoch);
    assert.equal(r.body.reset, false);
    assert.deepEqual(r.body.changes.map(c => c.id), ["after"]);
  } finally {
    await again.close();
  }
});

test("a client from before epochs is not reset on every sync once a restored database moves past the snapshot", async t => {
  const dbPath = home(t);
  const { s } = await serverWithRecords(dbPath, 5);
  const snap = backupDatabase(s.app.db, path.join(path.dirname(dbPath), "backups"));
  await s.close();

  restoreFile(snap, dbPath);
  const restored = await startServer({ dbPath });
  try {
    const token = await restored.login();
    const first = await restored.call("POST", "/api/sync", { cursor: 0, changes: [rec("n1", 5)] }, token);
    assert.equal(first.body.reset, false);
    assert.equal(first.body.cursor, 6);
    const resets = [];
    for (let i = 0; i < 3; i++) resets.push((await restored.call("POST", "/api/sync", { cursor: 6, changes: [] }, token)).body.reset);
    assert.deepEqual(resets, [false, false, false]);
  } finally {
    await restored.close();
  }
});

test("a client from before epochs with a cursor past a restored snapshot is reset once, then syncs normally", async t => {
  const dbPath = home(t);
  const { s, token: liveToken } = await serverWithRecords(dbPath, 5);
  const snap = backupDatabase(s.app.db, path.join(path.dirname(dbPath), "backups"));
  await s.call("POST", "/api/sync", { cursor: 5, changes: ids("lost", 5).map(id => rec(id, 2)) }, liveToken);
  await s.close();

  restoreFile(snap, dbPath);
  const restored = await startServer({ dbPath });
  try {
    const token = await restored.login();
    const r = await restored.call("POST", "/api/sync", { cursor: 10, changes: ids("lost", 5).map(id => rec(id, 2)) }, token);
    assert.equal(r.body.reset, true);
    assert.equal(r.body.cursor, 10);
    const next = await restored.call("POST", "/api/sync", { cursor: r.body.cursor, changes: [] }, token);
    assert.equal(next.body.reset, false);
  } finally {
    await restored.close();
  }
});
