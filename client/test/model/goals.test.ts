// Goals: their own records, at most two levels deep, served by projects (one goal each), moving or stalled.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { normaliseRecord } from "../../src/schema.ts";
import {
  addGoal, addProject, addTask, deleteItems, linkProject, markGoalReviewed, reorderGoal, restoreItems, setGoalParent, toggleComplete,
} from "../../src/ops.ts";
import { goalReviewRows } from "../../src/views.ts";
import type { GoalData, ProjectData } from "../../src/types.ts";

// Wednesday, Nov 4 2026, 9:00 local.
const NOW = new Date(2026, 10, 4, 9, 0);
const TODAY = "2026-11-04";

function setup() {
  const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
  const model = () => buildModel(store.records.values(), NOW);
  const goal = (id: string, data: Partial<GoalData>) =>
    store.create<Partial<GoalData>>("goal", { name: id, createdAt: "2026-11-01T10:00:00Z", ...data }, id);
  return { store, model, goal };
}
const names = (m: ReturnType<typeof buildModel>, ids: string[]) => ids.map(id => m.goals.get(id)!.data.name);

describe("the goal tree", () => {
  test("top-level goals in order, each with its sub-goals", () => {
    const { model, goal } = setup();
    goal("health", { order: 2 });
    goal("career", { order: 1 });
    goal("run", { parentId: "health", order: 2 });
    goal("sleep", { parentId: "health", order: 1 });
    const m = model();
    assert.deepEqual(names(m, m.goalOrder), ["career", "health"]);
    assert.deepEqual(names(m, m.goalChildren.get("health")!), ["sleep", "run"]);
    assert.equal(m.goalInfo.get("run")!.depth, 1);
  });

  test("a goal three deep, under a missing goal, under itself, or in a cycle shows at the top, and the store is untouched", () => {
    const { store, model, goal } = setup();
    goal("a", {});
    goal("b", { parentId: "a" });
    goal("c", { parentId: "b" });           // would be a third level
    goal("orphan", { parentId: "gone" });
    goal("self", { parentId: "self" });
    goal("x", { parentId: "y" });
    goal("y", { parentId: "x" });
    const m = model();
    assert.deepEqual(new Set(m.goalOrder), new Set(["a", "c", "orphan", "self", "x", "y"]));
    assert.deepEqual(m.goalChildren.get("a"), ["b"]);
    assert.equal((store.records.get("c")!.data as GoalData).parentId, "b");
  });

  test("a project's goal that no longer exists reads as no goal", () => {
    const { store, model, goal } = setup();
    goal("g", {});
    const p = addProject(store, model(), { name: "P", goalId: "g" });
    store.setDeleted(["g"], true);
    const m = model();
    assert.equal(m.projects.get(p)!.data.goalId, null);
    assert.deepEqual(m.projectsByGoal.get(null), [p]);
  });

  test("damaged goal data is normalised; unknown fields are kept", () => {
    const r = normaliseRecord({ id: "g", type: "goal", updatedAt: 1, data: { name: 5, status: "won", reviewEvery: -3, parentId: "", extra: 1 } }, TODAY)!;
    const d = r.data as GoalData & { extra: number };
    assert.deepEqual([d.name, d.why, d.status, d.reviewEvery, d.parentId, d.lastReviewed, d.extra], ["", "", "active", 30, null, TODAY, 1]);
    const p = normaliseRecord({ id: "p", type: "project", updatedAt: 1, data: { name: "P", goalId: 7 } }, TODAY)!;
    assert.equal((p.data as ProjectData).goalId, null);
  });
});

