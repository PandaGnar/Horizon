import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer, rec } from "../helpers.mjs";
import { backupDatabase } from "../../backup.mjs";

const ids = (prefix, n) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

/** Live server with 10 records (seq 1..10), a snapshot taken at seq 5, and the live epoch. */
async function setup(t) {
  const live = await startServer();
  t.after(() => live.close());
  const token = await live.signup();
  const { epoch } = (await live.call("POST", "/api/sync", { cursor: 0, changes: ids("old", 5).map(id => rec(id, 1)) }, token)).body;
  const snapshot = backupDatabase(live.app.db, path.join(live.dir, "backups"));
  const after = await live.call("POST", "/api/sync", { cursor: 5, changes: ids("lost", 5).map(id => rec(id, 2)) }, token);
  assert.equal(after.body.cursor, 10);
  return { snapshot, epoch };
}

/** A server on a copy of the snapshot, as an operator would restore it. */
async function restoredFrom(t, snapshot) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-restored-"));
  fs.copyFileSync(snapshot, path.join(dir, "horizon.db"));
  const s = await startServer({ dbPath: path.join(dir, "horizon.db") });
  t.after(async () => {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { s, token: await s.login() };
}

// Intended: after the server is restored to an older snapshot, a device whose cursor is past the
// restored data must be told to reset (re-upload) on its next sync, even when it pushes edits in that sync.
// Was: the server applied those edits first, which pushed `seq` up to the stale cursor, so `cursor > seq`
// was false and no reset was sent; the records the restore lost were never re-uploaded.
test("a device that pushes edits on its first sync after a restore is still told to reset", async t => {
  const { s, token } = await restoredFrom(t, (await setup(t)).snapshot);
  const r = await s.call("POST", "/api/sync", { cursor: 10, changes: ids("new", 5).map(id => rec(id, 3)) }, token);
  assert.equal(r.status, 200);
  assert.equal(r.body.reset, true, "restored server (seq 5) must detect a client cursor of 10 as ahead");
  assert.deepEqual(r.body.changes.map(c => c.id).sort(), [...ids("old", 5), ...ids("new", 5)].sort(), "a reset restarts from 0");
});

// The test above also passes on a restored snapshot through its epoch alone; this one pins the order on a
// database that was never restored: the reset is decided before this request's changes move seq.
test("a cursor past seq is reset even when the same request's changes would move seq past it", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  const r = await s.call("POST", "/api/sync", { cursor: 3, changes: ids("n", 5).map(id => rec(id, 1)) }, token);
  assert.equal(r.body.reset, true);
  assert.deepEqual(r.body.changes.map(c => c.id), ids("n", 5));
});

// Intended: a device must eventually receive every record on the server. After a restore to seq 5,
// another device writes 5 records (seq 6..10). Was: the first device, still holding cursor 10, synced,
// the server saw cursor == seq and sent no reset and no changes, so it never received the other device's records.
// Only the epoch can tell these cursors apart; a client from before epochs is out of reach here (see restore.test.mjs).
test("a device with a pre-restore cursor does not permanently miss records written after the restore", async t => {
  const { snapshot, epoch } = await setup(t);
  const { s, token } = await restoredFrom(t, snapshot);
  await s.call("POST", "/api/sync", { cursor: 5, changes: ids("fromB", 5).map(id => rec(id, 4)) }, await s.login());
  const r = await s.call("POST", "/api/sync", { epoch, cursor: 10, changes: [] }, token);
  const received = r.body.reset ? "reset" : r.body.changes.map(c => c.id).sort().join(",");
  assert.ok(received === "reset" || received === ids("fromB", 5).sort().join(","),
    `device A should get a reset or B's records, got ${JSON.stringify(received)}`);
});
