// Keyboard outlining over what the screen shows: tree-view navigation (←/→), collapse all, and indent/move that
// skip siblings the filter hides.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { outlineRows, parentRow, firstChildRow, shownAncestor, groupsUnder, type Filter } from "../../src/views.ts";
import { addTask, toggleComplete, indent, move } from "../../src/ops.ts";
import type { TaskData } from "../../src/types.ts";

// Monday, Nov 2 2026, 9:00 local.
const NOW = new Date(2026, 10, 2, 9, 0);

function setup() {
  const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
  const model = () => buildModel(store.records.values(), NOW);
  const add = (title: string, fields = {}, after?: string) => addTask(store, model(), { title, ...fields }, after);
  const rows = (filter: Filter = "all", collapsed = new Set<string>()) => outlineRows(model(), "inbox", filter, collapsed, new Set());
  const titles = (filter: Filter = "all") => rows(filter).map(r => "  ".repeat(r.depth) + model().tasks.get(r.id)!.data.title);
  /** What the screen shows, as App passes it to indent/move. */
  const shownIn = (filter: Filter) => { const ids = new Set(rows(filter).map(r => r.id)); return (id: string) => ids.has(id); };
  return { store, model, add, rows, titles, shownIn };
}

describe("tree navigation over the shown rows", () => {
  test("parentRow finds the group a row sits in, at any depth; a top-level row has none", () => {
    const { add, rows } = setup();
    const a = add("A"); const a1 = add("A1", { parentId: a }); const a1x = add("A1x", { parentId: a1 }); const a2 = add("A2", { parentId: a });
    const b = add("B");
    const r = rows();
    assert.equal(parentRow(r, a1x), a1);
    assert.equal(parentRow(r, a2), a, "skips the deeper rows of the sibling above");
    assert.equal(parentRow(r, a1), a);
    assert.equal(parentRow(r, b), null);
    assert.equal(parentRow(r, a), null);
    assert.equal(parentRow(r, "missing"), null);
  });

  test("firstChildRow is the next row when it's one level deeper, else none", () => {
    const { add, rows } = setup();
    const a = add("A"); const a1 = add("A1", { parentId: a }); const b = add("B");
    assert.equal(firstChildRow(rows(), a), a1);
    assert.equal(firstChildRow(rows(), a1), null);
    assert.equal(firstChildRow(rows(), b), null);
    assert.equal(firstChildRow(rows("all", new Set([a])), a), null, "a collapsed group shows no children");
  });

  test("firstChildRow skips children the filter hides", () => {
    const { store, model, add, rows } = setup();
    const a = add("A"); const a1 = add("A1", { parentId: a }); const a2 = add("A2", { parentId: a });
    toggleComplete(store, model(), a1);
    assert.equal(firstChildRow(rows("remaining"), a), a2);
  });
});

describe("collapsing hides the selection only behind a shown row", () => {
  test("shownAncestor is the outermost collapsed group above an action, or the action itself", () => {
    const { add, model } = setup();
    const a = add("A"); const a1 = add("A1", { parentId: a }); const a1x = add("A1x", { parentId: a1 });
    const m = model();
    assert.equal(shownAncestor(m, a1x, new Set()), a1x);
    assert.equal(shownAncestor(m, a1x, new Set([a1])), a1);
    assert.equal(shownAncestor(m, a1x, new Set([a, a1])), a, "the outermost collapsed group wins");
    assert.equal(shownAncestor(m, a1, new Set([a1])), a1, "collapsing a group doesn't hide the group itself");
    assert.equal(shownAncestor(m, a, new Set([a])), a);
  });

  test("groupsUnder lists every group in a container, nested ones too, and nothing from elsewhere", () => {
    const { add, model } = setup();
    const a = add("A"); const a1 = add("A1", { parentId: a }); add("A1x", { parentId: a1 }); add("B");
    const c = add("C"); add("C1", { parentId: c });
    assert.deepEqual(groupsUnder(model(), "inbox").sort(), [a, a1, c].sort());
    assert.deepEqual(groupsUnder(model(), "p:none"), []);
  });
});