describe("moving or stalled", () => {
  function withProject(opts: { status?: ProjectData["status"]; done?: string | null; open?: boolean; created?: string } = {}) {
    const s = setup();
    s.goal("g", opts.created ? { createdAt: opts.created } : {});
    const p = addProject(s.store, s.model(), { name: "P", goalId: "g", status: opts.status ?? "active" });
    if (opts.open !== false) addTask(s.store, s.model(), { title: "next", projectId: p });
    if (opts.done) addTask(s.store, s.model(), { title: "did", projectId: p, completedAt: opts.done });
    return { ...s, p };
  }

  test("moving: an active project with something to do, and a goal that's new or recently worked on", () => {
    assert.equal(withProject().model().goalInfo.get("g")!.state, "moving");
    assert.equal(withProject({ done: "2026-10-30T12:00:00Z" }).model().goalInfo.get("g")!.state, "moving");
  });

  test("stalled with no active project", () => {
    const i = withProject({ status: "onhold" }).model().goalInfo.get("g")!;
    assert.deepEqual([i.state, i.reason], ["stalled", "no active project"]);
    const { model, goal } = setup();
    goal("empty", {});
    assert.equal(model().goalInfo.get("empty")!.reason, "no active project");
  });

  test("stalled when its projects have nothing to do next", () => {
    const i = withProject({ open: false, done: "2026-11-02T12:00:00Z" }).model().goalInfo.get("g")!;
    assert.deepEqual([i.state, i.reason], ["stalled", "nothing to do next"]);
  });

  test("stalled when nothing has been done for it in 30 days", () => {
    const s = withProject({ done: "2026-09-20T12:00:00Z", created: "2026-08-01T10:00:00Z" });
    assert.deepEqual([s.model().goalInfo.get("g")!.state, s.model().goalInfo.get("g")!.reason], ["stalled", "nothing done in 30 days"]);
    const old = setup();
    old.goal("g", { createdAt: "2026-08-01T10:00:00Z" });
    const p = addProject(old.store, old.model(), { name: "P", goalId: "g" });
    addTask(old.store, old.model(), { title: "never done", projectId: p });
    assert.equal(old.model().goalInfo.get("g")!.reason, "nothing done in 30 days");
  });

  test("last progress counts completed repeats too", () => {
    const { store, model, goal } = setup();
    goal("g", { createdAt: "2026-08-01T10:00:00Z" });
    const p = addProject(store, model(), { name: "P", goalId: "g" });
    const id = addTask(store, model(), { title: "Run", projectId: p, due: "2026-11-04", repeat: { from: "schedule", every: 1, unit: "day", days: [], monthBy: "date" } });
    toggleComplete(store, model(), id);
    const i = model().goalInfo.get("g")!;
    assert.equal(i.lastProgress, TODAY);
    assert.equal(i.state, "moving");
  });

  test("a parent moves if it or any active sub-goal moves; its numbers include them", () => {
    const { store, model, goal } = setup();
    goal("parent", {});
    goal("child", { parentId: "parent" });
    goal("asleep", { parentId: "parent", status: "someday" });
    const p = addProject(store, model(), { name: "P", goalId: "child" });
    addTask(store, model(), { title: "next", projectId: p });
    const m = model();
    assert.equal(m.goalInfo.get("parent")!.state, "moving");
    assert.equal(m.goalInfo.get("parent")!.activeProjects, 1);
    assert.equal(m.goalInfo.get("asleep")!.state, "someday");
  });

  test("someday, achieved and dropped goals are never stalled", () => {
    const { model, goal } = setup();
    for (const status of ["someday", "achieved", "dropped"] as const) goal(status, { status });
    for (const status of ["someday", "achieved", "dropped"]) assert.equal(model().goalInfo.get(status)!.state, status);
  });

  test("projects without a goal are listed under no goal", () => {
    const { store, model, goal } = setup();
    goal("g", {});
    const a = addProject(store, model(), { name: "A", goalId: "g" });
    const b = addProject(store, model(), { name: "B" });
    const m = model();
    assert.deepEqual(m.projectsByGoal.get("g"), [a]);
    assert.deepEqual(m.projectsByGoal.get(null), [b]);
  });
});

