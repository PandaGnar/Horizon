import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createApp } from "../../app.mjs";
import { backupDatabase } from "../../backup.mjs";
import { startServer } from "../helpers.mjs";

// Severity: LOW.
// Attack: a token leaks. The owner signs out on that device (POST /api/logout deletes the session) and believes the
// token is revoked. But snapshots copy the sessions table. If the operator later restores a snapshot taken before
// that sign-out (README, "Restoring a server snapshot"), the deleted session row comes back.
// Impact: the revoked token silently works again, with full read and write access to the account.
// Intended: snapshots don't carry live sessions (clear the sessions table in markSnapshot), or a restored database
// invalidates sessions created before the restore. Devices then sign in again after a restore.
test("restoring a snapshot doesn't bring back a session that was signed out", async t => {
  const s = await startServer();
  let app2;
  t.after(async () => {
    if (app2) {
      await new Promise(r => app2.server.close(r));
      app2.close();
    }
    fs.rmSync(s.dir, { recursive: true, force: true });
  });
  const token = await s.signup();
  const snapshot = backupDatabase(s.app.db, path.join(s.dir, "backups"));
  assert.equal((await s.call("POST", "/api/logout", {}, token)).status, 200);
  assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 401);

  // README restore procedure: stop the server, copy the snapshot over the database, drop -wal/-shm, keep .history.
  await new Promise(r => s.app.server.close(r));
  s.app.close();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(s.dbPath + suffix, { force: true });
  fs.copyFileSync(snapshot, s.dbPath);
  app2 = createApp({ dbPath: s.dbPath });
  await new Promise(r => app2.server.listen(0, "127.0.0.1", r));
  const r = await fetch(`http://127.0.0.1:${app2.server.address().port}/api/me`, { headers: { authorization: `Bearer ${token}` } });
  await r.text();
  assert.equal(r.status, 401);
});

// Severity: HARDENING. POSIX only: skipped on Windows, where files inherit the profile folder's ACL.
// Attack: another local user on a shared Linux or macOS host reads data/horizon.db or data/backups/*.db. SQLite
// creates them 0644 (with the usual umask 022), and mkdirSync leaves data/ world-readable.
// Impact: every account's tasks and scrypt password hashes (open to offline cracking), from the live database and
// every snapshot.
// Intended: the database, its .history file and snapshots are created owner-only (0600 files, 0700 directories).
test("the database, its history file and snapshots are readable only by their owner",
  { skip: process.platform === "win32" && "file modes don't apply on Windows" }, async t => {
    const s = await startServer();
    t.after(() => s.close());
    const backups = path.join(s.dir, "backups");
    const snapshot = backupDatabase(s.app.db, backups);
    for (const file of [s.dbPath, `${s.dbPath}.history`, snapshot, backups])
      assert.equal(fs.statSync(file).mode & 0o077, 0, `${file} is mode ${(fs.statSync(file).mode & 0o777).toString(8)}`);
  });