describe("indent and move skip what the filter hides", () => {
  // Was: with completed actions hidden (the default "Remaining" filter), Tab nested the action under the hidden,
  // completed action above it, where it inherited "done" and vanished from the screen.
  test("indent nests under the shown action above, not a hidden completed one", () => {
    const { store, model, add, titles, shownIn } = setup();
    const a = add("A"); const done = add("Done"); const b = add("B");
    toggleComplete(store, model(), done);
    assert.deepEqual(titles("remaining"), ["A", "B"]);
    assert.equal(indent(store, model(), b, shownIn("remaining")), true);
    assert.equal((store.records.get(b)!.data as TaskData).parentId, a);
    assert.deepEqual(titles("remaining"), ["A", "  B"]);
  });

  test("indent with only hidden actions above does nothing", () => {
    const { store, model, add, titles, shownIn } = setup();
    const done = add("Done"); const b = add("B");
    toggleComplete(store, model(), done);
    const before = store.records.get(b);
    assert.equal(indent(store, model(), b, shownIn("remaining")), false);
    assert.equal(store.records.get(b), before, "nothing written");
    assert.deepEqual(titles("remaining"), ["B"]);
  });

  // Was: Alt+↑ swapped with the hidden completed action, so on screen nothing moved.
  test("move swaps with the next shown sibling, past hidden ones", () => {
    const { store, model, add, titles, shownIn } = setup();
    add("A"); const done = add("Done"); const b = add("B");
    toggleComplete(store, model(), done);
    assert.equal(move(store, model(), b, -1, shownIn("remaining")), true);
    assert.deepEqual(titles("remaining"), ["B", "A"]);
    assert.deepEqual(titles("all"), ["B", "Done", "A"], "the hidden action stays between them");
    assert.equal(move(store, model(), b, 1, shownIn("remaining")), true);
    assert.deepEqual(titles("all"), ["A", "Done", "B"]);
  });

  test("move stops at the first or last shown sibling even with hidden ones beyond", () => {
    const { store, model, add, shownIn } = setup();
    const done1 = add("Done1"); const a = add("A"); const b = add("B"); const done2 = add("Done2");
    toggleComplete(store, model(), done1); toggleComplete(store, model(), done2);
    assert.equal(move(store, model(), a, -1, shownIn("remaining")), false);
    assert.equal(move(store, model(), b, 1, shownIn("remaining")), false);
  });

  test("move past a hidden sibling still moves exactly one shown place when orders tie inside the range", () => {
    const { store, model, add, titles, shownIn } = setup();
    const a = add("A"); const done = add("Done"); const b = add("B"); const c = add("C");
    toggleComplete(store, model(), done);
    // Done and B share an order value (two devices appending at once); A sits below both.
    store.update<TaskData>(a, { order: 1 }); store.update<TaskData>(done, { order: 2 }); store.update<TaskData>(b, { order: 2 }); store.update<TaskData>(c, { order: 3 });
    const shown = titles("remaining");
    assert.deepEqual(shown.slice(0, 1), ["A"]);
    const ids = outlineRows(model(), "inbox", "remaining", new Set(), new Set()).map(r => r.id);
    const second = ids[1];
    assert.equal(move(store, model(), second, -1, shownIn("remaining")), true);
    const after = outlineRows(model(), "inbox", "remaining", new Set(), new Set()).map(r => r.id);
    assert.deepEqual(after, [second, a, ...ids.slice(2)]);
  });

  test("without a predicate, indent and move behave as before (every sibling counts)", () => {
    const { store, model, add, titles } = setup();
    add("A"); const done = add("Done"); const b = add("B");
    toggleComplete(store, model(), done);
    assert.equal(move(store, model(), b, -1), true);
    assert.deepEqual(titles("all"), ["A", "B", "Done"]);
  });
});
