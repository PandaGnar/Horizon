import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { outlineRows, groupedRows, tagRows, hasTag, forecastRows, reviewRows, folderRows, type Row } from "../../src/views.ts";
import {
  addTask, addProject, addFolder, addTag, toggleComplete, indent, outdent, move, moveToProject, deleteItems, restoreItems,
  markReviewed,
} from "../../src/ops.ts";
import type { TaskData } from "../../src/types.ts";

// Monday, Nov 2 2026, 9:00 local.
const NOW = new Date(2026, 10, 2, 9, 0);

function setup() {
  const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
  const model = () => buildModel(store.records.values(), NOW);
  const titles = (root = "inbox", filter: "remaining" | "available" | "all" = "all", keep = new Set<string>()) =>
    outlineRows(model(), root, filter, new Set(), keep).map(r => "  ".repeat(r.depth) + model().tasks.get(r.id)!.data.title);
  const add = (title: string, fields = {}, after?: string) => addTask(store, model(), { title, ...fields }, after);
  const info = (id: string) => model().info.get(id)!;
  return { store, model, titles, add, info };
}

describe("outline ordering", () => {
  test("actions appear in the order they were added", () => {
    const { add, titles } = setup();
    add("A"); add("B"); add("C");
    assert.deepEqual(titles(), ["A", "B", "C"]);
  });

  test("adding after an action inserts it directly below", () => {
    const { add, titles } = setup();
    const a = add("A"); const c = add("C");
    add("B", {}, a);
    const b2 = add("B2", {}, a);
    assert.deepEqual(titles(), ["A", "B2", "B", "C"]);
    add("B3", {}, b2);
    assert.deepEqual(titles(), ["A", "B2", "B3", "B", "C"]);
    add("D", {}, c);
    assert.deepEqual(titles(), ["A", "B2", "B3", "B", "C", "D"]);
  });

  test("adding after a nested action puts it in the same group and project, directly below", () => {
    const { store, model, add, titles } = setup();
    const p = addProject(store, model(), { name: "P" });
    const g = add("G", { projectId: p }); const c1 = add("c1", { parentId: g }); const c3 = add("c3", { parentId: g });
    add("B", { projectId: p });
    // The anchor decides parent and project; fields passed in for those are overridden.
    const c2 = add("c2", { parentId: null, projectId: null }, c1);
    assert.deepEqual([model().tasks.get(c2)!.data.parentId, model().tasks.get(c2)!.data.projectId], [g, p]);
    const c4 = add("c4", {}, c3);
    assert.deepEqual(model().children.get(g)!.map(t => t.id), [c1, c2, c3, c4]);
    assert.deepEqual(titles(`p:${p}`), ["G", "  c1", "  c2", "  c3", "  c4", "B"]);
  });

  test("an action added inside a group takes the group's project", () => {
    const { store, model, add } = setup();
    const p = addProject(store, model(), { name: "P" });
    const g = add("G", { projectId: p });
    const c = add("c", { parentId: g });
    assert.equal((store.records.get(c)!.data as TaskData).projectId, p);
  });

  test("many inserts at the same spot keep their order", () => {
    const { add, titles } = setup();
    let prev = add("first"); add("last");
    const expected = ["first"];
    for (let n = 1; n <= 80; n++) { prev = add(`#${n}`, {}, prev); expected.push(`#${n}`); }
    expected.push("last");
    assert.deepEqual(titles(), expected);
  });

  test("indent nests under the action above, at the end of its children", () => {
    const { store, model, add, titles } = setup();
    const a = add("A"); add("A1", { parentId: a }); const b = add("B"); add("C");
    assert.equal(indent(store, model(), b), true);
    assert.deepEqual(titles(), ["A", "  A1", "  B", "C"]);
  });

  test("the first action can't be indented", () => {
    const { store, model, add, titles } = setup();
    const a = add("A"); add("B");
    assert.equal(indent(store, model(), a), false);
    assert.deepEqual(titles(), ["A", "B"]);
  });

  test("outdent places the action right after its former parent", () => {
    const { store, model, add, titles } = setup();
    const a = add("A"); add("A1", { parentId: a }); const a2 = add("A2", { parentId: a }); add("B");
    assert.equal(outdent(store, model(), a2), true);
    assert.deepEqual(titles(), ["A", "  A1", "A2", "B"]);
  });

  test("outdenting from two levels deep moves the action under its grandparent, right after its former parent", () => {
    const { store, model, add, titles } = setup();
    const a = add("A"); const b = add("B", { parentId: a }); const c = add("C", { parentId: b }); add("D", { parentId: a });
    assert.equal(outdent(store, model(), c), true);
    assert.equal((store.records.get(c)!.data as TaskData).parentId, a);
    assert.deepEqual(titles(), ["A", "  B", "  C", "  D"]);
    assert.equal(outdent(store, model(), a), false);
  });

  test("move up and down swaps with the neighbour and stops at the edges", () => {
    const { store, model, add, titles } = setup();
    const a = add("A"); const b = add("B"); const c = add("C");
    assert.equal(move(store, model(), c, -1), true);
    assert.deepEqual(titles(), ["A", "C", "B"]);
    assert.equal(move(store, model(), a, -1), false);
    assert.equal(move(store, model(), b, 1), false);
    assert.equal(move(store, model(), a, 1), true);
    assert.deepEqual(titles(), ["C", "A", "B"]);
  });

  test("moving swaps neighbours even when they have equal order values", () => {
    const { store, model, add } = setup();
    const a = add("A"); const b = add("B"); const c = add("C");
    store.update<TaskData>(a, { order: 5 }); store.update<TaskData>(b, { order: 5 }); store.update<TaskData>(c, { order: 6 });
    const [first, second, third] = model().children.get("inbox")!.map(t => t.id);
    assert.equal(third, c);
    assert.equal(move(store, model(), second, -1), true);
    assert.deepEqual(model().children.get("inbox")!.map(t => t.id), [second, first, c]);
    assert.equal(move(store, model(), first, -1), true);
    assert.deepEqual(model().children.get("inbox")!.map(t => t.id), [first, second, c]);
  });

  test("moving to a project carries nested actions along and stores their new project", () => {
    const { store, model, add, titles } = setup();
    const p = addProject(store, model(), { name: "Kitchen" });
    const a = add("A"); const a1 = add("A1", { parentId: a }); const a2 = add("A2", { parentId: a1 }); add("B");
    moveToProject(store, model(), a, p);
    assert.deepEqual(titles(), ["B"]);
    assert.deepEqual(titles(`p:${p}`), ["A", "  A1", "    A2"]);
    const stored = (id: string) => store.records.get(id)!.data as TaskData;
    assert.deepEqual([a, a1, a2].map(id => stored(id).projectId), [p, p, p]);
    assert.deepEqual([a, a1, a2].map(id => stored(id).parentId), [null, a, a1]);
    // Moving a nested action takes it out of its group, to the top level of the target.
    moveToProject(store, model(), a1, null);
    assert.deepEqual([stored(a1).parentId, stored(a1).projectId, stored(a2).projectId], [null, null, null]);
    assert.deepEqual(titles(), ["B", "A1", "  A2"]);
  });
});

