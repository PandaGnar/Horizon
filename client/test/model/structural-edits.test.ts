import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { outlineRows } from "../../src/views.ts";
import { addTask, addProject, move, toggleComplete } from "../../src/ops.ts";
import type { TaskData } from "../../src/types.ts";

// Monday, Nov 2 2026, 9:00 local.
const NOW = new Date(2026, 10, 2, 9, 0);

function setup() {
  const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
  const model = () => buildModel(store.records.values(), NOW);
  const task = (id: string, data: Partial<TaskData>) => store.create<Partial<TaskData>>("task", { title: id, ...data }, id);
  const titles = (root = "inbox") =>
    outlineRows(model(), root, "all", new Set(), new Set()).map(r => "  ".repeat(r.depth) + model().tasks.get(r.id)!.data.title);
  return { store, model, task, titles };
}

describe("counterexamples (round 2): structural edits", () => {
  // Intended (settle() doc in ops.ts): a structural edit stores repairs *before* it can break one link of a
  // repaired parent cycle, so "nothing else jumps". Was: orderAfter() renumbers siblings when their order gap is
  // used up (equal orders are common: two devices appending offline), and renumbering goes through place(), which
  // writes the cycle member's repaired parentId: null without settling the rest of its cycle. Here the cycle spans
  // two projects (whole-record LWW can leave a nested action with a stale projectId): X shows at the top of P1, Y at
  // the top of P2. Adding an action in P1 after A breaks X's link only, so Y silently jumps out of P2 and nests
  // under X in P1, although the user only added an action.
  test("adding an action next to a cycle member doesn't make the rest of the cycle jump into another project", () => {
    const { store, model, task, titles } = setup();
    const p1 = addProject(store, model(), { name: "P1" });
    const p2 = addProject(store, model(), { name: "P2" });
    task("A", { projectId: p1, order: 1 });
    task("X", { projectId: p1, parentId: "Y", order: 1 }); // equal order: two devices appended concurrently
    task("Y", { projectId: p2, parentId: "X", order: 1 });
    assert.deepEqual([titles(`p:${p1}`), titles(`p:${p2}`)], [["A", "X"], ["Y"]]);

    addTask(store, model(), { title: "new" }, "A");

    assert.deepEqual(titles(`p:${p2}`), ["Y"], "Y must stay in P2");
    assert.deepEqual(titles(`p:${p1}`), ["A", "new", "X"]);
  });

  // Intended (settle() doc): repairs are stored so that the edited actions, and the rest of any cycle they're in,
  // don't jump. write()'s doc: a needless write "could override another device's concurrent edit to the same
  // record". Was: settle() stores *every* repair in the model as soon as one involved action is repaired, so moving
  // one orphan (parent gone) also rewrites an unrelated orphan in another project that the user never touched.
  // Under whole-record LWW that write discards a concurrent edit to it from another device (see the sync
  // counterexample), and if the missing parent is later restored (undo of a delete elsewhere), the unrelated action
  // no longer goes back under it.
  test("moving one orphaned action doesn't rewrite an unrelated orphan elsewhere", () => {
    const { store, model, task } = setup();
    const p = addProject(store, model(), { name: "P" });
    task("B", { order: 1 });
    task("Y", { parentId: "gone-1", order: 2 });       // orphan in the inbox
    task("R", { projectId: p, parentId: "gone-2" });   // unrelated orphan in project P
    assert.deepEqual([...model().repaired].sort(), ["R", "Y"]);
    const before = store.records.get("R");

    assert.equal(move(store, model(), "Y", -1), true);

    assert.equal(store.records.get("R"), before, "R was neither edited nor involved, so it must not be rewritten");
  });

  // Intended: Alt+Down moves an action exactly one place down. Was: move() swaps the two order values, but when the
  // moved action lands on an order value that a further sibling also has (equal orders come from two devices
  // appending at the same time), the id tie-break decides, and the action can jump two places.
  test("moving down past one sibling moves exactly one place, even next to equal order values", () => {
    const { store, model, task, titles } = setup();
    task("Z", { order: 1 });
    task("B", { order: 2 });
    task("C", { order: 2 }); // appended concurrently with B on another device
    assert.deepEqual(titles(), ["Z", "B", "C"]);

    assert.equal(move(store, model(), "Z", 1), true);

    assert.deepEqual(titles(), ["B", "Z", "C"]);
  });

  // Intended (write() doc): nothing is written when no field actually changes, because a needless whole-record write
  // can override another device's concurrent edit. Records from older versions may lack fields (schema.ts fills
  // them in for the model). Was: write() compares the raw stored data, so a missing completedAt (undefined) differs
  // from null, and un-checking an action that is done only through its group rewrites it although nothing changes.
  test("un-checking an action whose stored record lacks completedAt doesn't rewrite it", () => {
    const { store, model, task } = setup();
    task("G", { completedAt: "2026-11-01T10:00:00.000Z" });
    store.create("task", { title: "c", parentId: "G", order: 1 }, "c"); // older record: no completedAt field at all
    assert.equal(model().info.get("c")!.done, true);
    const before = store.records.get("c");

    toggleComplete(store, model(), "c");

    assert.equal(model().info.get("c")!.done, false);
    assert.equal(store.records.get("c"), before, "c's completedAt is already empty");
  });
});
