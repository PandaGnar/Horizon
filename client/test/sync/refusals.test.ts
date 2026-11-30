// What sync does with records either side refuses, and how tabs sharing one storage merge their saves.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence, mergeSave, type Persistence, type StoredState } from "../../src/store.ts";
import type { Rec } from "../../src/types.ts";
import { fakeServer as fake, type FakeOptions } from "../support/fake-server.ts";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const fakeServer = (opts: FakeOptions = {}) => fake(opts).install();

const newStore = (persistence: Persistence = memoryPersistence(), now?: () => number) =>
  new Store({ token: "t", baseUrl: "http://fake.invalid", persistence, autoSync: false, now });
const settle = () => new Promise(r => setTimeout(r, 0));

describe("outgoing: records the server refuses", () => {
  test("one refused record is isolated; the rest of its batch still syncs, and it isn't sent again", async () => {
    const server = fakeServer({ refuse: c => (c.data as { title: string }).title === "poison" });
    const a = newStore();
    const ids = ["one", "two", "poison", "three", "four"].map(title => a.create("task", { title }));
    await a.sync();
    assert.equal(a.status.state, "idle", String(a.status.message));
    assert.equal(a.status.pending, 0);
    assert.equal(a.status.rejected, 1);
    assert.equal(a.status.message, "1 item couldn't sync.");
    assert.deepEqual(a.rejectedIds, [ids[2]]);
    assert.equal((a.get(ids[2])!.data as { title: string }).title, "poison", "kept on this device");
    const accepted = new Set(server.storedIds());
    assert.ok(!accepted.has(ids[2]));
    for (const id of [ids[0], ids[1], ids[3], ids[4]]) assert.ok(accepted.has(id));

    const before = server.requests.length;
    await a.sync();
    assert.ok(!server.requests.slice(before).flat().some(c => c.id === ids[2]), "not retried");
  });

  test("a later edit makes a refused record eligible again", async () => {
    let poisoned = true;
    const server = fakeServer({ refuse: c => poisoned && c.id === "x" });
    const a = newStore();
    a.create("task", { title: "bad" }, "x");
    await a.sync();
    assert.equal(a.status.rejected, 1);
    poisoned = false;
    a.update("x", { title: "fixed" });
    assert.equal(a.status.rejected, 0);
    assert.equal(a.status.pending, 1);
    await a.sync();
    assert.equal(a.status.pending, 0);
    assert.equal(a.status.message, null);
    assert.ok(server.requests.at(-1)!.some(c => c.id === "x"));
  });

  test("the refused set is stored: after a reload the record is still held back", async () => {
    const server = fakeServer({ refuse: c => c.id === "x" });
    const disk = memoryPersistence();
    const a = newStore(disk);
    await a.open();
    a.create("task", { title: "bad" }, "x");
    await a.sync();
    a.close();
    assert.deepEqual(disk.snapshot().dirty, []);
    assert.deepEqual(disk.snapshot().rejected!.map(s => s.id), ["x"]);

    const again = newStore(disk);
    await again.open();
    assert.equal(again.status.rejected, 1);
    assert.equal(again.status.pending, 0);
    const before = server.requests.length;
    await again.sync();
    assert.ok(!server.requests.slice(before).flat().some(c => c.id === "x"));
  });

  test("records the server would refuse (bad id, too large) are held back without sending them", async () => {
    const server = fakeServer();
    const a = newStore();
    a.put({ id: "x".repeat(65), type: "task", data: { title: "long id" }, deleted: false });
    a.put({ id: "inbox", type: "task", data: { title: "reserved id" }, deleted: false });
    a.put({ id: "big", type: "task", data: { title: "big", note: "x".repeat(1024 * 1024) }, deleted: false });
    const ok = a.create("task", { title: "fine" });
    await a.sync();
    assert.deepEqual(server.sentIds(), [ok]);
    assert.equal(a.status.rejected, 3);
    assert.equal(a.status.message, "3 items couldn't sync.");
  });

  test("a server refusing even an empty sync is an error, and nothing is set aside", async () => {
    fakeServer({ refuseAll: "Nope." });
    const a = newStore();
    a.create("task", { title: "one" });
    a.create("task", { title: "two" });
    await a.sync();
    assert.equal(a.status.state, "error");
    assert.equal(a.status.message, "Nope.");
    assert.equal(a.status.rejected, 0);
    assert.equal(a.status.pending, 2);
  });
});