describe("editing goals", () => {
  test("a sub-goal can only go under a top-level goal, and a goal with sub-goals can't go under another", () => {
    const { store, model } = setup();
    const top = addGoal(store, model(), { name: "Top" });
    const sub = addGoal(store, model(), { name: "Sub", parentId: top });
    const other = addGoal(store, model(), { name: "Other" });
    assert.equal(model().goalInfo.get(sub)!.depth, 1);
    assert.equal(setGoalParent(store, model(), other, sub), false, "under a sub-goal: three levels");
    assert.equal(setGoalParent(store, model(), top, other), false, "a goal with sub-goals");
    assert.equal(setGoalParent(store, model(), top, top), false);
    assert.equal(setGoalParent(store, model(), sub, other), true);
    assert.equal(setGoalParent(store, model(), sub, null), true);
    assert.equal(model().goalInfo.get(sub)!.depth, 0);
    assert.throws(() => addGoal(store, model(), { name: "Deep", parentId: (addGoal(store, model(), { name: "S2", parentId: other })) }));
  });

  test("new goals go last among their siblings, with a monthly review starting today", () => {
    const { store, model } = setup();
    const a = addGoal(store, model(), { name: "A" });
    const b = addGoal(store, model(), { name: "B" });
    const m = model();
    assert.deepEqual(m.goalOrder, [a, b]);
    assert.deepEqual([m.goals.get(b)!.data.reviewEvery, m.goals.get(b)!.data.lastReviewed, m.goals.get(b)!.data.status], [30, TODAY, "active"]);
  });

  test("linking and unlinking a project", () => {
    const { store, model } = setup();
    const g = addGoal(store, model(), { name: "G" });
    const p = addProject(store, model(), { name: "P" });
    linkProject(store, model(), p, g);
    assert.equal(model().projects.get(p)!.data.goalId, g);
    linkProject(store, model(), p, null);
    assert.equal(model().projects.get(p)!.data.goalId, null);
  });

  test("deleting a goal deletes its sub-goals; its projects stay, and undo links them again", () => {
    const { store, model } = setup();
    const g = addGoal(store, model(), { name: "G" });
    const sub = addGoal(store, model(), { name: "Sub", parentId: g });
    const p = addProject(store, model(), { name: "P", goalId: sub });
    const ids = deleteItems(store, model(), g);
    assert.deepEqual(new Set(ids), new Set([g, sub]));
    assert.ok(model().projects.has(p));
    assert.equal(model().projects.get(p)!.data.goalId, null);
    restoreItems(store, ids);
    assert.equal(model().projects.get(p)!.data.goalId, sub);
  });

  test("goals come up for review on their own interval", () => {
    const { store, model, goal } = setup();
    goal("due", { lastReviewed: "2026-10-01", reviewEvery: 30 });
    goal("fresh", { lastReviewed: "2026-10-20", reviewEvery: 30 });
    goal("done", { lastReviewed: "2026-01-01", status: "achieved" });
    assert.deepEqual(goalReviewRows(model()).map(r => r.id), ["due"]);
    markGoalReviewed(store, "due", TODAY);
    assert.deepEqual(goalReviewRows(model()), []);
  });
});

describe("moving goals when the stored tree needed repair", () => {
  // Concurrent edits (two devices, or the MCP server and the app) can store a cycle or a third level, which the
  // model shows repaired. A move must start from what's shown, as action moves do (settle in ops.ts).
  test("moving one goal of a stored cycle under the other works", () => {
    const { store, model, goal } = setup();
    goal("x", { parentId: "y" });
    goal("y", { parentId: "x" });
    assert.deepEqual(new Set(model().goalOrder), new Set(["x", "y"]), "both shown at the top");
    assert.equal(setGoalParent(store, model(), "y", "x"), true);
    const m = model();
    assert.deepEqual(m.goalOrder, ["x"]);
    assert.deepEqual(m.goalChildren.get("x"), ["y"]);
  });

  test("moving a goal doesn't make a goal shown at the top jump under it", () => {
    const { store, model, goal } = setup();
    goal("a", {});
    goal("b", { parentId: "a" });
    goal("c", { parentId: "b" }); // a third level: shown at the top
    assert.equal(setGoalParent(store, model(), "b", null), true);
    const m = model();
    assert.equal(m.goalInfo.get("c")!.depth, 0, "c stays where it was shown");
    assert.deepEqual(m.goalChildren.get("b"), []);
  });
});

describe("moving or stalled: the edges", () => {
  const OLD = "2026-08-01T10:00:00Z";

  test("an old parent with nothing of its own moves through a new sub-goal that has work", () => {
    const { store, model, goal } = setup();
    goal("parent", { createdAt: OLD });
    goal("child", { parentId: "parent" }); // new: within its first 30 days
    const p = addProject(store, model(), { name: "P", goalId: "child" });
    addTask(store, model(), { title: "next", projectId: p });
    const m = model();
    assert.equal(m.goalInfo.get("child")!.state, "moving");
    assert.equal(m.goalInfo.get("parent")!.state, "moving", "it moves because its sub-goal does");
  });

  test("done exactly 30 days ago still counts; 31 days ago doesn't", () => {
    for (const [done, state] of [["2026-10-05T12:00:00", "moving"], ["2026-10-04T12:00:00", "stalled"]] as const) {
      const { store, model, goal } = setup();
      goal("g", { createdAt: OLD });
      const p = addProject(store, model(), { name: "P", goalId: "g" });
      addTask(store, model(), { title: "next", projectId: p });
      addTask(store, model(), { title: "did", projectId: p, completedAt: new Date(done).toISOString() });
      assert.equal(model().goalInfo.get("g")!.state, state, done);
    }
  });

  test("a someday sub-goal's projects don't count toward its parent", () => {
    const { store, model, goal } = setup();
    goal("parent", { createdAt: OLD });
    goal("asleep", { parentId: "parent", status: "someday" });
    const p = addProject(store, model(), { name: "P", goalId: "asleep" });
    addTask(store, model(), { title: "next", projectId: p });
    const i = model().goalInfo.get("parent")!;
    assert.deepEqual([i.activeProjects, i.available, i.state, i.reason], [0, 0, "stalled", "no active project"]);
  });
});

