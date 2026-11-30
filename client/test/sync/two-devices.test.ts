import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore -- plain JS test helper shared with the server tests
import { startServer } from "../../../server/test/helpers.mjs";
import { Store, memoryPersistence, type Persistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { addTask, toggleComplete, deleteItems, restoreItems } from "../../src/ops.ts";
import type { TaskData } from "../../src/types.ts";

type Server = Awaited<ReturnType<typeof startServer>>;

function device(s: Server, token: string, opts: { now?: () => number; persistence?: Persistence } = {}) {
  const store = new Store({ token, baseUrl: s.base, persistence: opts.persistence ?? memoryPersistence(), autoSync: false, now: opts.now });
  const model = () => buildModel(store.records.values());
  const titles = () => [...model().tasks.values()].map(t => t.data.title).sort();
  const find = (title: string) => [...model().tasks.values()].find(t => t.data.title === title)!;
  return { store, model, titles, find };
}

describe("two devices", () => {
  let s: Server;
  before(async () => { s = await startServer({ allowSignup: true }); });
  after(() => s.close());

  test("an action added on one device shows up on the other", async () => {
    const t = await s.signup("added@example.com");
    const a = device(s, t), b = device(s, t);
    addTask(a.store, a.model(), { title: "Call Dana" });
    await a.store.sync();
    await b.store.sync();
    assert.ok(b.titles().includes("Call Dana"));
    assert.equal(a.store.status.pending, 0);
  });

  test("when both devices edit the same action, the later edit wins everywhere", async () => {
    const t = await s.signup("conflict@example.com");
    let clock = 1_000;
    const a = device(s, t, { now: () => clock }), b = device(s, t, { now: () => clock });
    const id = addTask(a.store, a.model(), { title: "original" });
    await a.store.sync(); await b.store.sync();

    clock = 3_000; b.store.update<TaskData>(id, { title: "edited on B" });
    clock = 2_000; a.store.update<TaskData>(id, { title: "edited on A" });
    // The later edit reaches the server first, so "the last push wins" would get this wrong.
    await b.store.sync(); await a.store.sync(); await b.store.sync();

    assert.equal(a.model().tasks.get(id)!.data.title, "edited on B");
    assert.equal(b.model().tasks.get(id)!.data.title, "edited on B");
  });

  test("an edit made after seeing a change wins, even if this device's clock is behind", async ctx => {
    // Clock correction lines both devices up with the server, so "behind" has to survive it: A stamps its action
    // before it has heard the server's time, 10 minutes ahead; B, corrected to the server's (frozen) clock, then
    // edits it at a time earlier than A's stamp.
    const SERVER = 1_793_000_000_000;
    const frozen: Server = await startServer({ allowSignup: true, now: () => SERVER });
    ctx.after(() => frozen.close());
    const t = await frozen.signup("skew@example.com");
    const a = device(frozen, t, { now: () => SERVER + 10 * 60_000 });
    const b = device(frozen, t, { now: () => SERVER - 3_600_000 }); // B's own clock is an hour behind, too
    const id = addTask(a.store, a.model(), { title: "from A" });
    const stampA = a.store.get(id)!.updatedAt;
    assert.ok(stampA > SERVER, "A's stamp is ahead of the server's clock");
    await a.store.sync(); await b.store.sync();
    b.store.update<TaskData>(id, { title: "B's later edit" });
    assert.ok(b.store.get(id)!.updatedAt > stampA, "B's edit is stamped after the version it replaced");
    await b.store.sync(); await a.store.sync();
    assert.equal(a.model().tasks.get(id)!.data.title, "B's later edit");
    assert.equal(b.model().tasks.get(id)!.data.title, "B's later edit");
  });

  test("an edit typed while that action's own sync is in flight is still sent", async () => {
    const t = await s.signup("inflight@example.com");
    const a = device(s, t), b = device(s, t);
    const id = addTask(a.store, a.model(), { title: "original" });
    await a.store.sync(); await b.store.sync();

    a.store.update<TaskData>(id, { title: "A1" });
    const inFlight = a.store.sync();                          // A1 is in this request
    a.store.update<TaskData>(id, { title: "A2" });            // typed before it comes back
    await inFlight;
    assert.equal(a.model().tasks.get(id)!.data.title, "A2");
    assert.equal(a.store.status.pending, 1, "A2 hasn't been sent yet");

    await a.store.sync(); await b.store.sync();
    assert.equal(a.store.status.pending, 0);
    assert.equal(b.model().tasks.get(id)!.data.title, "A2");
  });

  test("an edit typed while a sync is in flight isn't overwritten by an older copy from the server", async () => {
    const t = await s.signup("inflight-older@example.com");
    let clock = 1_000;
    const a = device(s, t, { now: () => clock }), b = device(s, t, { now: () => clock });
    const id = addTask(a.store, a.model(), { title: "original" });
    await a.store.sync(); await b.store.sync();

    clock = 2_000; b.store.update<TaskData>(id, { title: "B, earlier" });
    await b.store.sync();

    clock = 3_000;
    const inFlight = a.store.sync();                          // request already built; it pulls B's edit
    a.store.update<TaskData>(id, { title: "A, typed during sync" });
    await inFlight;
    assert.equal(a.model().tasks.get(id)!.data.title, "A, typed during sync");

    await a.store.sync(); await b.store.sync();
    assert.equal(b.model().tasks.get(id)!.data.title, "A, typed during sync");
  });

  test("edits to different actions on both devices all survive", async () => {
    const t = await s.signup("merge@example.com");
    const a = device(s, t), b = device(s, t);
    addTask(a.store, a.model(), { title: "from A" });
    addTask(b.store, b.model(), { title: "from B" });
    await a.store.sync(); await b.store.sync(); await a.store.sync();
    assert.deepEqual(a.titles(), ["from A", "from B"]);
    assert.deepEqual(b.titles(), ["from A", "from B"]);
  });

  test("ordering made on one device is the ordering on the other", async () => {
    const t = await s.signup("order@example.com");
    const a = device(s, t), b = device(s, t);
    const x = addTask(a.store, a.model(), { title: "x" });
    addTask(a.store, a.model(), { title: "z" });
    addTask(a.store, a.model(), { title: "y" }, x);
    await a.store.sync(); await b.store.sync();
    assert.deepEqual(b.model().children.get("inbox")!.map(r => r.data.title), ["x", "y", "z"]);
  });

  test("completions, deletes and undoing a delete all propagate", async () => {
    const t = await s.signup("lifecycle@example.com");
    const a = device(s, t), b = device(s, t);
    const keep = addTask(a.store, a.model(), { title: "keep" });
    const gone = addTask(a.store, a.model(), { title: "gone" });
    await a.store.sync(); await b.store.sync();

    toggleComplete(a.store, a.model(), keep);
    const removed = deleteItems(a.store, a.model(), gone);
    await a.store.sync(); await b.store.sync();
    assert.ok(b.model().info.get(keep)!.done);
    assert.deepEqual(b.titles(), ["keep"]);

    restoreItems(a.store, removed);
    await a.store.sync(); await b.store.sync();
    assert.deepEqual(b.titles(), ["gone", "keep"]);
  });

  test("unsent edits survive a restart of the app", async () => {
    const t = await s.signup("restart@example.com");
    const disk = memoryPersistence();
    const first = device(s, t, { persistence: disk });
    addTask(first.store, first.model(), { title: "typed before closing" });
    first.store.close(); // closing writes everything still queued for storage

    const second = device(s, t, { persistence: disk });
    await second.store.open();
    assert.deepEqual(second.titles(), ["typed before closing"]);
    assert.equal(second.store.status.pending, 1);
    await second.store.sync();
    const other = device(s, t);
    await other.store.sync();
    assert.deepEqual(other.titles(), ["typed before closing"]);
  });

  test("an expired session asks the app to sign in again", async () => {
    let lost = false;
    const store = new Store({ token: "expired", baseUrl: s.base, persistence: memoryPersistence(), autoSync: false, onAuthLost: () => { lost = true; } });
    await store.sync();
    assert.equal(lost, true);
  });
});

// Its own server, because the test stops it and listens again on the same port.
test("edits made while the server is down are kept and sent once it's back", async () => {
  const s: Server = await startServer({ allowSignup: true });
  try {
    const t = await s.signup("offline@example.com");
    const a = device(s, t), b = device(s, t);
    const port = new URL(s.base).port;
    await new Promise(r => s.app.server.close(r));
    try {
      addTask(a.store, a.model(), { title: "written offline" });
      await a.store.sync();
      assert.equal(a.store.status.state, "error");
      assert.equal(a.store.status.pending, 1);
    } finally {
      await new Promise(r => s.app.server.listen(Number(port), "127.0.0.1", r));
    }
    await a.store.sync(); await b.store.sync();
    assert.equal(a.store.status.pending, 0);
    assert.deepEqual(b.titles(), ["written offline"]);
  } finally {
    await s.close();
  }
});
