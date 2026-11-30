import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import type { TaskData } from "../../src/types.ts";

const settle = () => new Promise(r => setTimeout(r, 0));

describe("counterexamples (round 2): two tabs sharing one storage", () => {
  // Intended: an edit saved locally stays pending until it has been sent, whichever tab made it ("Every edit lands in
  // memory and local storage immediately, is marked dirty, and is pushed"). Two tabs share one IndexedDB (here: one
  // persistence). Was: Persistence.save() replaces the whole stored dirty list with the saving tab's own list, so
  // tab B's next save drops tab A's unsent edit from it. If tab A closes before it syncs, the edit is on disk but no
  // longer pending: after a reload it is never uploaded, and other devices never see it.
  test("an unsent edit from one tab is still pending after another tab saves", async () => {
    const shared = memoryPersistence();
    const tabA = new Store({ token: "", persistence: shared, autoSync: false });
    const tabB = new Store({ token: "", persistence: shared, autoSync: false });
    await tabA.open(); await tabB.open();

    const x = tabA.create<Partial<TaskData>>("task", { title: "typed in tab A" });
    await settle();
    tabA.close(); // closed before it could sync
    const y = tabB.create<Partial<TaskData>>("task", { title: "typed in tab B" });
    await settle();
    tabB.close();

    const reloaded = new Store({ token: "", persistence: shared, autoSync: false });
    await reloaded.open();
    assert.ok(reloaded.records.has(x), "tab A's edit is on disk");
    assert.deepEqual(shared.snapshot().dirty.sort(), [x, y].sort(), "both edits still need sending");
    assert.equal(reloaded.status.pending, 2);
  });
});
