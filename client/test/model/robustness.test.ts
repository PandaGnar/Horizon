import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel, containerOf, type Model } from "../../src/model.ts";
import { outlineRows, flaggedRows, forecastRows, forecastCounts, type Row } from "../../src/views.ts";
import { addTask, addProject, toggleComplete, descendants, indent, outdent, move, moveToProject } from "../../src/ops.ts";
import { normaliseRecord, normaliseTask, normaliseProject } from "../../src/schema.ts";
import { importData } from "../../src/backup.ts";
import { parseDateWord, isDateStr } from "../../src/dates.ts";
import type { Rec, TaskData, ProjectData } from "../../src/types.ts";

// Monday, Nov 2 2026, 9:00 local.
const NOW = new Date(2026, 10, 2, 9, 0);

function setup() {
  const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
  const model = () => buildModel(store.records.values(), NOW);
  const add = (title: string, fields = {}) => addTask(store, model(), { title, ...fields });
  const info = (id: string) => model().info.get(id)!;
  const titles = (root = "inbox") =>
    outlineRows(model(), root, "all", new Set(), new Set()).map(r => "  ".repeat(r.depth) + model().tasks.get(r.id)!.data.title);
  return { store, model, add, info, titles };
}

const task = (id: string, data: Partial<TaskData>): Rec => ({ id, type: "task", data: { title: id, ...data }, deleted: false, updatedAt: 1 });
const stored = (store: Store, id: string) => store.records.get(id)!.data as TaskData;

describe("normalising record data", () => {
  test("a task with nothing but a title shows up as an open, unflagged, undated inbox action", () => {
    const m = buildModel([task("t", {})], NOW);
    const d = m.tasks.get("t")!.data;
    assert.deepEqual([d.title, d.note, d.tagIds, d.flagged, d.kind], ["t", "", [], false, "parallel"]);
    assert.deepEqual(m.children.get("inbox")!.map(t => t.id), ["t"]);
    const i = m.info.get("t")!;
    assert.deepEqual([i.done, i.available, i.deferred, i.effDue, i.effDefer], [false, true, false, null, null]);
  });

  test("only a real true marks a record deleted", () => {
    const rec = (deleted: unknown) => normaliseRecord({ id: "t", type: "task", data: { title: "t" }, deleted, updatedAt: 1 }, "2026-11-02")!.deleted;
    assert.deepEqual([true, false, "true", 1, "yes", {}, undefined].map(rec), [true, false, false, false, false, false, false]);
    assert.equal(buildModel([{ ...task("t", {}), deleted: "yes" as unknown as boolean }], NOW).tasks.has("t"), true);
  });

  test("wrong types and impossible dates are coerced, unknown fields are kept", () => {
    const t = normaliseTask({ title: 5, order: "3", tagIds: ["a", 7], due: "2026-02-30", defer: "2026-11-02T25:00", flagged: "yes", kind: "weird", extra: 1 });
    assert.deepEqual([t.title, t.order, t.tagIds, t.due, t.defer, t.flagged, t.kind, (t as any).extra], ["", 0, ["a"], null, null, false, "parallel", 1]);
    const p = normaliseProject({ name: "P", status: "nope", reviewEvery: -1, kind: "single" }, "2026-11-02");
    assert.deepEqual([p.status, p.reviewEvery, p.lastReviewed, p.kind], ["active", 7, "2026-11-02", "single"]);
  });

  test("times with seconds are cut to the minute; anything else that isn't a real date is dropped", () => {
    const t = normaliseTask({ title: "x", due: "2026-11-05T09:00:59", defer: "2026-11-04T08:30:15.250" });
    assert.deepEqual([t.due, t.defer], ["2026-11-05T09:00", "2026-11-04T08:30"]);
    for (const bad of ["2026-11-05T09:00:60", "2026-11-05T09:00:5", "2026-11-05T24:00:00", "2026-11-05T09:00Z", "2026-11-05T09:00:00+02:00"]) {
      assert.equal(normaliseTask({ title: "x", due: bad }).due, null, bad);
    }
  });

  test("records that can't be normalised are null", () => {
    for (const bad of [null, "x", { id: "a", type: "virus", data: {} }, { id: "a", type: "task", data: [] }, { type: "task", data: {} }]) {
      assert.equal(normaliseRecord(bad, "2026-11-02"), null);
    }
  });

  test("buildModel copes with malformed synced records and doesn't change the store's copies", () => {
    const raw = [task("t", { tagIds: undefined, due: 42 as any }), { id: "p", type: "project", data: {}, deleted: false, updatedAt: 1 } as Rec];
    const before = JSON.stringify(raw);
    const m = buildModel(raw, NOW);
    assert.deepEqual(m.tasks.get("t")!.data.tagIds, []);
    assert.equal(m.projectInfo.get("p")!.reviewDue, false);
    assert.equal(JSON.stringify(raw), before);
  });

  test("import refuses records whose data isn't an object, defaults a missing title, and stores the rest normalised", () => {
    const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
    const file = (records: unknown[]) => JSON.stringify({ app: "horizon", version: 1, records });
    assert.throws(() => importData(store, file([{ id: "t", type: "task", data: [] }])), /backup/i);
    assert.equal(store.records.size, 0);
    importData(store, file([{ id: "t", type: "task", data: { title: "ok" } }, { id: "u", type: "task", data: {} }]));
    assert.deepEqual((store.records.get("t")!.data as TaskData).tagIds, []);
    assert.equal((store.records.get("u")!.data as TaskData).title, "");
  });
});

