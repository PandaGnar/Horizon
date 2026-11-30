// Repeating actions as the outline sees them: one record per series, whose dates move on when it's completed.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { normaliseTask } from "../../src/schema.ts";
import { addTask, toggleComplete, advanceRepeat, setRepeat, setTaskDates } from "../../src/ops.ts";
import { repeatingRows } from "../../src/views.ts";
import type { Repeat, TaskData } from "../../src/types.ts";

// Wednesday, Nov 4 2026, 9:00 local.
const NOW = new Date(2026, 10, 4, 9, 0);
const TODAY = "2026-11-04";

function setup() {
  const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
  const model = () => buildModel(store.records.values(), NOW);
  const data = (id: string) => store.records.get(id)!.data as TaskData;
  return { store, model, data };
}
const weekly = (over: Partial<Repeat> = {}): Repeat =>
  ({ from: "schedule", every: 1, unit: "week", days: [], monthBy: "date", anchor: "2026-11-02", log: [], ...over });

describe("completing a repeating action", () => {
  test("moves it to the next date instead of marking it done, and logs the completion", () => {
    const { store, model, data } = setup();
    const id = addTask(store, model(), { title: "Take out bins", due: "2026-11-02", repeat: weekly() });
    toggleComplete(store, model(), id);
    assert.equal(data(id).completedAt, null);
    assert.equal(data(id).due, "2026-11-09");
    assert.deepEqual(data(id).repeat!.log, [{ on: "2026-11-02", at: TODAY, kind: "done" }]);
    assert.equal(model().info.get(id)!.done, false);
  });

  test("keeps the gap between defer and due, and their times of day", () => {
    const { store, model, data } = setup();
    const id = addTask(store, model(), { title: "Pay rent", defer: "2026-10-29T09:00", due: "2026-11-02T17:00", repeat: weekly() });
    toggleComplete(store, model(), id);
    assert.equal(data(id).defer, "2026-11-05T09:00");
    assert.equal(data(id).due, "2026-11-09T17:00");
  });

  test("done late, the dates that passed are logged as missed and it lands on the next one to come", () => {
    const { store, model, data } = setup();
    const id = addTask(store, model(), { title: "Standup notes", due: "2026-10-19", repeat: weekly({ anchor: "2026-10-19" }) });
    toggleComplete(store, model(), id);
    assert.equal(data(id).due, "2026-11-09");
    assert.deepEqual(data(id).repeat!.log.map(e => [e.on, e.kind]),
      [["2026-10-19", "done"], ["2026-10-26", "missed"], ["2026-11-02", "missed"]]);
  });

  test("after completion: comes back counted from today, on an allowed day", () => {
    const { store, model, data } = setup();
    const rule: Repeat = { from: "completion", every: 3, unit: "day", days: [1, 2, 3, 4, 5], monthBy: "date", anchor: null, log: [] };
    const id = addTask(store, model(), { title: "Water plants", defer: "2026-10-01", repeat: rule });
    toggleComplete(store, model(), id);
    assert.equal(data(id).defer, "2026-11-09"); // Wed + 3 = Sat, moved to Mon
  });

  test("with no dates at all, an after-completion repeat hides it until it's due back", () => {
    const { store, model, data } = setup();
    const rule: Repeat = { from: "completion", every: 2, unit: "week", days: [], monthBy: "date", anchor: null, log: [] };
    const id = addTask(store, model(), { title: "Haircut", repeat: rule });
    toggleComplete(store, model(), id);
    assert.equal(data(id).defer, "2026-11-18");
    assert.equal(data(id).due, null);
    assert.equal(model().info.get(id)!.available, false);
  });

  test("an action with children doesn't repeat: it completes like any group", () => {
    const { store, model, data } = setup();
    const id = addTask(store, model(), { title: "Group", due: "2026-11-02", repeat: weekly() });
    addTask(store, model(), { title: "child", parentId: id });
    assert.equal(model().info.get(id)!.repeat, null);
    toggleComplete(store, model(), id);
    assert.ok(data(id).completedAt);
  });

  test("a completed repeating action (e.g. from an older version) un-checks like any other", () => {
    const { store, model, data } = setup();
    const id = addTask(store, model(), { title: "Old", due: "2026-11-02", repeat: weekly(), completedAt: "2026-11-01T10:00:00Z" });
    toggleComplete(store, model(), id);
    assert.equal(data(id).completedAt, null);
    assert.equal(data(id).due, "2026-11-02");
  });

  test("the log keeps the latest 30 events", () => {
    const { store, model, data } = setup();
    const id = addTask(store, model(), { title: "Daily", due: "2026-01-01", repeat: { ...weekly(), unit: "day", anchor: "2026-01-01" } });
    toggleComplete(store, model(), id);
    const log = data(id).repeat!.log;
    assert.equal(log.length, 30);
    assert.deepEqual(log.at(-1), { on: "2026-11-03", at: TODAY, kind: "missed" });
  });
});

