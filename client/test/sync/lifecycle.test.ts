// A closed Store is inert: a password change swaps in a new Store, and the old one must neither sign the user out
// with its revoked token nor write to the storage the new one shares.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { json } from "../support/fake-server.ts";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const settle = () => new Promise(r => setTimeout(r, 0));

function gatedFetch(reply: () => Response) {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const signals: (AbortSignal | null | undefined)[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => { signals.push(init.signal); await gate; return reply(); }) as typeof fetch;
  return { release, signals };
}

test("a Store closed mid-sync doesn't call onAuthLost when its revoked token gets a 401", async () => {
  const net = gatedFetch(() => new Response("{}", { status: 401 }));
  let lost = 0;
  const s = new Store({ token: "old", baseUrl: "http://x.invalid", persistence: memoryPersistence(), autoSync: false, onAuthLost: () => { lost++; } });
  await s.open();
  const p = s.sync();
  s.close();
  net.release();
  await p;
  assert.equal(lost, 0);
});

test("close() aborts the request in flight", async () => {
  const net = gatedFetch(() => json(200, { epoch: "e", cursor: 0, more: false, reset: false, changes: [] }));
  const s = new Store({ token: "old", baseUrl: "http://x.invalid", persistence: memoryPersistence(), autoSync: false });
  await s.open();
  const p = s.sync();
  await settle();
  assert.equal(net.signals.length, 1);
  assert.equal(net.signals[0]?.aborted, false);
  s.close();
  assert.equal(net.signals[0]?.aborted, true);
  net.release();
  await p;
});

test("a closed Store doesn't save what its abandoned sync pulled", async () => {
  const net = gatedFetch(() => json(200, { epoch: "e", cursor: 5, more: false, reset: false,
    changes: [{ id: "x1", type: "task", data: { title: "late" }, deleted: false, updatedAt: Date.now(), device: "d" }] }));
  const mem = memoryPersistence();
  const s = new Store({ token: "old", baseUrl: "http://x.invalid", persistence: mem, autoSync: false });
  await s.open();
  const p = s.sync();
  s.close();
  net.release();
  await p;
  await settle();
  assert.deepEqual(mem.snapshot(), { records: [], cursor: 0, dirty: [], rejected: [], epoch: null, schemaCursor: null });
});

test("close() still writes edits queued before it; nothing after it", async () => {
  const mem = memoryPersistence();
  const s = new Store({ token: "t", persistence: mem, autoSync: false });
  await s.open();
  const before = s.create("task", { title: "typed before close" });
  s.close();
  s.create("task", { title: "typed after close" });
  await settle();
  assert.deepEqual(mem.snapshot().records.map(r => r.id), [before]);
});

test("after close, sync and scheduleSync do nothing", async () => {
  let requests = 0;
  globalThis.fetch = (async () => { requests++; return json(200, { epoch: "e", cursor: 0, more: false, reset: false, changes: [] }); }) as typeof fetch;
  const s = new Store({ token: "t", baseUrl: "http://x.invalid", persistence: memoryPersistence(), autoSync: false });
  await s.open();
  s.create("task", { title: "x" });
  s.close();
  await s.sync();
  s.scheduleSync(0);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(requests, 0);
});

test("a sync queued behind one in flight doesn't run after close", async () => {
  const net = gatedFetch(() => json(200, { epoch: "e", cursor: 0, more: false, reset: false, changes: [] }));
  const s = new Store({ token: "t", baseUrl: "http://x.invalid", persistence: memoryPersistence(), autoSync: false });
  await s.open();
  const p = s.sync();
  void s.sync(); // syncAgain
  s.close();
  net.release();
  await p;
  await new Promise(r => setTimeout(r, 20));
  assert.equal(net.signals.length, 1);
});