describe("availability", () => {
  test("in a parallel project every remaining action is available", () => {
    const { store, model, add, info } = setup();
    const p = addProject(store, model(), { name: "P", kind: "parallel" });
    const ids = ["A", "B", "C"].map(t => add(t, { projectId: p }));
    assert.deepEqual(ids.map(id => info(id).available), [true, true, true]);
  });

  test("in a sequential project only the first remaining action is available", () => {
    const { store, model, add, info } = setup();
    const p = addProject(store, model(), { name: "P", kind: "sequential" });
    const [a, b, c] = ["A", "B", "C"].map(t => add(t, { projectId: p }));
    assert.deepEqual([a, b, c].map(id => info(id).available), [true, false, false]);
    assert.equal(info(b).blocked, true);
    toggleComplete(store, model(), a);
    assert.deepEqual([a, b, c].map(id => info(id).available), [false, true, false]);
  });

  test("a sequential group inside a parallel project gates only its own children", () => {
    const { store, model, add, info } = setup();
    const p = addProject(store, model(), { name: "P", kind: "parallel" });
    const g = add("Appliances", { projectId: p, kind: "sequential" });
    const g1 = add("Compare", { projectId: p, parentId: g });
    const g2 = add("Order", { projectId: p, parentId: g });
    const x = add("Measure", { projectId: p });
    assert.deepEqual([g1, g2, x].map(id => info(id).available), [true, false, true]);
    assert.equal(info(g).isGroup, true);
    assert.equal(info(g).available, true);
  });

  test("a deferred first action still holds back the rest of a sequential project", () => {
    const { store, model, add, info } = setup();
    const p = addProject(store, model(), { name: "P", kind: "sequential" });
    const a = add("A", { projectId: p, defer: "2026-11-05" });
    const b = add("B", { projectId: p });
    assert.deepEqual([info(a).deferred, info(a).available, info(b).available], [true, false, false]);
  });

  test("on-hold projects make every action unavailable", () => {
    const { store, model, add, info } = setup();
    const p = addProject(store, model(), { name: "P", status: "onhold" });
    assert.equal(info(add("A", { projectId: p })).available, false);
  });

  test("being blocked passes into groups: a group behind an open action, or in an on-hold project", () => {
    const { store, model, add, info } = setup();
    const p = addProject(store, model(), { name: "P", kind: "sequential" });
    add("A", { projectId: p });
    const g = add("G", { projectId: p });
    const g1 = add("g1", { projectId: p, parentId: g });
    assert.deepEqual([info(g).available, info(g1).blocked, info(g1).available], [false, true, false]);
    const h = addProject(store, model(), { name: "H", status: "onhold" });
    const hg = add("HG", { projectId: h });
    const hg1 = add("hg1", { projectId: h, parentId: hg });
    assert.deepEqual([info(hg).available, info(hg1).blocked, info(hg1).available], [false, true, false]);
  });

  test("defer dates: future hides, past or today shows, times are respected, projects pass theirs down", () => {
    const { store, model, add, info } = setup();
    assert.equal(info(add("future", { defer: "2026-11-03" })).deferred, true);
    assert.equal(info(add("today", { defer: "2026-11-02" })).deferred, false);
    assert.equal(info(add("later today", { defer: "2026-11-02T17:00" })).deferred, true);
    assert.equal(info(add("earlier today", { defer: "2026-11-02T08:00" })).deferred, false);
    const p = addProject(store, model(), { name: "P", defer: "2026-11-10" });
    assert.equal(info(add("in deferred project", { projectId: p })).deferred, true);
  });

  test("an action's effective defer date is the later of its own and its project's", () => {
    const { store, model, add, info } = setup();
    const p = addProject(store, model(), { name: "P", defer: "2026-11-10" });
    assert.equal(info(add("own earlier", { projectId: p, defer: "2026-11-03" })).effDefer, "2026-11-10");
    assert.equal(info(add("own later", { projectId: p, defer: "2026-11-20" })).effDefer, "2026-11-20");
  });

  test("a project's flag passes to its actions", () => {
    const { store, model, add, info } = setup();
    const p = addProject(store, model(), { name: "P", flagged: true });
    const q = addProject(store, model(), { name: "Q" });
    assert.equal(info(add("in flagged", { projectId: p })).flagged, true);
    assert.equal(info(add("in plain", { projectId: q })).flagged, false);
  });

  test("due states: overdue, due today, within 3 days is soon, later is later", () => {
    const { add, info } = setup();
    assert.equal(info(add("yesterday", { due: "2026-11-01" })).dueState, "od");
    assert.equal(info(add("today", { due: "2026-11-02" })).dueState, "today");
    assert.equal(info(add("today, later on", { due: "2026-11-02T17:00" })).dueState, "today");
    assert.equal(info(add("today, time passed", { due: "2026-11-02T08:00" })).dueState, "od", "it's 9:00");
    assert.equal(info(add("thursday", { due: "2026-11-05" })).dueState, "soon");
    assert.equal(info(add("next week", { due: "2026-11-09" })).dueState, "later");
    assert.equal(info(add("none")).dueState, null);
  });

  test("a done action has no due state, even when overdue", () => {
    const { store, model, add, info } = setup();
    const a = add("overdue", { due: "2026-11-01" });
    assert.equal(info(a).dueState, "od");
    toggleComplete(store, model(), a);
    assert.equal(info(a).dueState, null);
  });

  test("an action inherits the earlier of its own and its project's due date", () => {
    const { store, model, add, info } = setup();
    const p = addProject(store, model(), { name: "P", due: "2026-11-04" });
    assert.equal(info(add("own later", { projectId: p, due: "2026-11-20" })).effDue, "2026-11-04");
    assert.equal(info(add("own earlier", { projectId: p, due: "2026-11-03" })).effDue, "2026-11-03");
  });
});

