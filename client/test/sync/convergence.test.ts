import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
// @ts-ignore -- plain JS test helper shared with the server tests
import { startServer } from "../../../server/test/helpers.mjs";
// @ts-ignore
import { backupDatabase } from "../../../server/backup.mjs";
import { Store, memoryPersistence, type Persistence } from "../../src/store.ts";
import { buildModel, type Model } from "../../src/model.ts";
import { addTask, addProject, deleteItems, indent, move } from "../../src/ops.ts";
import type { TaskData } from "../../src/types.ts";

type Server = Awaited<ReturnType<typeof startServer>>;
const NOW = new Date(2026, 10, 2, 9, 0);
const FROZEN = NOW.getTime();

function device(base: string, token: string, opts: { now?: () => number; persistence?: Persistence } = {}) {
  const store = new Store({ token, baseUrl: base, persistence: opts.persistence ?? memoryPersistence(), autoSync: false, now: opts.now });
  const model = () => buildModel(store.records.values(), NOW);
  const titles = () => [...model().tasks.values()].map(t => t.data.title).sort();
  return { store, model, titles };
}

/** Every live action must be somewhere in the outline (have an info entry), or the user can never see it again. */
function unreachable(m: Model) {
  return [...m.tasks.values()].filter(t => !m.info.has(t.id)).map(t => t.data.title).sort();
}

describe("counterexamples: multi-device sync", () => {
  let s: Server;
  before(async () => { s = await startServer({ allowSignup: true }); });
  after(() => s.close());

  // Intended: after both devices sync, they agree on every record (convergence).
  // Was: tick() is max(now, lastTick + 1), so two devices that have seen the same latest change and whose
  // clocks are not ahead of it both stamped their next edit lastTick + 1. The server treated an equal timestamp
  // as "the same write retried" and dropped the second, and the client only applied strictly newer changes, so
  // the devices kept different titles forever with nothing pending.
  test("two edits that get the same timestamp still converge", async ctx => {
    // The server and both devices share one frozen clock, so clock correction finds no offset and both edits
    // really get the same updatedAt (with a live server clock, each device's correction differs by a few ms).
    const clock = () => FROZEN;
    const frozen: Server = await startServer({ allowSignup: true, now: clock });
    ctx.after(() => frozen.close());
    const t = await frozen.signup("tie@example.com");
    const a = device(frozen.base, t, { now: clock }), b = device(frozen.base, t, { now: clock });
    const id = addTask(a.store, a.model(), { title: "original" });
    await a.store.sync(); await b.store.sync();

    a.store.update<TaskData>(id, { title: "edited on A" });
    b.store.update<TaskData>(id, { title: "edited on B" });
    assert.equal(a.store.get(id)!.updatedAt, b.store.get(id)!.updatedAt, "the two edits must tie for this test to mean anything");
    assert.notEqual(a.store.get(id)!.device, b.store.get(id)!.device);
    await a.store.sync(); await b.store.sync(); await a.store.sync(); await b.store.sync();

    assert.equal(a.store.status.pending, 0);
    assert.equal(b.store.status.pending, 0);
    assert.equal(a.model().tasks.get(id)!.data.title, b.model().tasks.get(id)!.data.title);
  });

  // Intended: an action added on one device under a group that another device deleted at the same time must not
  // silently disappear: it should end up visible somewhere (or consistently in the trash with its parent).
  // Was: its parentId pointed at a deleted task, so buildModel never walked it. It was live in model.tasks but had
  // no info entry and appeared in no outline, flagged, tag or forecast view: unreachable forever.
  test("an action added under a group deleted on another device stays reachable", async () => {
    const t = await s.signup("orphan-group@example.com");
    const a = device(s.base, t), b = device(s.base, t);
    const g = addTask(a.store, a.model(), { title: "Group" });
    addTask(a.store, a.model(), { title: "old child", parentId: g });
    await a.store.sync(); await b.store.sync();

    deleteItems(a.store, a.model(), g);
    addTask(b.store, b.model(), { title: "new child", parentId: g });
    await a.store.sync(); await b.store.sync(); await a.store.sync();

    assert.deepEqual(unreachable(a.model()), []);
    assert.deepEqual(unreachable(b.model()), []);
  });

  // Intended: same as above for projects: an action added to a project that another device deleted concurrently
  // must not vanish. Was: container "p:<deleted>" was never walked, so the action had no info and no view showed it.
  test("an action added to a project deleted on another device stays reachable", async () => {
    const t = await s.signup("orphan-project@example.com");
    const a = device(s.base, t), b = device(s.base, t);
    const p = addProject(a.store, a.model(), { name: "Garage" });
    await a.store.sync(); await b.store.sync();

    deleteItems(a.store, a.model(), p);
    addTask(b.store, b.model(), { title: "sweep floor", projectId: p });
    await a.store.sync(); await b.store.sync(); await a.store.sync();

    assert.deepEqual(unreachable(a.model()), []);
    assert.deepEqual(unreachable(b.model()), []);
  });

  // Intended: concurrent indents must never make an action its own ancestor; at worst one indent loses.
  // Was: B nests X under Y while A nests Y under X. Last-write-wins per record kept both parent links,
  // giving X -> Y -> X. Neither was reachable from any root, so both actions (and anything under them) vanished;
  // descendants() on either would also recurse forever (toggleComplete/deleteItems stack overflow).
  test("concurrent indents on two devices don't create a cycle that hides both actions", async () => {
    const t = await s.signup("cycle@example.com");
    let clock = 1_000;
    const a = device(s.base, t, { now: () => clock }), b = device(s.base, t, { now: () => clock });
    const x = addTask(a.store, a.model(), { title: "X" });
    const y = addTask(a.store, a.model(), { title: "Y" });
    await a.store.sync(); await b.store.sync();

    clock = 2_000;                       // B: move X below Y, then indent X under Y
    move(b.store, b.model(), x, 1);
    indent(b.store, b.model(), x);
    clock = 3_000;                       // A (hasn't seen B yet): indent Y under X
    indent(a.store, a.model(), y);
    await b.store.sync(); await a.store.sync(); await b.store.sync();

    assert.deepEqual(unreachable(a.model()), []);
    assert.deepEqual(unreachable(b.model()), []);
  });
});

