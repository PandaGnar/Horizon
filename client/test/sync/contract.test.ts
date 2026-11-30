// The real client against the real server, and the sync protocol scenarios that the shared fake (support/fake-server.ts)
// must agree with the real server on.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore -- plain JS helper shared with the server tests
import { startServer } from "../../../server/test/helpers.mjs";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { addTask } from "../../src/ops.ts";
import type { Rec, TaskData } from "../../src/types.ts";
import { fakeServer } from "../support/fake-server.ts";

const DAY = 86_400_000;

function device(base: string, token: string, skewMs = 0) {
  const store = new Store({ token, baseUrl: base, persistence: memoryPersistence(), autoSync: false, now: () => Date.now() + skewMs });
  return { store, model: () => buildModel(store.records.values()) };
}

test("a device whose clock is 40 days fast still syncs, and says its clock is off", async t => {
  const s = await startServer({ allowSignup: true });
  t.after(() => s.close());
  const token = await s.signup("fast-clock@example.com");
  const fast = device(s.base, token, 40 * DAY);
  const other = device(s.base, token);

  addTask(fast.store, fast.model(), { title: "written on a fast clock" });
  await fast.store.sync();
  await fast.store.sync(); // the first refusal teaches it the server's time; the retry goes through

  assert.equal(fast.store.status.pending, 0);
  assert.equal(fast.store.status.rejected, 0);
  assert.match(fast.store.status.message ?? "", /clock is 40 days ahead/);
  await other.store.sync();
  assert.deepEqual([...other.model().tasks.values()].map(x => x.data.title), ["written on a fast clock"]);
});

test("two devices editing the same action end up agreeing, with nothing left pending", async t => {
  const s = await startServer({ allowSignup: true });
  t.after(() => s.close());
  const token = await s.signup("agree@example.com");
  const a = device(s.base, token);
  const b = device(s.base, token, -10 * 60_000); // ten minutes slow
  const id = addTask(a.store, a.model(), { title: "original" });
  await a.store.sync(); await b.store.sync();

  a.store.update<TaskData>(id, { title: "from A" });
  await a.store.sync();
  b.store.update<TaskData>(id, { title: "from B" }); // B hasn't seen A's edit yet
  await b.store.sync();
  await a.store.sync();

  const titleA = a.model().tasks.get(id)!.data.title;
  const titleB = b.model().tasks.get(id)!.data.title;
  assert.equal(titleA, titleB);
  assert.equal(a.store.status.pending + b.store.status.pending, 0);
  assert.equal(a.store.status.rejected + b.store.status.rejected, 0);
});

test("every sync reply carries the server's clock", async t => {
  const s = await startServer({ allowSignup: true });
  t.after(() => s.close());
  const token = await s.signup("now@example.com");
  const r = await s.call("POST", "/api/sync", { cursor: 0, changes: [] }, token);
  assert.equal(typeof r.body.now, "number");
  assert.ok(Math.abs(r.body.now - Date.now()) < 5_000);
});

// The same scenarios against the shared fake (support/fake-server.ts) and the real server, so client tests that use
// the fake are testing against behaviour the server really has.

interface Backend {
  /** POST /api/sync with this body as the (only) signed-in session. */
  sync(body: unknown): Promise<{ status: number; body: any }>;
  /** Ends the session. */
  revoke(): Promise<void>;
  close(): Promise<void>;
}

