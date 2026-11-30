import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer, rec } from "../helpers.mjs";

const ids = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

// Each server is closed once the test ends, even if an assertion fails while it is still running.
const closer = s => () => s.close();

function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r2-epoch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "horizon.db");
}

/** With the server stopped, copy a file over the database and drop the WAL leftovers (README's procedure). */
function restoreFile(from, dbPath) {
  fs.copyFileSync(from, dbPath);
  for (const ext of ["-wal", "-shm"]) fs.rmSync(dbPath + ext, { force: true });
}

// Intended: an epoch, once abandoned because its history forked, is never served again; README promises restore
// detection for plain file copies "including restoring the same snapshot twice", as long as horizon.db.history stays.
// Actual: checkHistory only acts when the history file's epoch EQUALS the database's. The first restore of plain copy C
// (epoch E1) is detected and moved to E2, but C on disk still says E1. Restoring C again finds history epoch E2 != E1,
// so nothing is detected and the stale epoch E1 is revived. A device that has been offline since before the first
// restore ({epoch: E1, cursor: 10}) then matches the epoch, and once another device brings seq back to 10 it gets
// neither a reset nor the other device's records, and never re-uploads the 5 records the restore lost.
// (The same happens with a backupDatabase snapshot restored a third time.)
test("restoring the same plain copy twice does not revive the abandoned epoch", async t => {
  const dbPath = home(t);
  let s = await startServer({ dbPath });
  t.after(closer(s));
  const tokenA = await s.signup();
  const e1 = (await s.call("POST", "/api/sync", { cursor: 0, changes: ids("old", 5).map(id => rec(id, 1)) }, tokenA)).body.epoch;
  s.app.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const copy = dbPath + ".copy";
  fs.copyFileSync(dbPath, copy);
  // Device A writes 5 more and then goes offline holding {E1, cursor 10}.
  const a1 = await s.call("POST", "/api/sync", { epoch: e1, cursor: 5, changes: ids("lost", 5).map(id => rec(id, 2)) }, tokenA);
  assert.equal(a1.body.cursor, 10);
  await s.close();

  // First restore: detected, a new epoch.
  restoreFile(copy, dbPath);
  s = await startServer({ dbPath });
  t.after(closer(s));
  const b = await s.call("POST", "/api/sync", { cursor: 0, changes: ids("b", 5).map(id => rec(id, 3)) }, await s.login());
  assert.notEqual(b.body.epoch, e1, "first restore is detected");
  await s.close();

  // Second restore of the same copy.
  restoreFile(copy, dbPath);
  s = await startServer({ dbPath });
  t.after(closer(s));
  try {
    const token = await s.login();
    // Device B syncs first: its epoch doesn't match, so it is reset, and its re-upload brings seq to 10.
    await s.call("POST", "/api/sync", { epoch: b.body.epoch, cursor: b.body.cursor, changes: ids("b", 5).map(id => rec(id, 3)) }, token);
    const a = await s.call("POST", "/api/sync", { epoch: e1, cursor: 10, changes: [] }, token);
    assert.notEqual(a.body.epoch, e1, "the abandoned epoch E1 must not be served again");
    assert.equal(a.body.reset, true, "device A (offline since before the first restore) must be told to re-upload");
  } finally {
    await s.close();
  }
});
