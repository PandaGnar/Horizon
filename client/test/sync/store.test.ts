import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
// @ts-ignore -- plain JS test helper shared with the server tests
import { startServer } from "../../../server/test/helpers.mjs";
// @ts-ignore
import { backupDatabase } from "../../../server/backup.mjs";
import { Store, memoryPersistence, isNewer, type Persistence } from "../../src/store.ts";
import type { Rec } from "../../src/types.ts";

type Server = Awaited<ReturnType<typeof startServer>>;
type Title = { title: string };

const rec = (updatedAt: number, device?: string): Rec => ({ id: "x", type: "task", data: {}, deleted: false, updatedAt, device });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function store(s: Server, token: string, opts: { now?: () => number; persistence?: Persistence } = {}) {
  return new Store({ token, baseUrl: s.base, persistence: opts.persistence ?? memoryPersistence(), autoSync: false, now: opts.now });
}
const titles = (st: Store) => [...st.records.values()].filter(r => !r.deleted).map(r => (r.data as Title).title).sort();

/** Runs `fn` and returns the body of every sync request the client sent meanwhile. */
async function syncRequests(fn: () => Promise<void>) {
  const bodies: { epoch?: unknown; cursor: number; changes: Rec[] }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/api/sync") && typeof init?.body === "string") bodies.push(JSON.parse(init.body));
    return real(input, init);
  }) as typeof fetch;
  try { await fn(); } finally { globalThis.fetch = real; }
  return bodies;
}

test("isNewer orders by timestamp, then device id; the same write is not newer than itself", () => {
  assert.ok(isNewer(rec(2, "a"), rec(1, "z")));
  assert.ok(isNewer(rec(1, "b"), rec(1, "a")));
  assert.ok(!isNewer(rec(1, "a"), rec(1, "b")));
  assert.ok(!isNewer(rec(1, "a"), rec(1, "a")));
  assert.ok(isNewer(rec(1, "a"), rec(1)), "records from before device ids lose ties");
});

test("ids are still made where crypto.randomUUID is missing (pages served over plain HTTP)", () => {
  const own = Object.getOwnPropertyDescriptor(crypto, "randomUUID");
  Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true, writable: true });
  try {
    const st = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
    const a = st.create("task", { title: "a" }), b = st.create("task", { title: "b" });
    assert.match(a, UUID);
    assert.match(b, UUID);
    assert.notEqual(a, b);
    assert.match(st.records.get(a)!.device!, UUID);
  } finally {
    if (own) Object.defineProperty(crypto, "randomUUID", own);
    else Reflect.deleteProperty(crypto, "randomUUID");
  }
});

describe("local storage and sync metadata", () => {
  let s: Server;
  before(async () => { s = await startServer({ allowSignup: true }); });
  after(() => s.close());

  test("two tabs sharing one storage still converge when their edits get the same timestamp", async ctx => {
    // A frozen clock on the server and both tabs: no clock correction, so the two edits really tie (see below).
    const clock = () => 1_793_000_000_000;
    const s: Server = await startServer({ allowSignup: true, now: clock });
    ctx.after(() => s.close());
    const t = await s.signup("tabs@example.com");
    const disk = memoryPersistence();
    const a = store(s, t, { persistence: disk, now: clock });
    await a.open();
    const id = a.create("task", { title: "original" });
    await a.sync();
    await new Promise(r => setTimeout(r, 0));
    const b = store(s, t, { persistence: disk, now: clock }); // a second tab: same storage, same moment
    await b.open();
    await b.sync();

    a.update<Title>(id, { title: "tab A" });
    b.update<Title>(id, { title: "tab B" });
    assert.equal(a.get(id)!.updatedAt, b.get(id)!.updatedAt, "the two edits must tie for this test to mean anything");
    await a.sync(); await b.sync(); await a.sync(); await b.sync();

    assert.equal(a.status.pending, 0);
    assert.equal(b.status.pending, 0);
    assert.equal((a.get<Title>(id)!.data).title, (b.get<Title>(id)!.data).title);
  });

  test("the server's epoch is saved, reloaded after a restart and sent with the next sync", async () => {
    const t = await s.signup("epoch@example.com");
    const disk = memoryPersistence();
    const first = store(s, t, { persistence: disk });
    await first.open();
    const id = first.create("task", { title: "hello" });
    await first.sync();
    first.close();
    const served = await s.call("POST", "/api/sync", { cursor: 0, changes: [] }, t);
    assert.equal(disk.snapshot().epoch, served.body.epoch);

    const second = store(s, t, { persistence: disk });
    await second.open();
    second.update<Title>(id, { title: "again" });
    const sent = await syncRequests(() => second.sync());
    assert.ok(sent.length > 0);
    for (const body of sent) assert.equal(body.epoch, served.body.epoch);
    assert.deepEqual(sent[0].changes.map(c => (c.data as Title).title), ["again"], "only the edit is sent: no re-upload");

    assert.equal(second.status.pending, 0);
    const held = await s.call("POST", "/api/sync", { cursor: 0, changes: [] }, t);
    assert.deepEqual(held.body.changes.map((c: Rec) => (c.data as Title).title), ["again"]);
  });

  test("records pulled from the server are kept on this device and survive a restart", async () => {
    const t = await s.signup("pulled@example.com");
    const a = store(s, t);
    a.create("task", { title: "from A" });
    await a.sync();

    const disk = memoryPersistence();
    const b = store(s, t, { persistence: disk });
    await b.open();
    await b.sync();
    b.close();

    const again = store(s, t, { persistence: disk });
    await again.open(); // no sync: only what this device stored
    assert.deepEqual(titles(again), ["from A"]);
    assert.equal(again.status.pending, 0);
  });

  test("an edit made after a restart beats what was loaded, even if this device's clock is behind", async ctx => {
    // As in two-devices.test.ts: A stamps before learning the server's (frozen) clock, 10 minutes ahead of it, so B is
    // behind A's stamp even after its clock is corrected; and after the restart B hasn't synced, so it isn't corrected.
    const SERVER = 1_793_000_000_000;
    const s: Server = await startServer({ allowSignup: true, now: () => SERVER });
    ctx.after(() => s.close());
    const t = await s.signup("tick@example.com");
    const a = store(s, t, { now: () => SERVER + 10 * 60_000 });
    const id = a.create("task", { title: "from A" });
    assert.ok(a.get(id)!.updatedAt > SERVER);
    await a.sync();

    const disk = memoryPersistence();
    const b = store(s, t, { persistence: disk, now: () => SERVER - 3_600_000 }); // an hour behind the server
    await b.open();
    await b.sync();
    b.close();

    const again = store(s, t, { persistence: disk, now: () => SERVER - 3_600_000 });
    await again.open();
    again.update<Title>(id, { title: "edited after restart" });
    await again.sync();
    await a.sync();
    assert.equal(a.get<Title>(id)!.data.title, "edited after restart");
    assert.equal(again.get<Title>(id)!.data.title, "edited after restart");
  });
});