describe("broken trees from sync", () => {
  test("a three-action parent cycle puts all three at the top; their children stay under them", () => {
    const m = buildModel([
      task("X", { parentId: "Z", order: 1 }), task("Y", { parentId: "X", order: 2 }), task("Z", { parentId: "Y", order: 3 }),
      task("W", { parentId: "X", order: 1 }),
    ], NOW);
    const rows = outlineRows(m, "inbox", "all", new Set(), new Set()).map(r => "  ".repeat(r.depth) + r.id);
    assert.deepEqual(rows, ["X", "  W", "Y", "Z"]);
  });

  test("an action nested under a group in another project shows in the group's project", () => {
    const m = buildModel([
      { id: "p", type: "project", data: { name: "P" }, deleted: false, updatedAt: 1 },
      { id: "q", type: "project", data: { name: "Q" }, deleted: false, updatedAt: 1 },
      task("g", { projectId: "p" }), task("c", { parentId: "g", projectId: "q" }),
    ], NOW);
    assert.equal(m.tasks.get("c")!.data.projectId, "p");
    assert.deepEqual(m.children.get("g")!.map(t => t.id), ["c"]);
    assert.equal(m.children.has("p:q"), false);
  });

  test("an action nested under a group, whose own project is gone, shows in the group's project", () => {
    const m = buildModel([
      { id: "p", type: "project", data: { name: "P" }, deleted: false, updatedAt: 1 },
      task("g", { projectId: "p" }), task("c", { parentId: "g", projectId: "gone" }),
    ], NOW);
    assert.equal(m.tasks.get("c")!.data.projectId, "p");
  });

  test("outdenting a child whose stored project is stale lands in the project it's shown in", () => {
    const { store, model, add } = setup();
    const p1 = addProject(store, model(), { name: "P1" });
    const p2 = addProject(store, model(), { name: "P2" });
    const g = add("G", { projectId: p1 });
    const c = add("c", { parentId: g });
    // Device A moved G to P2; device B's copy of c still says P1. Whole-record LWW keeps both.
    store.update<TaskData>(g, { projectId: p2 });
    assert.equal(model().tasks.get(c)!.data.projectId, p2);
    assert.equal(outdent(store, model(), c), true);
    assert.equal(containerOf(model().tasks.get(c)!.data), `p:${p2}`);
    assert.deepEqual(model().children.get(`p:${p2}`)!.map(t => t.id), [g, c]);
    assert.equal(stored(store, c).projectId, p2);
  });

  test("indenting under an action with a stale stored project writes the parent's project", () => {
    const { store, model, add } = setup();
    const p1 = addProject(store, model(), { name: "P1" });
    const p2 = addProject(store, model(), { name: "P2" });
    const g = add("G", { projectId: p2 });
    const c = add("c", { projectId: p2 });
    const x = add("x", { parentId: g });
    store.update<TaskData>(x, { projectId: p1 }); // stale copy from another device
    assert.equal(indent(store, model(), c), true);
    assert.deepEqual([stored(store, c).parentId, stored(store, c).projectId], [g, p2]);
    assert.equal(outdent(store, model(), x), true);
    assert.equal(stored(store, x).projectId, p2);
  });

  test("indenting inside a repaired parent cycle really nests, and leaves no cycle in the store", () => {
    const { store, model, add, titles } = setup();
    const x = add("X"); const y = add("Y");
    store.update<TaskData>(x, { parentId: y }); store.update<TaskData>(y, { parentId: x }); // concurrent indents
    assert.deepEqual(titles(), ["X", "Y"]);
    assert.equal(indent(store, model(), y), true);
    assert.deepEqual(titles(), ["X", "  Y"]);
    assert.deepEqual([stored(store, x).parentId, stored(store, y).parentId], [null, x]);
  });

  test("a structural edit touching one member of a cycle persists the whole repair, so nothing else jumps", () => {
    const { store, model, add, titles } = setup();
    const x = add("X"); const y = add("Y"); const z = add("Z");
    store.update<TaskData>(x, { parentId: z }); store.update<TaskData>(y, { parentId: x }); store.update<TaskData>(z, { parentId: y });
    assert.deepEqual(titles(), ["X", "Y", "Z"]);
    assert.deepEqual([...model().repaired].sort(), [x, y, z].sort());
    assert.equal(indent(store, model(), y), true);
    assert.deepEqual(titles(), ["X", "  Y", "Z"]);
    assert.deepEqual(model().repaired.size, 0);
    // Moving a cycle member out to a project doesn't drag its former cycle partners along either.
    const { store: s2, model: m2, add: add2, titles: t2 } = setup();
    const a = add2("A"); const b = add2("B"); const p = addProject(s2, m2(), { name: "P" });
    s2.update<TaskData>(a, { parentId: b }); s2.update<TaskData>(b, { parentId: a });
    moveToProject(s2, m2(), a, p);
    assert.deepEqual([t2(), t2(`p:${p}`)], [["B"], ["A"]]);
    assert.equal(m2().repaired.size, 0);
  });

  test("structural edits persist an orphan's repair (its parent is gone)", () => {
    const { store, model, add } = setup();
    const a = add("A"); const b = add("B");
    store.update<TaskData>(b, { parentId: "gone" });
    assert.deepEqual([...model().repaired], [b]);
    assert.equal(move(store, model(), b, -1), true);
    assert.equal(stored(store, b).parentId, null);
    assert.deepEqual(model().children.get("inbox")!.map(t => t.id), [b, a]);
  });

  test("DEFENSIVE: descendants() terminates even if the children map has a cycle (buildModel never builds one)", () => {
    const m = buildModel([], NOW) as Model;
    const a = { id: "a", type: "task", data: normaliseTask({ title: "a" }), deleted: false, updatedAt: 1 } as Rec<TaskData>;
    const b = { ...a, id: "b" };
    m.children.set("a", [b]);
    m.children.set("b", [a]);
    assert.deepEqual(descendants(m, "a"), ["b"]);
  });
});