describe("counterexamples: server restored from a snapshot", () => {
  // Intended: after the server is restored, every device notices and re-uploads what the server lost, and pulls
  // everything it missed. Was: reset was only detected when a device's cursor was ahead of the server's seq. If
  // another device synced first and pushed the seq past this device's cursor, the restore went unnoticed:
  // "after snapshot" was never re-uploaded (lost for every other device) and the other device's earliest new
  // record (seq <= this device's old cursor) was never pulled by this device.
  test("a restore is still detected after another device has synced to the restored server", async () => {
    const s1: Server = await startServer({ allowSignup: true });
    const token = await s1.signup();
    const disk = memoryPersistence();
    const a = device(s1.base, token, { persistence: disk });
    addTask(a.store, a.model(), { title: "before snapshot" });
    await a.store.sync();
    const snapshot = backupDatabase(s1.app.db, path.join(s1.dir, "backups"));
    const kept = path.join(path.dirname(s1.dir), `horizon-counter-restore-${Date.now()}.db`);
    fs.copyFileSync(snapshot, kept);
    addTask(a.store, a.model(), { title: "after snapshot" });
    await a.store.sync();
    a.store.close();
    await s1.close();

    const s2: Server = await startServer({ dbPath: kept });
    try {
      const token = await s2.login(); // restoring revokes every session: sign in again
      const b = device(s2.base, token);       // another device, first to talk to the restored server
      await b.store.sync();
      for (const title of ["b1", "b2", "b3"]) addTask(b.store, b.model(), { title });
      await b.store.sync();

      const again = device(s2.base, token, { persistence: disk });
      await again.store.open();
      await again.store.sync();
      await b.store.sync();

      const all = ["after snapshot", "b1", "b2", "b3", "before snapshot"];
      assert.deepEqual(again.titles(), all);
      assert.deepEqual(b.titles(), all);
    } finally {
      await s2.close();
      for (const ext of ["", "-wal", "-shm", ".history"]) fs.rmSync(kept + ext, { force: true });
    }
  });
});
