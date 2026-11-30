// The Recent filter: what can be done now, plus what was checked off in the last 7 days (today and the 6 before).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { flaggedRows, outlineRows } from "../../src/views.ts";
import { addTask } from "../../src/ops.ts";
import type { TaskData } from "../../src/types.ts";

// Monday, Nov 2 2026, 9:00 local.
const NOW = new Date(2026, 10, 2, 9, 0);
const daysAgo = (n: number) => new Date(2026, 10, 2 - n, 18, 0).toISOString();

function setup() {
  const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
  const model = () => buildModel(store.records.values(), NOW);
  const add = (title: string, fields: Partial<TaskData> = {}) => addTask(store, model(), { title, ...fields });
  const done = (title: string, completedAt: string, fields: Partial<TaskData> = {}) => {
    const id = add(title, fields);
    store.update<TaskData>(id, { completedAt });
    return id;
  };
  const titles = (rows: { kind: string; id?: string }[]) =>
    rows.filter(r => r.kind === "task").map(r => model().tasks.get(r.id!)!.data.title).sort();
  return { store, model, add, done, titles };
}

test("Recent shows what's available and what was checked off in the last 7 days", () => {
  const { model, add, done, titles } = setup();
  add("Available now");
  add("Deferred", { defer: "2026-11-20" });
  done("Done today", daysAgo(0));
  done("Done 6 days ago", daysAgo(6));
  done("Done 7 days ago", daysAgo(7));
  done("Done last month", daysAgo(30));
  assert.deepEqual(titles(outlineRows(model(), "inbox", "recent", new Set(), new Set())),
    ["Available now", "Done 6 days ago", "Done today"]);
});

test("Recent applies to flat lists too", () => {
  const { model, add, done, titles } = setup();
  add("Flagged, available", { flagged: true });
  done("Flagged, done yesterday", daysAgo(1), { flagged: true });
  done("Flagged, done long ago", daysAgo(40), { flagged: true });
  assert.deepEqual(titles(flaggedRows(model(), "recent", new Set())), ["Flagged, available", "Flagged, done yesterday"]);
});
