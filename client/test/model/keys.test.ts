import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel, childrenOf, rootOf } from "../../src/model.ts";
import { outlineRows, groupedRows, inboxCount, remainingWithTag } from "../../src/views.ts";
import { addProject, deleteItems, indent, markReviewed, move, moveToProject, toggleComplete } from "../../src/ops.ts";
import { rank } from "../../src/fuzzy.ts";
import type { TaskData } from "../../src/types.ts";

// Monday, Nov 2 2026, 9:00 local.
const NOW = new Date(2026, 10, 2, 9, 0);

function setup() {
  const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
  const model = () => buildModel(store.records.values(), NOW);
  const task = (id: string, data: Partial<TaskData> = {}) => store.create<Partial<TaskData>>("task", { title: id, ...data }, id);
  const titles = (root = "inbox") =>
    outlineRows(model(), root, "all", new Set(), new Set()).map(r => "  ".repeat(r.depth) + model().tasks.get(r.id)!.data.title);
  return { store, model, task, titles };
}

describe("action ids that look like container keys", () => {
  test("an action called \"inbox\" is an ordinary action, and can be a group", () => {
    const { model, task, titles } = setup();
    task("inbox", { order: 1 });
    task("other", { order: 2 });
    task("kid", { parentId: "inbox" });
    assert.deepEqual(titles(), ["inbox", "  kid", "other"]);
    assert.deepEqual(childrenOf(model(), "inbox").map(t => t.id), ["kid"]);
    assert.deepEqual(rootOf(model(), null).map(t => t.id), ["inbox", "other"]);
  });

  test("actions called \"p:<id>\" and \"t:<id>\" don't stand for a project or for each other", () => {
    const { store, model, task, titles } = setup();
    const p = addProject(store, model(), { name: "P" });
    task(`p:${p}`, { projectId: p, order: 1 });
    task("x", { projectId: p, order: 2 });
    task("t:x", { projectId: p, order: 3 });
    task("under-x", { parentId: "x" });
    task("under-tx", { parentId: "t:x" });
    assert.deepEqual(titles(`p:${p}`), [`p:${p}`, "x", "  under-x", "t:x", "  under-tx"]);
    assert.deepEqual(rootOf(model(), p).map(t => t.id), [`p:${p}`, "x", "t:x"]);
  });

  test("deleting or completing the action called \"inbox\" affects only it, not the whole inbox", () => {
    const { store, model, task } = setup();
    task("inbox", { order: 1 });
    task("other", { order: 2 });
    toggleComplete(store, model(), "inbox");
    assert.equal(model().info.get("other")!.done, false);
    assert.deepEqual(deleteItems(store, model(), "inbox"), ["inbox"]);
    assert.deepEqual([...model().tasks.keys()], ["other"]);
  });

  test("moving the action called \"inbox\" to a project takes only its own children", () => {
    const { store, model, task, titles } = setup();
    const p = addProject(store, model(), { name: "P" });
    task("inbox", { order: 1 });
    task("other", { order: 2 });
    task("kid", { parentId: "inbox" });
    moveToProject(store, model(), "inbox", p);
    assert.deepEqual(titles(), ["other"]);
    assert.deepEqual(titles(`p:${p}`), ["inbox", "  kid"]);
  });

  test("indenting under the action called \"inbox\" appends after its existing children", () => {
    const { store, model, task, titles } = setup();
    task("inbox", { order: 1 });
    task("kid", { parentId: "inbox", order: 5 });
    task("next", { order: 2 });
    assert.equal(indent(store, model(), "next"), true);
    assert.deepEqual(titles(), ["inbox", "  kid", "  next"]);
  });

  test("a project whose id is \"inbox\" gets its own heading in flat lists", () => {
    const { store, model, task } = setup();
    store.create("project", { name: "Garden", order: 1 }, "inbox");
    task("loose", { flagged: true });
    task("planted", { projectId: "inbox", flagged: true });
    const rows = groupedRows(model(), (_id, i) => i.flagged);
    assert.deepEqual(rows.filter(r => r.kind === "header").map(r => r.kind === "header" && r.label), ["Inbox", "Garden"]);
  });
});

describe("sidebar counts", () => {
  test("the inbox count includes actions inside inbox groups, and not done ones or open groups", () => {
    const { store, model, task } = setup();
    const p = addProject(store, model(), { name: "P" });
    task("G", { order: 1 });
    task("g1", { parentId: "G" });
    task("g2", { parentId: "G", completedAt: "2026-11-01T10:00:00.000Z" });
    task("A", { order: 2 });
    task("D", { order: 3, completedAt: "2026-11-01T10:00:00.000Z" });
    task("in project", { projectId: p });
    assert.equal(inboxCount(model()), 2); // g1, A
  });

  test("remainingWithTag counts open actions with the tag, through groups, and leaves out done ones", () => {
    const { model, task, store } = setup();
    const tag = store.create("tag", { name: "home", order: 1 });
    task("G", { tagIds: [tag] });
    task("g1", { parentId: "G" });
    task("g2", { parentId: "G", completedAt: "2026-11-01T10:00:00.000Z" });
    task("own", { tagIds: [tag] });
    task("own done", { tagIds: [tag], completedAt: "2026-11-01T10:00:00.000Z" });
    task("untagged");
    assert.equal(remainingWithTag(model(), tag), 2); // g1, own
  });
});

describe("edits next to equal order values", () => {
  test("moving up past one sibling moves exactly one place when the sibling above it ties", () => {
    const { store, model, task, titles } = setup();
    task("A", { order: 1 });
    task("B", { order: 1 });
    task("Z", { order: 2 });
    assert.deepEqual(titles(), ["A", "B", "Z"]);
    assert.equal(move(store, model(), "Z", -1), true);
    assert.deepEqual(titles(), ["A", "Z", "B"]);
  });

  test("a plain move writes only the two swapped actions", () => {
    const { store, model, task } = setup();
    task("A", { order: 1 });
    task("B", { order: 2 });
    task("C", { order: 3 });
    const before = store.records.get("A");
    assert.equal(move(store, model(), "C", -1), true);
    assert.equal(store.records.get("A"), before);
  });

  test("settling an edited cycle member stores the rest of its cycle, but not other repairs", () => {
    const { store, model, task, titles } = setup();
    task("A", { order: 1 });
    task("X", { parentId: "Y", order: 2 });
    task("Y", { parentId: "X", order: 3 });
    task("R", { parentId: "gone", order: 4 });
    const before = store.records.get("R");
    assert.equal(move(store, model(), "X", -1), true);
    assert.deepEqual(titles(), ["X", "A", "Y", "R"]);
    assert.equal((store.records.get("Y")!.data as TaskData).parentId, null);
    assert.equal(store.records.get("R"), before);
  });
});

describe("writes compare with what the app shows", () => {
  test("marking a project reviewed stores the date even if the stored record had none", () => {
    const { store } = setup();
    store.create("project", { name: "Old" }, "P"); // older record: no lastReviewed
    const today = new Date().toISOString().slice(0, 10);
    markReviewed(store, "P", today);
    assert.equal((store.records.get("P")!.data as { lastReviewed?: string }).lastReviewed, today);
  });
});

describe("command palette ranking with spaces", () => {
  test("spaces in the text don't matter either, and word starts still beat mid-word matches", () => {
    assert.deepEqual(rank("kitchen", ["Backitchen", "Kit chen"], s => s), ["Kit chen", "Backitchen"]);
    assert.deepEqual(rank("chen", ["Kit chen", "Kitchen"], s => s), ["Kit chen", "Kitchen"]);
  });
});
