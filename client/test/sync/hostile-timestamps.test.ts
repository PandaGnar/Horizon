// Security: what a device does with timestamps it receives through sync.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore -- plain JS test helper shared with the server tests
import { startServer, rec } from "../../../server/test/helpers.mjs";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { addTask } from "../../src/ops.ts";
import type { TaskData } from "../../src/types.ts";

type Server = Awaited<ReturnType<typeof startServer>>;

function device(base: string, token: string) {
  const store = new Store({ token, baseUrl: base, persistence: memoryPersistence(), autoSync: false });
  return { store, model: () => buildModel(store.records.values()) };
}

describe("hostile timestamps in sync", () => {
  let s: Server;
  before(async () => { s = await startServer({ allowSignup: true }); });
  after(() => s.close());

  // SEVERITY: MEDIUM (silent, permanent loss of edits on every device).
  // Attack: one record with a huge updatedAt (1e300 is finite, so the server accepts it, and SQLite stores it as a
  // REAL) syncs in from a buggy or hostile device, or a compromised server. Every device raises lastTick to it, and
  // from then on tick() returns max(now, lastTick + 1), which no longer increases: 1e300 + 1 === 1e300. Every later
  // write on the device gets the same updatedAt, and the server skips a second write with the same
  // (updatedAt, device) as "the same write retried". The device marks it synced anyway.
  // Impact: after the first edit, further edits of a record in that session never reach the server or other
  // devices, with no error shown. The poison spreads to every device that syncs.
  // Intended: incoming updatedAt is validated (a safe integer, not absurdly far ahead of the local clock) before it
  // moves lastTick, and the server refuses such values, so local ticks stay strictly increasing.
  test("a far-future timestamp from another device doesn't make later edits vanish", async () => {
    const token = await s.signup("future@example.com");
    // The server now refuses such a value, so it's planted in its database, as an old or hostile server would serve it.
    const { id: userId } = s.app.db.prepare("SELECT id FROM users WHERE email = ?").get("future@example.com");
    const poison = rec("poison", 1e300, { title: "from a broken device" });
    s.app.db.prepare("INSERT INTO records (user_id, id, type, data, deleted, updated_at, device, seq) VALUES (?, ?, ?, ?, 0, ?, '', 1)")
      .run(userId, poison.id, poison.type, JSON.stringify(poison.data), poison.updatedAt);
    s.app.db.prepare("INSERT INTO counters (user_id, seq) VALUES (?, 1) ON CONFLICT(user_id) DO UPDATE SET seq = 1").run(userId);

    const a = device(s.base, token);
    await a.store.sync();
    const id = addTask(a.store, a.model(), { title: "first" });
    await a.store.sync();
    a.store.update<TaskData>(id, { title: "second" });
    await a.store.sync();

    const b = device(s.base, token);
    await b.store.sync();
    assert.equal(b.model().tasks.get(id)?.data.title, "second", "the second edit never reached the server");
  });

  // SEVERITY: HIGH (one write permanently breaks sync for the whole account, on every device).
  // Attack: a device (buggy, or anyone holding the token) syncs one record with an integer updatedAt in
  // [2^53, 2^63). The server's check is only Number.isFinite, and SQLite stores it as an INTEGER; reading it back,
  // node:sqlite throws "Value is too large to be represented as a JavaScript number", so that sync and every later
  // sync that pulls the record (any new device, any reset) answers 500. Root cause is server-side; the client
  // also never refuses to send such values.
  // Impact: no device can complete a sync for this account again; new devices can't load any data.
  // Intended: the server rejects updatedAt that isn't a safe integer (Number.isSafeInteger), the client never
  // produces one, and a fresh device can sync.
  test("a 2^53 timestamp from one device doesn't break sync for the account", async () => {
    const token = await s.signup("bigint@example.com");
    await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("poison", 2 ** 53, { title: "from a broken device" })] }, token);
    const fresh = device(s.base, token);
    await fresh.store.sync();
    assert.equal(fresh.store.status.state, "idle", `a new device can't sync: ${fresh.store.status.message}`);
  });

  // SEVERITY: LOW (needs a compromised or hostile server; wedges this device's sync until its storage is cleared).
  // Attack: the sync response carries a change whose updatedAt isn't a number (e.g. "x"). The client applies
  // server changes without validating them: Math.max(lastTick, "x") is NaN, so every later local write gets
  // updatedAt NaN, which JSON turns into null. The server then rejects each sync as malformed, and because the
  // record is stored as-is, lastTick is NaN again after every reload.
  // Impact: no further edit from this device ever syncs.
  // Intended: incoming changes are validated/normalised (finite numeric updatedAt, string id, known type, object
  // data) and malformed ones are ignored, so local timestamps stay finite.
  test("a malformed updatedAt from the server doesn't poison this device's clock", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      epoch: "e", cursor: 1, more: false, reset: false,
      changes: [{ id: "x", type: "task", data: { title: "hostile" }, deleted: false, updatedAt: "x" }],
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
    const a = device("http://hostile.invalid", "token");
    try {
      await a.store.sync();
    } finally {
      globalThis.fetch = realFetch;
    }
    const id = addTask(a.store, a.model(), { title: "mine" });
    const updatedAt = a.store.records.get(id)!.updatedAt;
    assert.ok(Number.isFinite(updatedAt), `local write got updatedAt ${updatedAt}`);
  });
});
