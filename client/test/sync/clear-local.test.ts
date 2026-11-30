// clearLocal (signing out): never deletes edits another tab hasn't synced, and says when other tabs hold it up.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence, type Persistence } from "../../src/store.ts";
import { fakeServer } from "../support/fake-server.ts";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const settle = () => new Promise(r => setTimeout(r, 0));
const newStore = (persistence: Persistence) => new Store({ token: "t", baseUrl: "http://x.invalid", persistence, autoSync: false });

// Ported from the reviewer's "two tabs: tab A's clearLocal wipes tab B's unsynced edit".
test("clearLocal refuses while another tab's edit is unsynced, naming the count; force clears anyway", async () => {
  globalThis.fetch = (async () => { throw new TypeError("offline"); }) as typeof fetch;
  const mem = memoryPersistence();
  const a = newStore(mem), b = newStore(mem);
  await a.open(); await b.open();
  b.create("task", { title: "typed in tab B" });
  await settle();
  await a.sync();
  assert.equal(a.status.pending, 0, "tab A sees nothing pending of its own");
  await assert.rejects(a.clearLocal(), /1 change .*hasn't synced/);
  assert.equal(mem.snapshot().records.length, 1, "B's edit is still stored");

  // Refusing didn't stop tab A: it still saves.
  a.create("task", { title: "typed in tab A afterwards" });
  await settle();
  assert.equal(mem.snapshot().records.length, 2);

  assert.deepEqual(await a.clearLocal({ force: true }), { cleared: true });
  assert.equal(mem.snapshot().records.length, 0);
});

test("clearLocal counts rejected items too", async () => {
  const server = fakeServer({ refuse: c => (c.id === "bad" ? `The change to "bad" is malformed.` : null) });
  globalThis.fetch = server.fetch;
  const mem = memoryPersistence();
  const a = newStore(mem), b = newStore(mem);
  await a.open(); await b.open();
  b.create("task", { title: "refused" }, "bad");
  b.create("task", { title: "fine" });
  await b.sync();
  await settle();
  assert.equal(b.status.rejected, 1);
  await assert.rejects(a.clearLocal(), /1 item .*couldn't sync/);
  assert.deepEqual(await a.clearLocal({ force: true }), { cleared: true });
});

test("clearLocal with nothing unsynced clears and reports it", async () => {
  globalThis.fetch = fakeServer().fetch;
  const mem = memoryPersistence();
  const a = newStore(mem);
  await a.open();
  a.create("task", { title: "x" });
  await a.sync();
  assert.deepEqual(await a.clearLocal(), { cleared: true });
  assert.deepEqual(mem.snapshot(), { records: [], cursor: 0, dirty: [], rejected: [], epoch: null, schemaCursor: null });
});

test("clearLocal counts this tab's edits not yet written to storage", async () => {
  const mem = memoryPersistence();
  const a = newStore(mem);
  await a.open();
  a.create("task", { title: "just typed" });
  await assert.rejects(a.clearLocal(), /1 change/);
});

test("a deletion other tabs hold up resolves with the reason instead of hanging", async () => {
  const mem = memoryPersistence();
  const blocked: Persistence = { ...mem, load: mem.load, save: mem.save, clear: async () => ({ blocked: true }) };
  const a = newStore(blocked);
  await a.open();
  const r = await a.clearLocal();
  assert.equal(r.cleared, false);
  assert.match((r as { reason: string }).reason, /other tabs/i);
});
