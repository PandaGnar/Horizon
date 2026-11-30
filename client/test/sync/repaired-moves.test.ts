import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore -- plain JS test helper shared with the server tests
import { startServer } from "../../../server/test/helpers.mjs";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { addTask, move } from "../../src/ops.ts";
import type { TaskData } from "../../src/types.ts";

type Server = Awaited<ReturnType<typeof startServer>>;
const NOW = new Date(2026, 10, 2, 9, 0);

function device(base: string, token: string, clock: { t: number }) {
  const store = new Store({ token, baseUrl: base, persistence: memoryPersistence(), autoSync: false, now: () => clock.t });
  const model = () => buildModel(store.records.values(), NOW);
  return { store, model };
}

describe("counterexamples (round 2): multi-device", () => {
  let s: Server;
  before(async () => { s = await startServer({ allowSignup: true }); });
  after(() => s.close());

  // Intended: an edit made on device A survives when device B, later, edits something else: B never touched the
  // record, so B must not write it (write()'s doc says exactly this about needless writes). Was: B moved one
  // orphaned action (its parent is gone), and settle() then stored every repair in B's model, including an
  // unrelated orphan R in another project. B's whole-record write of R carried B's stale title with a later
  // timestamp, so A's rename of R was lost on both devices.
  test("moving one repaired action on B doesn't undo A's rename of an unrelated one", async () => {
    const tok = await s.signup("settle-lww@example.com");
    const ca = { t: 1_000 }, cb = { t: 1_000 };
    const a = device(s.base, tok, ca), b = device(s.base, tok, cb);
    addTask(a.store, a.model(), { title: "B1" });
    const y = addTask(a.store, a.model(), { title: "Y" });
    const r = addTask(a.store, a.model(), { title: "R" });
    // Both lost their parents (e.g. concurrent delete of a group on another device): both are shown repaired.
    a.store.update<TaskData>(y, { parentId: "gone-1" });
    a.store.update<TaskData>(r, { parentId: "gone-2" });
    await a.store.sync(); await b.store.sync();

    ca.t = 2_000;
    a.store.update<TaskData>(r, { title: "R renamed on A" });
    await a.store.sync();

    cb.t = 3_000; // B hasn't synced A's rename yet
    assert.equal(move(b.store, b.model(), y, -1), true);
    await b.store.sync(); await a.store.sync();

    assert.equal(a.model().tasks.get(r)!.data.title, "R renamed on A");
    assert.equal(b.model().tasks.get(r)!.data.title, "R renamed on A");
  });
});
