// Re-test: restore detection (epoch + <db>.history) and what a restore brings back.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer, rec } from "../helpers.mjs";

function tempDir(t) {
  fs.mkdirSync(path.join(os.tmpdir(), "sec2"), { recursive: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sec2", "r-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const restore = (from, dbPath) => {
  fs.copyFileSync(from, dbPath);
  for (const ext of ["-wal", "-shm"]) fs.rmSync(dbPath + ext, { force: true });
};

// Severity: MEDIUM.
// Attack: a token leaks; the owner presses "Sign out everywhere" (or changes the password) and does nothing else that
// writes a record. Later the database is restored from a plain file copy taken before that (README step 2, keeping
// horizon.db.history). Detection only compares the epoch and the number of *record* writes; session deletions and
// password changes aren't counted, so this copy looks identical to the live history.
// Impact: the revoked token works again (and so does the old password), silently.
// Intended: every restore is detected: count session/password changes as writes (or record a generation number that
// any write bumps), so the restored copy is seen to be behind and all sessions are dropped.
test("a restored copy doesn't bring back a session ended by 'sign out everywhere'", async t => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, "horizon.db");
  let s = await startServer({ dbPath });
  const stolen = await s.signup();
  await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("a", 1)] }, stolen);
  s.app.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  fs.copyFileSync(dbPath, dbPath + ".copy");
  const owner = await s.login();
  assert.equal((await s.call("POST", "/api/logout-all", {}, owner)).status, 200);
  await s.close();

  restore(dbPath + ".copy", dbPath);
  s = await startServer({ dbPath });
  try {
    assert.equal((await s.call("GET", "/api/me", undefined, stolen)).status, 401, "the revoked token works again");
  } finally {
    await s.close();
  }
});

// Severity: LOW-MEDIUM (data integrity).
// Attack/mistake: the data folder is restored as a whole from a file-level backup (File History, Time Machine, a
// synced folder), so horizon.db and horizon.db.history come back *together*, both from the same moment. They agree
// with each other, so no new epoch is made, yet the history clients synced against is gone.
// Impact: a device that synced past the restored point keeps its cursor; once another device pushes the server's seq
// back past that cursor, the first device silently misses those new records, and never re-uploads what the restore
// lost (its cursor was not reset).
// Intended: the history check can't be rolled back with the database: e.g. also keep the epoch/write count outside the
// data folder, or have the client send a hash/count of what it has seen so the server can tell its history forked.
test("restoring horizon.db together with its matching .history still starts a new epoch", async t => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, "horizon.db");
  let s = await startServer({ dbPath });
  const token = await s.signup();
  const first = await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("a", 1)] }, token);
  s.app.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  fs.copyFileSync(dbPath, dbPath + ".copy");
  fs.copyFileSync(dbPath + ".history", dbPath + ".history.copy");
  const later = await s.call("POST", "/api/sync", { epoch: first.body.epoch, cursor: 1, changes: [rec("b", 2), rec("c", 3)] }, token);
  assert.equal(later.body.cursor, 3);
  await s.close();

  restore(dbPath + ".copy", dbPath);
  fs.copyFileSync(dbPath + ".history.copy", dbPath + ".history");
  s = await startServer({ dbPath });
  try {
    const probe = await s.call("POST", "/api/sync", { epoch: first.body.epoch, cursor: 0, changes: [] }, token);
    assert.notEqual(probe.body.epoch, first.body.epoch, "the restored history kept the old epoch; cursors from after the copy are trusted");
  } finally {
    await s.close();
  }
});