describe("skipping and stopping", () => {
  test("skipping moves it on and logs a skip, not a completion", () => {
    const { store, model, data } = setup();
    const id = addTask(store, model(), { title: "Gym", due: "2026-11-06", repeat: weekly({ anchor: "2026-11-06" }) });
    assert.equal(advanceRepeat(store, model(), id, "skipped"), "2026-11-13");
    assert.equal(data(id).due, "2026-11-13");
    assert.deepEqual(data(id).repeat!.log, [{ on: "2026-11-06", at: TODAY, kind: "skipped" }]);
  });

  test("stopping keeps the action and its current dates", () => {
    const { store, model, data } = setup();
    const id = addTask(store, model(), { title: "Gym", due: "2026-11-06", repeat: weekly({ anchor: "2026-11-06" }) });
    setRepeat(store, model(), id, null);
    assert.equal(data(id).repeat, null);
    assert.equal(data(id).due, "2026-11-06");
    toggleComplete(store, model(), id);
    assert.ok(data(id).completedAt);
  });
});

describe("setting up a repeat", () => {
  test("a schedule counts from the action's due date", () => {
    const { store, model, data } = setup();
    const id = addTask(store, model(), { title: "Rent", due: "2026-11-30" });
    setRepeat(store, model(), id, { from: "schedule", every: 1, unit: "month", days: [], monthBy: "date" });
    assert.equal(data(id).repeat!.anchor, "2026-11-30");
  });

  test("a schedule on an action with no dates gets its first date as the due date", () => {
    const { store, model, data } = setup();
    const id = addTask(store, model(), { title: "Bins" });
    setRepeat(store, model(), id, { from: "schedule", every: 1, unit: "week", days: [1, 4], monthBy: "date" });
    assert.equal(data(id).due, "2026-11-05"); // Thursday, the first listed day from today on
    assert.equal(data(id).repeat!.anchor, "2026-11-05");
  });

  test("changing the rule keeps the history", () => {
    const { store, model, data } = setup();
    const id = addTask(store, model(), { title: "Gym", due: "2026-11-06", repeat: weekly({ anchor: "2026-11-06", log: [{ on: "2026-10-30", at: "2026-10-30", kind: "done" }] }) });
    setRepeat(store, model(), id, { from: "schedule", every: 2, unit: "week", days: [], monthBy: "date" });
    assert.equal(data(id).repeat!.every, 2);
    assert.equal(data(id).repeat!.log.length, 1);
  });

  test("an after-completion repeat has no anchor", () => {
    const { store, model, data } = setup();
    const id = addTask(store, model(), { title: "Plants", due: "2026-11-06" });
    setRepeat(store, model(), id, { from: "completion", every: 3, unit: "day", days: [], monthBy: "date" });
    assert.equal(data(id).repeat!.anchor, null);
  });

  test("moving the due date by hand moves the series with it", () => {
    const { store, model, data } = setup();
    const id = addTask(store, model(), { title: "Rent", due: "2026-11-30", repeat: { ...weekly(), unit: "month", anchor: "2026-11-30" } });
    setTaskDates(store, model(), id, { due: "2026-11-28" });
    assert.equal(data(id).repeat!.anchor, "2026-11-28");
    toggleComplete(store, model(), id);
    assert.equal(data(id).due, "2026-12-28");
  });

  test("moving the defer date doesn't move a series that has a due date", () => {
    const { store, model, data } = setup();
    const id = addTask(store, model(), { title: "Rent", due: "2026-11-30", repeat: { ...weekly(), unit: "month", anchor: "2026-11-30" } });
    setTaskDates(store, model(), id, { defer: "2026-11-25" });
    assert.equal(data(id).repeat!.anchor, "2026-11-30");
  });
});

describe("data from elsewhere", () => {
  test("a damaged rule is repaired where it can be, and dropped where it can't", () => {
    const fixed = normaliseTask({ title: "x", repeat: { from: "schedule", every: 2.7, unit: "week", days: [4, 1, 1, 9, "x"], anchor: "2026-02-30", log: [{ on: "2026-11-02", at: "2026-11-02", kind: "done" }, { bad: true }], future: 1 } });
    assert.deepEqual(fixed.repeat, { from: "schedule", every: 2, unit: "week", days: [1, 4], monthBy: "date", anchor: null, log: [{ on: "2026-11-02", at: "2026-11-02", kind: "done" }], future: 1 });
    for (const bad of [null, "weekly", { unit: "fortnight" }, { from: "schedule", unit: "day", every: 0 }, []]) {
      assert.equal(normaliseTask({ title: "x", repeat: bad }).repeat, null, JSON.stringify(bad));
    }
    assert.equal(normaliseTask({ title: "x" }).repeat, null);
  });

  test("a schedule that lost its anchor counts from the action's own date", () => {
    const { store, model, data } = setup();
    const id = addTask(store, model(), { title: "Bins", due: "2026-11-02", repeat: weekly({ anchor: null }) });
    toggleComplete(store, model(), id);
    assert.equal(data(id).due, "2026-11-09");
  });
});

describe("the Repeating page", () => {
  test("lists repeating actions by project, leaving out groups, finished and deleted ones", () => {
    const { store, model } = setup();
    const a = addTask(store, model(), { title: "Bins", due: "2026-11-09", repeat: weekly() });
    const group = addTask(store, model(), { title: "Group", repeat: weekly() });
    addTask(store, model(), { title: "child", parentId: group });
    addTask(store, model(), { title: "Plain" });
    addTask(store, model(), { title: "Finished", repeat: weekly(), completedAt: "2026-11-01T10:00:00Z" });
    const gone = addTask(store, model(), { title: "Gone", repeat: weekly() });
    store.setDeleted([gone], true);
    assert.deepEqual(repeatingRows(model()).map(r => r.kind === "header" ? `# ${r.label}` : model().tasks.get(r.id)!.data.title), ["# Inbox", "Bins"]);
    assert.ok(a);
  });
});
