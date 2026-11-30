// Timestamps: a device clock far off the server's, records stamped far in the future, and edits the server skipped.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { DAY, fakeServer } from "../support/fake-server.ts";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const title = (r: { data: unknown } | undefined) => (r?.data as { title?: string } | undefined)?.title;
const settle = () => new Promise(r => setTimeout(r, 0));

function store(now?: () => number, persistence = memoryPersistence()) {
  return new Store({ token: "t", baseUrl: "http://fake.invalid", persistence, autoSync: false, now });
}

// Ported from the reviewer's "poisoned far-future record". A record stored before the 30-day rule sits 85 days ahead.
// An edit must replace it locally (it's stamped later), and since the server can't take that stamp yet, the edit is
// visible as rejected rather than marked synced while the server keeps the old version.
test("an edit to a record stamped past the server's limit is kept and shown as rejected, not lost", async () => {
  const now = Date.UTC(2026, 10, 2);
  const server = fakeServer({ now: () => now, sendNow: true, echo: true });
  globalThis.fetch = server.fetch;
  server.plant({ id: "poisoned", type: "task", data: { title: "old" }, deleted: false, updatedAt: now + 85 * DAY, device: "z" });
  const disk = memoryPersistence();
  const s = store(() => now, disk);
  await s.open();
  await s.sync();
  assert.equal(title(s.get("poisoned")), "old");

  s.update("poisoned", { title: "edited" });
  assert.ok(s.records.get("poisoned")!.updatedAt > now + 85 * DAY, "stamped later than what it replaces");
  await s.sync();
  assert.equal(title(s.get("poisoned")), "edited");
  assert.equal(title(disk.snapshot().records.find(r => r.id === "poisoned")), "edited", "stored on this device");
  assert.equal(s.status.pending, 0);
  assert.equal(s.status.rejected, 1, String(s.status.message));
  assert.deepEqual(s.rejectedIds, ["poisoned"]);
  assert.equal(s.status.message, "1 item couldn't sync.");
  assert.equal(title(server.get("poisoned")), "old");
});

test("an edit to a record at exactly the server's limit replaces it on the server too", async () => {
  const now = Date.UTC(2026, 10, 2);
  for (const device of ["evil", "~~~~"]) {
    const server = fakeServer({ now: () => now, sendNow: true, echo: true });
    globalThis.fetch = server.fetch;
    server.plant({ id: "x", type: "task", data: { title: "frozen" }, deleted: false, updatedAt: now + 30 * DAY, device });
    const s = store(() => now);
    await s.sync();
    s.update("x", { title: "mine" });
    await s.sync();
    assert.equal(title(server.get("x")), "mine", device);
    assert.equal(s.status.pending, 0);
    assert.equal(s.status.rejected, 0);
  }
});

// Ported from the reviewer's "device clock 40 days ahead".
test("a device clock 40 days ahead: edits made before the first sync are re-stamped by the server's clock", async () => {
  const serverNow = Date.UTC(2026, 10, 2);
  const server = fakeServer({ now: () => serverNow, sendNow: true, echo: true });
  globalThis.fetch = server.fetch;
  const s = store(() => serverNow + 40 * DAY);
  const ids = [0, 1, 2, 3, 4].map(i => s.create("task", { title: `t${i}` }));
  await s.sync();
  assert.equal(s.status.state, "idle", String(s.status.message));
  assert.equal(s.status.rejected, 0, String(s.status.message));
  assert.equal(s.status.pending, 0);
  for (const id of ids) {
    const t = server.get(id)!.updatedAt;
    assert.ok(Math.abs(t - serverNow) < 60_000, `stored ${(t - serverNow) / DAY} days off the server's clock`);
  }
  assert.equal(s.status.message, "This device's clock is 40 days ahead; times are corrected using the server's clock.");

  // Later edits use the corrected clock straight away.
  const next = s.create("task", { title: "later" });
  assert.ok(Math.abs(s.records.get(next)!.updatedAt - serverNow) < 60_000);
});

test("a device clock 3 hours behind is reported; a few seconds off isn't", async () => {
  const serverNow = Date.UTC(2026, 10, 2);
  globalThis.fetch = fakeServer({ now: () => serverNow, sendNow: true }).fetch;
  const behind = store(() => serverNow - 3 * 3600_000);
  await behind.sync();
  assert.equal(behind.status.message, "This device's clock is 3 hours behind; times are corrected using the server's clock.");
  const t = behind.records.get(behind.create("task", { title: "x" }))!.updatedAt;
  assert.ok(Math.abs(t - serverNow) < 60_000);

  const close = store(() => serverNow + 5_000);
  await close.sync();
  assert.equal(close.status.message, null);
});

test("an older server that doesn't send its clock: stamps come from this device's clock, as before", async () => {
  const serverNow = Date.UTC(2026, 10, 2);
  globalThis.fetch = fakeServer({ now: () => serverNow }).fetch;
  const local = serverNow + 3 * 3600_000;
  const s = store(() => local);
  await s.sync();
  assert.equal(s.status.message, null);
  assert.equal(s.records.get(s.create("task", { title: "x" }))!.updatedAt, local);
});

// Decision 4: the server skipped an edit because it holds a newer version. Either way the device shows the server's
// version and doesn't keep the record dirty or claim its own version synced.
for (const echo of [true, false]) {
  test(`an edit the server skipped as older converges to the server's version (${echo ? "echoing" : "older"} server)`, async () => {
    const now = Date.UTC(2026, 10, 2);
    const server = fakeServer({ now: () => now, sendNow: echo, echo });
    globalThis.fetch = server.fetch;
    const disk = memoryPersistence();
    const s = store(() => now, disk);
    await s.open();
    const id = s.create("task", { title: "mine" });
    await s.sync();
    // Another device, its clock an hour ahead, edits the record after this device's last pull.
    server.plant({ id, type: "task", data: { title: "theirs" }, deleted: false, updatedAt: now + 3600_000, device: "other" });
    s.update(id, { title: "mine again" });
    await s.sync();
    await settle();
    assert.equal(title(s.get(id)), "theirs");
    assert.equal(title(server.get(id)), "theirs");
    assert.equal(s.status.pending, 0);
    assert.equal(title(disk.snapshot().records.find(r => r.id === id)), "theirs");
    assert.deepEqual(disk.snapshot().dirty, [], "not sent again after a reload");
  });
}

test("an edit typed while its sync was out isn't overwritten by the echo of the version it replaces", async () => {
  const now = Date.UTC(2026, 10, 2);
  const server = fakeServer({ now: () => now, sendNow: true, echo: true });
  const s = store(() => now);
  const id = s.create("task", { title: "v1" });
  globalThis.fetch = server.fetch;
  await s.sync();
  // A retry of the stored write is skipped and echoed; meanwhile the user edits again.
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const reply = await server.fetch(url, init);
    s.update(id, { title: "v2" });
    return reply;
  }) as typeof fetch;
  server.plant({ ...server.get(id)! }); // the server sends it again as a change
  await s.sync();
  assert.equal(title(s.get(id)), "v2");
  assert.equal(s.status.pending, 1, "the newer edit still needs sending");
});
