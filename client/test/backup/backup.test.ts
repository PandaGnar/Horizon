import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore -- plain JS helper shared with the server tests
import { startServer } from "../../../server/test/helpers.mjs";
import { Store, memoryPersistence, type Persistence } from "../../src/store.ts";
import { buildModel, type Model } from "../../src/model.ts";
import { addTask, addProject, addTag, deleteItems } from "../../src/ops.ts";
import { exportData, importData } from "../../src/backup.ts";
import type { Rec, TaskData } from "../../src/types.ts";

type Server = Awaited<ReturnType<typeof startServer>>;

function device(base: string, token: string, persistence: Persistence = memoryPersistence()) {
  const store = new Store({ token, baseUrl: base, persistence, autoSync: false });
  return { store, model: () => buildModel(store.records.values()) };
}

/** A readable picture of the outline: "Project / parent / action [tags]". */
function describeOutline(m: Model) {
  const pathOf = (t: TaskData): string => {
    const parent = t.parentId ? m.tasks.get(t.parentId) : undefined;
    const prefix = parent ? pathOf(parent.data) : t.projectId ? m.projects.get(t.projectId)!.data.name : "Inbox";
    const tags = t.tagIds.map(id => m.tags.get(id)?.data.name).join(",");
    return `${prefix} / ${t.title}${tags ? ` [${tags}]` : ""}`;
  };
  return [...m.tasks.values()].map(t => pathOf(t.data)).sort();
}

describe("JSON export and import", () => {
  let s: Server;
  before(async () => { s = await startServer({ allowSignup: true }); });
  after(() => s.close());

  function seed(store: Store, model: () => Model) {
    const p = addProject(store, model(), { name: "Kitchen", due: "2026-12-01", flagged: true, note: "before winter" });
    const phone = addTag(store, model(), "phone");
    const g = addTask(store, model(), { title: "Appliances", projectId: p, kind: "sequential" });
    addTask(store, model(), { title: "Compare dishwashers", parentId: g, defer: "2026-11-10" });
    addTask(store, model(), { title: "Call Dana", projectId: p, tagIds: [phone], due: "2026-11-05T09:30", flagged: true, note: "about the oven" });
    addTask(store, model(), { title: "Loose idea", completedAt: "2026-11-01T10:00:00.000Z" });
    const gone = addTask(store, model(), { title: "Deleted" });
    deleteItems(store, model(), gone);
  }

  test("an export imported into a fresh account rebuilds the same outline", async () => {
    const a = device(s.base, await s.signup("source@example.com"));
    seed(a.store, a.model);
    const file = exportData(a.store);
    const live = (st: Store) => [...st.records.values()].filter(r => !r.deleted)
      .map(({ id, type, data }) => ({ id, type, data })).sort((x, y) => x.id.localeCompare(y.id));

    const tc = await s.signup("fresh@example.com");
    const c = device(s.base, tc);
    assert.equal(importData(c.store, file).imported, 6); // project, tag, 4 actions; the deleted one isn't exported
    await c.store.sync();
    const d = device(s.base, tc);
    await d.store.sync();

    assert.deepEqual(describeOutline(d.model()), [
      "Inbox / Loose idea",
      "Kitchen / Appliances",
      "Kitchen / Appliances / Compare dishwashers",
      "Kitchen / Call Dana [phone]",
    ]);
    // Everything else comes back too: order, dates, flags, notes, kinds, completion.
    assert.deepEqual(live(d.store), live(a.store));
  });

  test("importing puts back the exported version of items that were changed since", async () => {
    const a = device(s.base, await s.signup("rollback@example.com"));
    const id = addTask(a.store, a.model(), { title: "as exported" });
    const file = exportData(a.store);
    a.store.update<TaskData>(id, { title: "changed later" });
    const extra = addTask(a.store, a.model(), { title: "added after export" });
    importData(a.store, file);
    assert.equal(a.model().tasks.get(id)!.data.title, "as exported");
    assert.ok(a.model().tasks.has(extra), "items not in the backup are left alone");
  });

  test("files that aren't Horizon backups are refused without changing anything", () => {
    const a = device(s.base, "unused");
    addTask(a.store, a.model(), { title: "untouched" });
    const before = JSON.stringify([...a.store.records.values()]);
    const valid = { id: "ok", type: "task", data: { title: "fine" } };
    for (const bad of ["not json", "{}", JSON.stringify({ app: "horizon", version: 99, records: [] }),
      JSON.stringify({ app: "other", version: 1, records: [] }),
      JSON.stringify({ app: "horizon", version: 1, records: [{ id: "x", type: "virus", data: {} }] }),
      JSON.stringify({ app: "horizon", version: 1, records: [valid, { id: "y", type: "task", data: [] }] })]) {
      assert.throws(() => importData(a.store, bad), /backup/i);
    }
    assert.equal(JSON.stringify([...a.store.records.values()]), before);
    assert.equal(a.store.status.pending, 1, "nothing was queued for sync either");
  });

  test("imported records are live, even ones marked deleted in the file or deleted on this device", () => {
    const a = device(s.base, "unused");
    const gone = addTask(a.store, a.model(), { title: "deleted here" });
    deleteItems(a.store, a.model(), gone);
    const file = JSON.stringify({ app: "horizon", version: 1, records: [
      { id: gone, type: "task", data: { title: "deleted here" } },
      { id: "marked", type: "task", data: { title: "marked deleted in the file" }, deleted: true },
    ] });
    importData(a.store, file);
    for (const id of [gone, "marked"]) assert.equal(a.store.records.get(id)!.deleted, false);
    assert.deepEqual([...a.model().tasks.values()].map(t => t.data.title).sort(), ["deleted here", "marked deleted in the file"]);
  });

  test("due and defer times with seconds are kept, to the minute", () => {
    const a = device(s.base, "unused");
    importData(a.store, JSON.stringify({ app: "horizon", version: 1, records: [
      { id: "t", type: "task", data: { title: "x", due: "2026-11-05T09:00:00", defer: "2026-11-04T08:30:15.250", note: "keep", extra: 1 } },
      { id: "p", type: "project", data: { name: "P", due: "2026-11-20T17:45:59" } },
    ] }));
    const t = a.store.records.get("t") as Rec<TaskData & { extra: number }>;
    assert.equal(t.data.due, "2026-11-05T09:00");
    assert.equal(t.data.defer, "2026-11-04T08:30");
    assert.equal(t.data.note, "keep");
    assert.equal(t.data.extra, 1, "fields this version doesn't know are kept on import");
    assert.equal(a.model().projects.get("p")!.data.due, "2026-11-20T17:45");
  });
});