const backends: Record<string, (opts: { pageSize?: number }) => Promise<Backend>> = {
  async "real server"(opts) {
    const s = await startServer({ allowSignup: true, ...opts });
    const token = await s.signup("contract@example.com");
    return {
      sync: body => s.call("POST", "/api/sync", body, token),
      revoke: async () => { await s.call("POST", "/api/logout-all", {}, token); },
      close: () => s.close(),
    };
  },
  async fake(opts) {
    const f = fakeServer({ sendNow: true, echo: true, ...opts });
    return {
      sync: async body => {
        const r = await f.fetch("http://fake.invalid/api/sync", { method: "POST", body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() };
      },
      revoke: async () => f.revoke(),
      close: async () => {},
    };
  },
};

const task = (id: string, updatedAt: number, title = id, device = "d1"): Rec =>
  ({ id, type: "task", data: { title }, deleted: false, updatedAt, device });
const ids = (r: { body: { changes: Rec[] } }) => r.body.changes.map(c => c.id);

for (const [name, start] of Object.entries(backends)) {
  describe(`sync contract: ${name}`, () => {
    const open = async (t: { after(fn: () => unknown): void }, opts = {}) => {
      const b = await start(opts);
      t.after(() => b.close());
      return b;
    };
    const T = Date.now();

    test("a stale change loses to what's stored, and the winner comes back with the reply", async t => {
      const b = await open(t);
      await b.sync({ cursor: 0, changes: [task("x", T + 10, "newer")] });
      const r = await b.sync({ cursor: 1, changes: [task("x", T + 5, "older")] });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.changes.map((c: Rec) => (c.data as TaskData).title), ["newer"]);
    });

    test("an equal timestamp is decided by device id", async t => {
      const b = await open(t);
      await b.sync({ cursor: 0, changes: [task("x", T, "from a", "a")] });
      await b.sync({ cursor: 1, changes: [task("x", T, "from b", "b")] });
      const all = await b.sync({ cursor: 0, changes: [] });
      assert.deepEqual(all.body.changes.map((c: Rec) => (c.data as TaskData).title), ["from b"]);
    });

    test("the same write retried isn't echoed back", async t => {
      const b = await open(t);
      const first = await b.sync({ cursor: 0, changes: [task("x", T)] });
      const again = await b.sync({ cursor: first.body.cursor, changes: [task("x", T)] });
      assert.deepEqual(ids(again), []);
      assert.equal(again.body.cursor, first.body.cursor);
    });

    test("pulls come in pages, with `more` until the last", async t => {
      const b = await open(t, { pageSize: 3 });
      await b.sync({ cursor: 0, changes: ["a", "b", "c", "d", "e"].map((id, i) => task(id, T + i)) });
      const one = await b.sync({ cursor: 0, changes: [] });
      assert.deepEqual([ids(one), one.body.more], [["a", "b", "c"], true]);
      const two = await b.sync({ cursor: one.body.cursor, changes: [] });
      assert.deepEqual([ids(two), two.body.more], [["d", "e"], false]);
    });

    test("a sync from another epoch, or with a cursor past what's stored, is reset to the start", async t => {
      const b = await open(t);
      const first = await b.sync({ cursor: 0, changes: [task("x", T)] });
      assert.equal(first.body.reset, false);
      const other = await b.sync({ epoch: "not-this-one", cursor: first.body.cursor, changes: [] });
      assert.deepEqual([other.body.reset, other.body.epoch, ids(other)], [true, first.body.epoch, ["x"]]);
      const ahead = await b.sync({ epoch: first.body.epoch, cursor: 99, changes: [] });
      assert.deepEqual([ahead.body.reset, ids(ahead)], [true, ["x"]]);
    });

    test("a change that would turn a live record into another type refuses the whole sync", async t => {
      const b = await open(t);
      await b.sync({ cursor: 0, changes: [task("x", T)] });
      const r = await b.sync({ cursor: 1, changes: [task("y", T), { ...task("x", T + 1), type: "project", data: { name: "x" } }] });
      assert.equal(r.status, 400);
      assert.match(r.body.error, /"x".*can't change type/);
      const all = await b.sync({ cursor: 0, changes: [] });
      assert.deepEqual(ids(all), ["x"], "nothing from the refused sync was stored");
    });

    test("updatedAt more than 30 days ahead of the server's clock is refused", async t => {
      const b = await open(t);
      const r = await b.sync({ cursor: 0, changes: [task("x", Date.now() + 31 * DAY)] });
      assert.equal(r.status, 400);
      assert.match(r.body.error, /"x".*30 days ahead/);
    });

    test("every reply carries the server's clock; a revoked session gets 401", async t => {
      const b = await open(t);
      const r = await b.sync({ cursor: 0, changes: [] });
      assert.ok(Math.abs(r.body.now - Date.now()) < 60_000);
      await b.revoke();
      assert.equal((await b.sync({ cursor: 0, changes: [] })).status, 401);
    });
  });
}
