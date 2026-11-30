// Quick entry's ~ token for repeats, and what an action typed with one starts out as.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { addTask } from "../../src/ops.ts";
import { parseEntry } from "../../src/entry.ts";
import type { TaskData } from "../../src/types.ts";

// Wednesday, Nov 4 2026.
const NOW = new Date(2026, 10, 4, 9, 0);
const TODAY = "2026-11-04";
const model = () => buildModel([], NOW);
const rule = (text: string) => parseEntry(text, model(), TODAY).repeat;
const base = { from: "schedule", every: 1, days: [], monthBy: "date" };

describe("~ in quick entry", () => {
  const cases: [string, object | null][] = [
    ["~daily", { ...base, unit: "day" }],
    ["~weekly", { ...base, unit: "week" }],
    ["~monthly", { ...base, unit: "month" }],
    ["~yearly", { ...base, unit: "year" }],
    ["~3d", { ...base, unit: "day", every: 3 }],
    ["~2w", { ...base, unit: "week", every: 2 }],
    ["~6m", { ...base, unit: "month", every: 6 }],
    ["~1y", { ...base, unit: "year" }],
    ["~weekdays", { ...base, unit: "day", days: [1, 2, 3, 4, 5] }],
    ["~mon", { ...base, unit: "week", days: [1] }],
    ["~mon,thu", { ...base, unit: "week", days: [1, 4] }],
    ["~+3d", { ...base, from: "completion", unit: "day", every: 3 }],
    ["~+2w", { ...base, from: "completion", unit: "week", every: 2 }],
    ["~0d", null],
    ["~often", null],
  ];
  for (const [tok, expected] of cases) test(tok, () => assert.deepEqual(rule(`Do it ${tok}`), expected));

  test("the token is taken out of the title; an unknown one stays in it", () => {
    assert.equal(parseEntry("Water plants ~+3d", model(), TODAY).title, "Water plants");
    assert.equal(parseEntry("Water plants ~often", model(), TODAY).title, "Water plants ~often");
  });
});

describe("an action typed with a repeat", () => {
  test("a schedule with no date starts on its first date, as the due date", () => {
    const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
    const e = parseEntry("Bins ~mon,thu", model(), TODAY);
    const id = addTask(store, buildModel(store.records.values(), NOW), { title: e.title, due: e.due, defer: e.defer, repeat: e.repeat });
    const d = store.records.get(id)!.data as TaskData;
    assert.equal(d.due, "2026-11-05");
    assert.deepEqual(d.repeat, { ...base, unit: "week", days: [1, 4], anchor: "2026-11-05", log: [] });
  });

  test("a schedule with a due date counts from it", () => {
    const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
    const e = parseEntry("Rent !11/30 ~monthly", model(), TODAY);
    const id = addTask(store, buildModel(store.records.values(), NOW), { title: e.title, due: e.due, defer: e.defer, repeat: e.repeat });
    const d = store.records.get(id)!.data as TaskData;
    assert.equal(d.due, "2026-11-30");
    assert.equal(d.repeat!.anchor, "2026-11-30");
  });
});