describe("repairs only touch the goals a change involves", () => {
  test("adding a sub-goal under one goal of a stored cycle puts it under that goal", () => {
    const { store, model, goal } = setup();
    goal("x", { parentId: "y" });
    goal("y", { parentId: "x" });
    const sub = addGoal(store, model(), { name: "Sub", parentId: "x" });
    assert.equal(model().goalInfo.get(sub)!.depth, 1);
    assert.deepEqual(model().goalChildren.get("x"), [sub]);
  });

  test("adding a sub-goal under a goal shown at the top because it was a third level puts it under that goal", () => {
    const { store, model, goal } = setup();
    goal("a", {});
    goal("b", { parentId: "a" });
    goal("c", { parentId: "b" });
    const sub = addGoal(store, model(), { name: "Sub", parentId: "c" });
    assert.deepEqual(model().goalChildren.get("c"), [sub]);
  });

  test("an unrelated goal needing repair isn't rewritten (it could overwrite another device's edit)", () => {
    const { store, model, goal } = setup();
    goal("orphan", { parentId: "gone" });
    goal("z", {});
    goal("top", {});
    const before = store.records.get("orphan")!.updatedAt;
    assert.equal(setGoalParent(store, model(), "z", "top"), true);
    addGoal(store, model(), { name: "Another", parentId: "top" });
    assert.equal(store.records.get("orphan")!.updatedAt, before);
    assert.equal((store.records.get("orphan")!.data as GoalData).parentId, "gone", "kept, so it goes back under its parent if that's restored");
  });
});

describe("sub-goals of a goal that isn't active", () => {
  for (const status of ["someday", "dropped", "achieved"] as const) {
    test(`under a ${status} goal: not stalled, not up for review, and shown with the parent's status`, () => {
      const { model, goal } = setup();
      goal("parent", { status, lastReviewed: "2026-01-01" });
      goal("child", { parentId: "parent", lastReviewed: "2026-01-01", createdAt: "2026-01-01T10:00:00Z" });
      const i = model().goalInfo.get("child")!;
      assert.equal(i.state, status);
      assert.equal(i.reason, null);
      assert.equal(i.reviewDue, false);
      assert.ok(!goalReviewRows(model()).some(r => r.id === "child"), "the sub-goal isn't up for review (a someday parent itself still is)");
    });
  }
});

describe("reordering goals", () => {
  test("a goal moves before another among its siblings, or to the end", () => {
    const { store, model } = setup();
    const a = addGoal(store, model(), { name: "A" });
    const b = addGoal(store, model(), { name: "B" });
    const c = addGoal(store, model(), { name: "C" });
    reorderGoal(store, model(), c, a);
    assert.deepEqual(model().goalOrder, [c, a, b]);
    reorderGoal(store, model(), c, null);
    assert.deepEqual(model().goalOrder, [a, b, c]);
  });

  test("sub-goals reorder within their parent; equal orders (two devices adding at once) still reorder", () => {
    const { store, model, goal } = setup();
    goal("p", {});
    goal("x", { parentId: "p", order: 1 });
    goal("y", { parentId: "p", order: 1 });
    goal("z", { parentId: "p", order: 1 });
    const before = model().goalChildren.get("p")!;
    reorderGoal(store, model(), before[2], before[0]);
    assert.deepEqual(model().goalChildren.get("p"), [before[2], before[0], before[1]]);
  });

  test("moving before a goal that isn't a sibling does nothing", () => {
    const { store, model, goal } = setup();
    goal("p", {});
    goal("sub", { parentId: "p" });
    goal("other", {});
    assert.equal(reorderGoal(store, model(), "other", "sub"), false);
  });
});