describe("completing and filtering", () => {
  test("completing a group completes its children; reopening the group leaves them done", () => {
    const { store, model, add, info } = setup();
    const g = add("G"); const c1 = add("c1", { parentId: g }); const c2 = add("c2", { parentId: g });
    const earlier = "2026-10-01T10:00:00.000Z";
    store.update<TaskData>(c2, { completedAt: earlier });
    toggleComplete(store, model(), g);
    // Stored, not just inherited in the model: the children keep their done state if the group is reopened.
    const completedAt = (id: string) => (store.records.get(id)!.data as TaskData).completedAt;
    assert.ok(completedAt(g));
    assert.equal(completedAt(c1), completedAt(g));
    assert.equal(completedAt(c2), earlier, "an already-done child keeps its completion time");
    toggleComplete(store, model(), g);
    assert.deepEqual([g, c1, c2].map(id => info(id).done), [false, true, true]);
  });

  test("filters: remaining hides done, available also hides deferred and blocked", () => {
    const { store, model, add, titles } = setup();
    const done = add("done"); add("open"); add("deferred", { defer: "2026-12-01" });
    toggleComplete(store, model(), done);
    assert.deepEqual(titles("inbox", "all"), ["done", "open", "deferred"]);
    assert.deepEqual(titles("inbox", "remaining"), ["open", "deferred"]);
    assert.deepEqual(titles("inbox", "available"), ["open"]);
    const p = addProject(store, model(), { name: "P", kind: "sequential" });
    add("first", { projectId: p }); add("blocked", { projectId: p });
    assert.deepEqual(titles(`p:${p}`, "remaining"), ["first", "blocked"]);
    assert.deepEqual(titles(`p:${p}`, "available"), ["first"]);
  });

  test("a group stays in a filtered outline while anything under it is shown, and collapsing hides what's under it", () => {
    const { store, model, add } = setup();
    const g = add("G"); const sub = add("sub", { parentId: g }); const leaf = add("leaf", { parentId: sub }); const x = add("x");
    const done = add("done", { parentId: g });
    toggleComplete(store, model(), done);
    const rows = (filter: "all" | "available", collapsed: string[]) =>
      outlineRows(model(), "inbox", filter, new Set(collapsed), new Set()).map(r => `${r.depth}:${r.id}`);
    assert.deepEqual(rows("available", []), [`0:${g}`, `1:${sub}`, `2:${leaf}`, `0:${x}`]);
    assert.deepEqual(rows("all", [g]), [`0:${g}`, `0:${x}`]);
    assert.deepEqual(rows("all", [sub]), [`0:${g}`, `1:${sub}`, `1:${done}`, `0:${x}`]);
    toggleComplete(store, model(), leaf);
    assert.deepEqual(rows("available", []), [`0:${g}`, `1:${sub}`, `0:${x}`], "sub is now itself the thing to check off");
  });

  test("an action completed this session stays visible until the view changes", () => {
    const { store, model, add, titles } = setup();
    const a = add("A"); add("B");
    toggleComplete(store, model(), a);
    assert.deepEqual(titles("inbox", "remaining", new Set([a])), ["A", "B"]);
  });

  test("deleting an action removes its children too, and restoring brings them all back", () => {
    const { store, model, add, titles } = setup();
    const a = add("A"); add("A1", { parentId: a }); add("B");
    const removed = deleteItems(store, model(), a);
    assert.equal(removed.length, 2);
    assert.deepEqual(titles(), ["B"]);
    restoreItems(store, removed);
    assert.deepEqual(titles(), ["A", "  A1", "B"]);
  });

  test("deleting a project removes its actions; deleting a folder removes its projects and their actions", () => {
    const { store, model, add } = setup();
    const f = addFolder(store, model(), "Home");
    const p = addProject(store, model(), { name: "P", folderId: f });
    const q = addProject(store, model(), { name: "Q", folderId: f });
    const other = addProject(store, model(), { name: "Other" });
    const g = add("G", { projectId: p }); const g1 = add("g1", { parentId: g }); const qa = add("qa", { projectId: q });
    const keep = add("keep", { projectId: other }); const inbox = add("inbox");
    assert.deepEqual(new Set(deleteItems(store, model(), p)), new Set([p, g, g1]));
    restoreItems(store, [p, g, g1]);
    assert.deepEqual(new Set(deleteItems(store, model(), f)), new Set([f, p, g, g1, q, qa]));
    const m = model();
    assert.deepEqual([m.folders.size, m.projects.size, [...m.tasks.keys()].sort()], [0, 1, [keep, inbox].sort()]);
  });
});

