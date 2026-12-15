// Yearly actions (birthdays, anniversaries, renewals) come back on the same date every year, however early or late
// they're checked off. Expected dates are worked out by hand from a calendar.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { addTask, setRepeat, toggleComplete } from "../../src/ops.ts";
import { describeRepeat } from "../../src/recur.ts";
import type { Repeat, RepeatRule, TaskData } from "../../src/types.ts";

const yearly = (over: Partial<Repeat> = {}): Repeat =>
  ({ from: "schedule", every: 1, unit: "year", days: [], monthBy: "date", anchor: "2026-12-06", log: [], ...over });
const at = (day: string) => { const [y, m, d] = day.split("-").map(Number); return new Date(y, m - 1, d, 9, 0); };

function setup() {
  const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
  const model = (day: string) => buildModel(store.records.values(), at(day));
  const data = (id: string) => store.records.get(id)!.data as TaskData;
  /** Checks the action off on `day`. */
  const checkOff = (id: string, day: string) => toggleComplete(store, model(day), id);
  return { store, model, data, checkOff };
}

test("a yearly action comes back on the same date whether it's checked off early, on the day, or late", () => {
  for (const day of ["2026-11-30", "2026-12-06", "2026-12-20", "2027-03-01"]) {
    const { store, model, data, checkOff } = setup();
    const id = addTask(store, model("2026-11-30"), { title: "Bert's birthday", defer: "2026-11-29", due: "2026-12-06", repeat: yearly() });
    checkOff(id, day);
    assert.deepEqual([data(id).defer, data(id).due], ["2027-11-29", "2027-12-06"], `checked off ${day}`);
    checkOff(id, day.replace(/^\d{4}/, y => String(Number(y) + 1)));          // and again a year later
    assert.deepEqual([data(id).defer, data(id).due], ["2028-11-29", "2028-12-06"], `checked off ${day}, a year on`);
  }
});

test("checked off more than a year late, it moves to the next one still to come, still on its date", () => {
  const { store, model, data, checkOff } = setup();
  const id = addTask(store, model("2026-11-30"), { title: "Bert's birthday", due: "2026-12-06", repeat: yearly() });
  checkOff(id, "2028-01-10");
  assert.equal(data(id).due, "2028-12-06");
  assert.deepEqual(data(id).repeat!.log.map(e => [e.on, e.kind]), [["2026-12-06", "done"], ["2027-12-06", "missed"]]);
});

test("Feb 29 falls on Feb 28 in other years and comes back to Feb 29 in leap years", () => {
  const { store, model, data, checkOff } = setup();
  const id = addTask(store, model("2028-02-01"), { title: "Leap-day birthday", due: "2028-02-29", repeat: yearly({ anchor: "2028-02-29" }) });
  const dues: string[] = [];
  for (let n = 0; n < 4; n++) { checkOff(id, data(id).due!); dues.push(data(id).due!); }
  assert.deepEqual(dues, ["2029-02-28", "2030-02-28", "2031-02-28", "2032-02-29"]);
});

test("set to come back 'after it's done', a yearly action still keeps its date", () => {
  const afterDone: RepeatRule = { from: "completion", every: 1, unit: "year", days: [], monthBy: "date" };

  // Picked in the details panel.
  const a = setup();
  const picked = addTask(a.store, a.model("2026-11-30"), { title: "Tim's birthday", due: "2026-12-06" });
  setRepeat(a.store, a.model("2026-11-30"), picked, afterDone);
  assert.equal(describeRepeat(a.data(picked).repeat!), "Every year on Dec 6");
  a.checkOff(picked, "2026-12-20");
  assert.equal(a.data(picked).due, "2027-12-06");

  // Typed with a new action ("+1y").
  const b = setup();
  const typed = addTask(b.store, b.model("2026-11-30"), { title: "Tim's birthday", due: "2026-12-06", repeat: afterDone });
  b.checkOff(typed, "2026-12-20");
  assert.equal(b.data(typed).due, "2027-12-06");
});

test("one already stored as 'after it's done' (older data, an import) also keeps its date", () => {
  const { store, data, checkOff } = setup();
  store.put({ id: "old-yearly", type: "task", deleted: false, data: {
    title: "Steve's birthday", note: "", projectId: null, parentId: null, order: 1, tagIds: [], defer: "2026-12-01",
    due: "2026-12-06", flagged: false, completedAt: null, kind: "parallel", createdAt: "2025-01-01T00:00:00.000Z",
    repeat: yearly({ from: "completion", anchor: null }) } });
  checkOff("old-yearly", "2026-12-20");
  assert.deepEqual([data("old-yearly").defer, data("old-yearly").due], ["2027-12-01", "2027-12-06"]);
  checkOff("old-yearly", "2027-11-15");                                        // early, the next year
  assert.deepEqual([data("old-yearly").defer, data("old-yearly").due], ["2028-12-01", "2028-12-06"]);
});