describe("groups, flags and reopening", () => {
  test("an open group whose children are all done is one available action: it's next in a sequential project, is counted, and is due", () => {
    const { store, model, add, info } = setup();
    const p = addProject(store, model(), { name: "P", kind: "sequential" });
    const g = add("G", { projectId: p, due: "2026-11-03" });
    const c = add("c", { projectId: p, parentId: g });
    const b = add("B", { projectId: p });
    toggleComplete(store, model(), c);
    assert.deepEqual([info(g).leaf, info(g).available, info(b).available], [true, true, false]);
    assert.deepEqual([model().projectInfo.get(p)!.remaining, model().projectInfo.get(p)!.available], [2, 1]);
    assert.equal(forecastCounts(model(), 2).days[1].due, 1);
  });

  test("checking off a group whose children are all done lets the next action in a sequential project go", () => {
    const { store, model, add, info } = setup();
    const p = addProject(store, model(), { name: "P", kind: "sequential" });
    const g = add("G", { projectId: p });
    const c1 = add("c1", { projectId: p, parentId: g });
    const c2 = add("c2", { projectId: p, parentId: g });
    const b = add("B", { projectId: p });
    toggleComplete(store, model(), c1); toggleComplete(store, model(), c2);
    assert.equal(info(b).available, false);
    toggleComplete(store, model(), g);
    assert.deepEqual([info(g).done, info(b).available], [true, true]);
  });

  test("a flag passes down through nested groups; the groups themselves aren't listed", () => {
    const { model, add } = setup();
    const g = add("G", { flagged: true });
    const sub = add("sub", { parentId: g });
    const leaf = add("leaf", { parentId: sub });
    const rows = flaggedRows(model(), "all", new Set()).filter(r => r.kind === "task").map(r => r.id);
    assert.deepEqual(rows, [leaf]);
  });

  test("un-checking an action reopens completed groups above it and a done project", () => {
    const { store, model, add, info } = setup();
    const p = addProject(store, model(), { name: "P" });
    const g = add("G", { projectId: p });
    const sub = add("sub", { projectId: p, parentId: g });
    const c = add("c", { projectId: p, parentId: sub });
    toggleComplete(store, model(), g);
    store.update<ProjectData>(p, { status: "done" });
    toggleComplete(store, model(), c);
    assert.deepEqual([g, sub, c].map(id => info(id).done), [false, false, false]);
    assert.equal(model().projects.get(p)!.data.status, "active");
  });

  test("a just-completed leaf group stays in Forecast and Flagged like a plain action does", () => {
    const { store, model, add } = setup();
    const g = add("G", { due: "2026-11-02", flagged: true });
    const c = add("c", { parentId: g });
    const a = add("A", { due: "2026-11-02", flagged: true });
    toggleComplete(store, model(), c);
    assert.ok(forecastRows(model(), "2026-11-02", new Set()).some(r => r.kind === "task" && r.id === g));
    toggleComplete(store, model(), g); toggleComplete(store, model(), a);
    const keep = new Set([g, a]);
    const ids = (rows: Row[]) => rows.flatMap(r => (r.kind === "task" ? [r.id] : []));
    assert.deepEqual(ids(forecastRows(model(), "2026-11-02", keep)), [g, a]);
    assert.deepEqual(ids(flaggedRows(model(), "available", keep)), [g, a]);
    assert.deepEqual(ids(forecastRows(model(), "2026-11-02", new Set())), []);
    assert.deepEqual(ids(flaggedRows(model(), "available", new Set())), []);
  });

  test("un-checking an action in a dropped project changes nothing and writes nothing", () => {
    const { store, model, add, info } = setup();
    const p = addProject(store, model(), { name: "P" });
    const t = add("t", { projectId: p });
    store.update<ProjectData>(p, { status: "dropped" });
    assert.equal(info(t).done, true);
    const before = [store.records.get(t), store.records.get(p)];
    toggleComplete(store, model(), t);
    assert.deepEqual([store.records.get(t), store.records.get(p)].map((r, n) => r === before[n]), [true, true]);
    assert.equal(info(t).done, true);
  });

  test("un-checking only rewrites records whose fields actually change", () => {
    const { store, model, add, info } = setup();
    const g = add("G"); const c = add("c", { parentId: g });
    toggleComplete(store, model(), g);
    store.update<TaskData>(c, { completedAt: null }); // done only by inheritance from G
    const before = store.records.get(c);
    toggleComplete(store, model(), c);
    assert.equal(store.records.get(c), before, "c's completedAt was already null");
    assert.deepEqual([info(g).done, info(c).done], [false, false]);
  });
});