describe("projects", () => {
  test("project counts include only leaf actions, and available leaves out deferred ones", () => {
    const { store, model, add } = setup();
    const p = addProject(store, model(), { name: "P", kind: "parallel" });
    const g = add("G", { projectId: p }); add("g1", { projectId: p, parentId: g });
    add("x", { projectId: p, defer: "2026-12-01" });
    const { remaining, available } = model().projectInfo.get(p)!;
    assert.deepEqual([remaining, available], [2, 1]);
  });

  test("a new project's first review is one interval after it's created", () => {
    const { store, model } = setup();
    const p = addProject(store, model(), { name: "P" });
    assert.deepEqual([model().projectInfo.get(p)!.nextReview, model().projectInfo.get(p)!.reviewDue], ["2026-11-09", false]);
  });

  test("reviews come due after the interval and reset when marked reviewed", () => {
    const { store, model } = setup();
    const p = addProject(store, model(), { name: "P", reviewEvery: 7, lastReviewed: "2026-10-20" });
    assert.equal(model().projectInfo.get(p)!.reviewDue, true);
    markReviewed(store, p, "2026-11-02");
    assert.deepEqual([model().projectInfo.get(p)!.reviewDue, model().projectInfo.get(p)!.nextReview], [false, "2026-11-09"]);
  });

  test("a review is due on its date, not the day before", () => {
    const { store, model } = setup();
    const today = addProject(store, model(), { name: "today", reviewEvery: 7, lastReviewed: "2026-10-26" });
    const tomorrow = addProject(store, model(), { name: "tomorrow", reviewEvery: 7, lastReviewed: "2026-10-27" });
    assert.deepEqual([model().projectInfo.get(today)!.nextReview, model().projectInfo.get(today)!.reviewDue], ["2026-11-02", true]);
    assert.deepEqual([model().projectInfo.get(tomorrow)!.nextReview, model().projectInfo.get(tomorrow)!.reviewDue], ["2026-11-03", false]);
  });

  test("active and on-hold projects come up for review; done and dropped ones don't", () => {
    const { store, model } = setup();
    const ids = (["active", "onhold", "done", "dropped"] as const)
      .map(status => addProject(store, model(), { name: status, status, lastReviewed: "2026-10-01" }));
    assert.deepEqual(ids.map(id => model().projectInfo.get(id)!.reviewDue), [true, true, false, false]);
  });

  test("the review list is sorted by next review date, longest overdue first", () => {
    const { store, model } = setup();
    const recent = addProject(store, model(), { name: "recent", lastReviewed: "2026-10-25" });
    const oldest = addProject(store, model(), { name: "oldest", lastReviewed: "2026-09-01" });
    const middle = addProject(store, model(), { name: "middle", reviewEvery: 30, lastReviewed: "2026-09-20" });
    addProject(store, model(), { name: "not due", lastReviewed: "2026-11-01" });
    // Next reviews: oldest Sep 8, middle Oct 20, recent Nov 1 (sidebar order is recent, oldest, middle).
    assert.deepEqual(reviewRows(model()).map(r => r.id), [oldest, middle, recent]);
  });

  test("projects in folders are listed in folder order, after projects outside any folder", () => {
    const { store, model } = setup();
    const f1 = addFolder(store, model(), "First"); const f2 = addFolder(store, model(), "Second");
    const inF2 = addProject(store, model(), { name: "in f2", folderId: f2 });
    const inF1b = addProject(store, model(), { name: "in f1 b", folderId: f1 });
    const loose = addProject(store, model(), { name: "loose" });
    const inF1a = addProject(store, model(), { name: "in f1 a", folderId: f1, order: 0 });
    store.update(f1, { order: 5 }); // f1 is now after f2
    assert.deepEqual(model().projectOrder.map(p => p.id), [loose, inF2, inF1a, inF1b]);
    assert.deepEqual(folderRows(model(), f1).map(r => r.id), [inF1a, inF1b]);
  });
});

