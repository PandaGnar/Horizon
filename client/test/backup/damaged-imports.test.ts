import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { outlineRows, flaggedRows, tagRows, forecastRows, forecastCounts, reviewRows } from "../../src/views.ts";
import { importData } from "../../src/backup.ts";
import { addTag } from "../../src/ops.ts";

const NOW = new Date(2026, 10, 2, 9, 0);

/** Imports `records` (which must be accepted), then builds the model and every view, which must still work. */
function importAndRender(records: unknown[]) {
  const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
  const tag = addTag(store, buildModel(store.records.values(), NOW), "phone");
  assert.equal(importData(store, JSON.stringify({ app: "horizon", version: 1, records })).imported, records.length);
  const m = buildModel(store.records.values(), NOW);
  const views = {
    inbox: outlineRows(m, "inbox", "all", new Set(), new Set()),
    flagged: flaggedRows(m, "all", new Set()),
    tag: tagRows(m, tag, "all", new Set()),
    forecast: forecastRows(m, m.today, new Set()),
    counts: forecastCounts(m, 7),
    review: reviewRows(m),
  };
  return { m, views };
}

describe("counterexamples: importing damaged backups", () => {
  // Intended (backup.ts doc): records missing fields are stored normalised, and nothing the import accepts may
  // break the app. Was: a project record missing lastReviewed passed validation (data is an object), and
  // buildModel then threw (addDays(undefined) -> "Cannot read properties of undefined"), so every view crashed on
  // every device the import synced to.
  test("a project missing fields is imported and still renders", () => {
    const { m } = importAndRender([{ id: "p1", type: "project", data: { name: "Half a project" } }]);
    assert.equal(m.projects.get("p1")!.data.name, "Half a project");
    assert.equal(m.projects.get("p1")!.data.status, "active");
  });

  // Same for an action missing tagIds. Was: accepted, then the Tag view threw (tagIds.includes on undefined).
  test("an action missing fields is imported and still renders", () => {
    const { m, views } = importAndRender([{ id: "t1", type: "task", data: { title: "Half an action" } }]);
    assert.ok(m.info.has("t1"), "the action is in the outline");
    assert.ok(JSON.stringify(views.inbox).includes("t1"), "the inbox shows it");
    assert.deepEqual(m.tasks.get("t1")!.data.tagIds, []);
  });
});