test("a pull larger than one page arrives in full", async () => {
  const s: Server = await startServer({ allowSignup: true, pageSize: 3 });
  try {
    const t = await s.signup("pages@example.com");
    const a = store(s, t);
    const all = ["1", "2", "3", "4", "5", "6", "7"];
    for (const title of all) a.create("task", { title });
    await a.sync();
    const b = store(s, t);
    await b.sync();
    assert.deepEqual(titles(b), all);
    assert.deepEqual(titles(a), all);
    assert.equal(b.status.pending, 0);
  } finally {
    await s.close();
  }
});

describe("a server restored or replaced", () => {
  test("a device notices a restored snapshot by its epoch, re-uploads what the server lost, and adopts the new epoch", async () => {
    const s: Server = await startServer({ allowSignup: true });
    const token = await s.signup("restore@example.com");
    const disk = memoryPersistence();
    const a = store(s, token, { persistence: disk });
    await a.open();
    a.create("task", { title: "before snapshot" });
    await a.sync();
    const oldEpoch = disk.snapshot().epoch;
    const snapshot = backupDatabase(s.app.db, path.join(s.dir, "backups"));
    const kept = path.join(path.dirname(s.dir), `horizon-restore-${process.pid}-${Date.now()}.db`);
    fs.copyFileSync(snapshot, kept);
    a.create("task", { title: "after snapshot" });
    await a.sync();
    a.close();
    await s.close();

    const restored: Server = await startServer({ dbPath: kept });
    try {
      const token = await restored.login("restore@example.com"); // restoring revokes every session: sign in again
      const again = store(restored, token, { persistence: disk }); // same device, now talking to the restored server
      await again.open();
      await again.sync();
      assert.equal(again.status.pending, 0);
      const served = await restored.call("POST", "/api/sync", { cursor: 0, changes: [] }, token);
      assert.notEqual(served.body.epoch, oldEpoch);
      assert.equal(disk.snapshot().epoch, served.body.epoch);

      const fresh = store(restored, token);
      await fresh.sync();
      assert.deepEqual(titles(fresh), ["after snapshot", "before snapshot"]);
    } finally {
      await restored.close();
      for (const ext of ["", "-wal", "-shm", ".history"]) fs.rmSync(kept + ext, { force: true });
    }
  });

  // Here the cursor can't give it away: another device pushed the new database past this device's old cursor,
  // and the database was never a snapshot. Only the epoch tells this device its cursor means nothing here.
  test("a replaced database is noticed even after another device has pushed past this device's cursor", async () => {
    const s1: Server = await startServer({ allowSignup: true });
    const disk = memoryPersistence();
    const a = store(s1, await s1.signup("replaced@example.com"), { persistence: disk });
    await a.open();
    a.create("task", { title: "mine" });
    await a.sync();
    a.close();
    await s1.close();

    const s2: Server = await startServer({ allowSignup: true });
    try {
      const t2 = await s2.signup("replaced@example.com");
      const b = store(s2, t2);
      for (const title of ["b1", "b2", "b3"]) b.create("task", { title });
      await b.sync();

      const again = store(s2, t2, { persistence: disk });
      await again.open();
      await again.sync();
      await b.sync();
      assert.deepEqual(titles(again), ["b1", "b2", "b3", "mine"]);
      assert.deepEqual(titles(b), ["b1", "b2", "b3", "mine"]);
    } finally {
      await s2.close();
    }
  });
});