describe("tags", () => {
  test("addTag reuses an existing tag whatever its case, and creates a new one otherwise", () => {
    const { store, model } = setup();
    const phone = addTag(store, model(), "Phone");
    assert.equal(addTag(store, model(), "PHONE"), phone);
    assert.equal(addTag(store, model(), "phone"), phone);
    const errands = addTag(store, model(), "errands");
    assert.notEqual(errands, phone);
    assert.equal(model().tags.size, 2);
  });
});

describe("perspectives", () => {
  const ids = (rows: Row[]) => rows.map(r => (r.kind === "header" ? `[${r.label}]` : r.id));

  test("flat lists are grouped under project headings in outline order, inbox first", () => {
    const { store, model, add } = setup();
    const p = addProject(store, model(), { name: "Kitchen" });
    const q = addProject(store, model(), { name: "Garden" });
    const q1 = add("q1", { projectId: q, flagged: true });
    const p1 = add("p1", { projectId: p, flagged: true });
    const i1 = add("i1", { flagged: true });
    const p2 = add("p2", { projectId: p, flagged: true });
    assert.deepEqual(ids(groupedRows(model(), (_, i) => i.flagged)),
      ["[Inbox]", i1, "[Kitchen]", p1, p2, "[Garden]", q1]);
  });

  test("a tag lists its actions, including those inside a tagged group, but never a group with open actions", () => {
    const { store, model, add } = setup();
    const phone = addTag(store, model(), "phone");
    const a = add("call", { tagIds: [phone] });
    add("untagged");
    const g = add("calls", { tagIds: [phone] }); const g1 = add("g1", { parentId: g }); const g2 = add("g2", { parentId: g });
    const later = add("later", { tagIds: [phone], defer: "2026-12-01" });
    const done = add("done", { tagIds: [phone] });
    toggleComplete(store, model(), done);
    assert.deepEqual(ids(tagRows(model(), phone, "available", new Set())), ["[Inbox]", a, g1, g2]);
    assert.deepEqual(ids(tagRows(model(), phone, "remaining", new Set())), ["[Inbox]", a, g1, g2, later]);
    assert.deepEqual(ids(tagRows(model(), phone, "all", new Set())), ["[Inbox]", a, g1, g2, later, done]);
    assert.deepEqual(ids(tagRows(model(), phone, "remaining", new Set([done]))), ["[Inbox]", a, g1, g2, later, done]);
    // Once its actions are all done, the group is the thing left to do, so it's listed.
    toggleComplete(store, model(), g1); toggleComplete(store, model(), g2);
    assert.deepEqual(ids(tagRows(model(), phone, "available", new Set())), ["[Inbox]", a, g]);
    const has = hasTag(model(), phone);
    assert.deepEqual([a, g, g1, later].map(has), [true, true, true, true]);
  });

  test("forecast lists overdue only on today, then due, then what becomes available that day", () => {
    const { store, model, add } = setup();
    const overdue = add("overdue", { due: "2026-10-30" });
    const dueToday = add("due today", { due: "2026-11-02T17:00" });
    const dueTomorrow = add("due tomorrow", { due: "2026-11-03" });
    const startsTomorrow = add("starts tomorrow", { defer: "2026-11-03" });
    add("starts and due tomorrow", { defer: "2026-11-03", due: "2026-11-05" });
    const both = add("both tomorrow", { defer: "2026-11-03", due: "2026-11-03" });
    const done = add("done", { due: "2026-11-03" });
    toggleComplete(store, model(), done);
    assert.deepEqual(ids(forecastRows(model(), "2026-11-02", new Set())), ["[Overdue]", overdue, "[Due]", dueToday]);
    const tomorrow = forecastRows(model(), "2026-11-03", new Set());
    assert.deepEqual(ids(tomorrow).slice(0, 4), ["[Due]", dueTomorrow, both, "[Becomes available]"]);
    assert.equal(ids(tomorrow).includes(overdue), false);
    assert.equal(ids(tomorrow).includes(done), false);
    assert.equal(ids(tomorrow)[4], startsTomorrow);
    assert.equal(ids(tomorrow).length, 6, "the action due on the 5th becomes available on the 3rd");
    assert.equal(ids(forecastRows(model(), "2026-11-03", new Set([done]))).includes(done), true);
  });
});
