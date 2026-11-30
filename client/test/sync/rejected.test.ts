// Rejected records: listing them for the UI, and retrying them.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { fakeServer } from "../support/fake-server.ts";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const settle = () => new Promise(r => setTimeout(r, 0));

function setup() {
  let refusing = true;
  const server = fakeServer({ refuse: c => (refusing && c.id.startsWith("bad") ? `The change to "${c.id}" is malformed.` : null) });
  globalThis.fetch = server.fetch;
  const disk = memoryPersistence();
  const s = new Store({ token: "t", baseUrl: "http://x.invalid", persistence: disk, autoSync: false });
  return { server, disk, s, stopRefusing: () => { refusing = false; } };
}

test("rejectedRecords lists id, type and title or name", async () => {
  const { s } = setup();
  await s.open();
  s.create("task", { title: "A task" }, "bad1");
  s.create("project", { name: "A project" }, "bad2");
  s.create("task", { title: "fine" });
  await s.sync();
  assert.deepEqual(s.rejectedRecords().sort((a, b) => a.id.localeCompare(b.id)), [
    { id: "bad1", type: "task", title: "A task" },
    { id: "bad2", type: "project", title: "A project" },
  ]);
});

test("retryRejected sends the named records again, and they sync once the server takes them", async () => {
  const { s, server, disk, stopRefusing } = setup();
  await s.open();
  s.create("task", { title: "one" }, "bad1");
  s.create("task", { title: "two" }, "bad2");
  await s.sync();
  assert.equal(s.status.rejected, 2);
  stopRefusing();
  await s.retryRejected(["bad1"]);
  await settle();
  assert.deepEqual(s.rejectedIds, ["bad2"]);
  assert.equal(s.status.pending, 0);
  assert.equal(server.get("bad1")?.id, "bad1");
  assert.deepEqual(disk.snapshot().rejected!.map(r => r.id), ["bad2"], "stored as no longer rejected");
  await s.retryRejected();
  assert.deepEqual(s.rejectedIds, []);
  assert.equal(server.get("bad2")?.id, "bad2");
});

test("a retried record the server still refuses is rejected again, not lost", async () => {
  const { s, disk } = setup();
  await s.open();
  s.create("task", { title: "one" }, "bad1");
  await s.sync();
  await s.retryRejected();
  await settle();
  assert.deepEqual(s.rejectedIds, ["bad1"]);
  assert.deepEqual(disk.snapshot().rejected!.map(r => r.id), ["bad1"]);
  assert.equal(s.get("bad1")?.id, "bad1");
});

test("a retry survives a reload before it syncs", async () => {
  const { s, disk } = setup();
  await s.open();
  s.create("task", { title: "one" }, "bad1");
  await s.sync();
  globalThis.fetch = (async () => { throw new TypeError("offline"); }) as typeof fetch;
  await s.retryRejected();
  s.close();
  assert.deepEqual(disk.snapshot().dirty, ["bad1"]);
  assert.deepEqual(disk.snapshot().rejected, []);
  const again = new Store({ token: "t", baseUrl: "http://x.invalid", persistence: disk, autoSync: false });
  await again.open();
  assert.equal(again.status.pending, 1);
  assert.equal(again.status.rejected, 0);
});