describe("deep and large outlines", () => {
  const chain = (n: number) => Array.from({ length: n }, (_, i) => task(`t${i}`, { parentId: i ? `t${i - 1}` : null }));

  test("a parent chain 12,000 deep builds and lists without overflowing the stack", () => {
    const m = buildModel(chain(12000), NOW);
    assert.equal(m.info.get("t11999")!.depth, 11999);
    assert.equal(m.info.get("t0")!.isGroup, true);
    assert.equal(m.info.get("t11998")!.leaf, false);
    const rows = outlineRows(m, "inbox", "available", new Set(), new Set());
    assert.equal(rows.length, 12000);
    assert.deepEqual([rows[0].id, rows[11999].id, rows[11999].depth], ["t0", "t11999", 11999]);
    assert.equal(outlineRows(m, "inbox", "all", new Set(["t5"]), new Set()).length, 6);
  });

  test("building the model grows about linearly with the number of actions (a coarse guard against quadratic work)", () => {
    const recs = (n: number) => {
      const out: Rec[] = [{ id: "p", type: "project", data: { name: "P" }, deleted: false, updatedAt: 1 }];
      for (let i = 0; i < n; i++) out.push(task(`t${i}`, { projectId: "p", parentId: i % 10 ? `t${i - (i % 10)}` : null, order: i, due: "2026-11-05" }));
      return out;
    };
    const median = (r: Rec[]) => {
      buildModel(r, NOW);
      const times = Array.from({ length: 5 }, () => { const t0 = performance.now(); buildModel(r, NOW); return performance.now() - t0; });
      return times.sort((a, b) => a - b)[2];
    };
    // A ratio rather than a time limit, so a slow or busy machine doesn't fail it: 8x the actions takes about 8x as
    // long when the work is linear, and 64x when it's quadratic.
    const small = median(recs(2000)), large = median(recs(16000));
    assert.ok(large / small < 24, `2,000 actions: ${small.toFixed(1)} ms; 16,000: ${large.toFixed(1)} ms`);
  });
});

describe("dates that exist", () => {
  test("Feb 29 is the next leap day; times must be real", () => {
    assert.equal(parseDateWord("2/29", "2026-11-02"), "2028-02-29");
    assert.equal(parseDateWord("1m", "2028-01-31"), "2028-02-29");
    // 2100 isn't a leap year, so from March 2097 the next Feb 29 is 7 years away.
    assert.equal(parseDateWord("2/29", "2097-03-01"), "2104-02-29");
    assert.deepEqual(["2026-11-02T23:59", "2026-11-02T24:00", "2026-11-02T12:60", "2026-11-2"].map(isDateStr), [true, false, false, false]);
  });
});