describe("incoming: malformed changes from the server", () => {
  test("malformed changes are dropped and counted; good ones are applied normalised", async () => {
    const server = fakeServer();
    server.serve({ id: "ok", type: "task", data: { note: "no title" }, deleted: false, updatedAt: 5 });
    server.serve({ id: "nan", type: "task", data: {}, deleted: false, updatedAt: "x" });
    server.serve({ id: "huge", type: "task", data: {}, deleted: false, updatedAt: 2 ** 53 });
    server.serve({ id: "x".repeat(65), type: "task", data: {}, deleted: false, updatedAt: 5 });
    server.serve({ id: "inbox", type: "task", data: {}, deleted: false, updatedAt: 5 });
    server.serve({ id: "virus", type: "virus", data: {}, deleted: false, updatedAt: 5 });
    server.serve({ id: "dev", type: "task", data: {}, deleted: false, updatedAt: 5, device: 7 });
    server.serve("not a record");
    const a = newStore();
    await a.sync();
    assert.equal(a.status.state, "idle");
    assert.deepEqual([...a.records.keys()], ["ok"]);
    assert.equal((a.records.get("ok")!.data as { title: string }).title, "");
    assert.equal(a.status.message, "7 damaged changes from the server ignored.");
  });

  test("a far-future timestamp moves this device's clock at most 29 days ahead (inside the server's 30)", async () => {
    const now = 1_800_000_000_000;
    const server = fakeServer();
    server.serve({ id: "future", type: "task", data: { title: "f" }, deleted: false, updatedAt: now + 365 * 86_400_000 });
    const a = newStore(memoryPersistence(), () => now);
    await a.sync();
    const id = a.create("task", { title: "mine" });
    const t = a.records.get(id)!.updatedAt;
    assert.ok(t > now && t <= now + 29 * 86_400_000 + 1, `got ${t}`);
    assert.ok(a.records.get(a.create("task", { title: "next" }))!.updatedAt > t, "still strictly increasing");
  });

  test("a reply without a usable cursor is an error, not a NaN cursor", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ cursor: "x", changes: [] }), { status: 200 })) as typeof fetch;
    const a = newStore();
    await a.sync();
    assert.equal(a.status.state, "error");
  });
});

describe("two tabs sharing one storage", () => {
  const state = (): StoredState => ({ records: new Map(), cursor: 0, epoch: "e1", dirty: new Set(), rejected: new Map(), schemaCursor: null });
  const rec = (id: string, updatedAt: number, device = "d"): Rec => ({ id, type: "task", data: { title: `${id}@${updatedAt}` }, deleted: false, updatedAt, device });
  const save = { records: [], cursor: 0, meta: { epoch: "e1" }, dirty: [], sent: [], rejected: [] };

  test("a stale tab can't overwrite a newer copy of a record another tab stored", () => {
    const s = state();
    mergeSave(s, { ...save, records: [rec("r", 5)] });
    const written = mergeSave(s, { ...save, records: [rec("r", 3)] });
    assert.deepEqual(written, []);
    assert.equal(s.records.get("r")!.updatedAt, 5);
  });

  test("a sync in one tab doesn't clear a newer edit another tab saved for the same record", () => {
    const s = state();
    mergeSave(s, { ...save, records: [rec("r", 5, "tabB")], dirty: ["r"] });
    mergeSave(s, { ...save, sent: [{ id: "r", updatedAt: 4, device: "tabA" }] });
    assert.deepEqual([...s.dirty], ["r"], "tab B's edit still needs sending");
    mergeSave(s, { ...save, sent: [{ id: "r", updatedAt: 5, device: "tabB" }] });
    assert.deepEqual([...s.dirty], []);
  });

  test("the cursor never moves back within an epoch; a new history replaces it; a stale epoch leaves it", () => {
    const s = state();
    mergeSave(s, { ...save, cursor: 100 });
    mergeSave(s, { ...save, cursor: 50 });
    assert.equal(s.cursor, 100);
    mergeSave(s, { ...save, cursor: 3, meta: { epoch: "e2" }, newHistory: true });
    assert.deepEqual([s.cursor, s.epoch], [3, "e2"]);
    mergeSave(s, { ...save, cursor: 500, meta: { epoch: "e1" } });
    assert.deepEqual([s.cursor, s.epoch], [3, "e2"], "a tab still on the old epoch can't move this one");
  });

  test("a pull in one tab and an edit in another both survive on disk", async () => {
    const server = fakeServer();
    server.serve({ id: "remote", type: "task", data: { title: "from elsewhere" }, deleted: false, updatedAt: 5 });
    const disk = memoryPersistence();
    const a = newStore(disk), b = newStore(disk);
    await a.open(); await b.open();
    await a.sync();
    await settle();
    const mine = b.create("task", { title: "typed in B" });
    await settle();
    const snap = disk.snapshot();
    assert.deepEqual(snap.records.map(r => r.id).sort(), [mine, "remote"].sort());
    assert.equal(snap.cursor, 1, "B's older cursor didn't move it back");
    assert.deepEqual(snap.dirty, [mine]);
  });
});

describe("clearLocal", () => {
  test("deletes the local data and drops later saves", async () => {
    fakeServer();
    const disk = memoryPersistence();
    const a = newStore(disk);
    await a.open();
    a.create("task", { title: "x" });
    await a.sync();
    await a.clearLocal();
    a.create("task", { title: "after sign-out" });
    await settle();
    a.close();
    assert.deepEqual(disk.snapshot(), { records: [], cursor: 0, dirty: [], rejected: [], epoch: null, schemaCursor: null });
  });

  test("refuses when the storage can't be cleared", async () => {
    const a = newStore({ load: async () => ({ records: [], cursor: 0, dirty: [] }), save() {} });
    await assert.rejects(a.clearLocal(), /can't be cleared/);
  });
});
