// Reordering projects (dragging them in the sidebar): before another project, at the end, or into another folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { addFolder, addProject, reorderProject } from "../../src/ops.ts";
import type { ProjectData } from "../../src/types.ts";

function setup() {
  const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
  const model = () => buildModel(store.records.values(), new Date(2026, 10, 4, 9, 0));
  const names = (folderId: string | null) =>
    model().projectOrder.filter(p => p.data.folderId === folderId).map(p => p.data.name);
  return { store, model, names };
}

test("a project moves to just before another, or to the end of its list", () => {
  const { store, model, names } = setup();
  const [a, , c] = ["A", "B", "C"].map(name => addProject(store, model(), { name }));
  assert.equal(reorderProject(store, model(), c, { folderId: null, beforeId: a }), true);
  assert.deepEqual(names(null), ["C", "A", "B"]);
  reorderProject(store, model(), c, { folderId: null, beforeId: null });
  assert.deepEqual(names(null), ["A", "B", "C"]);
});

test("dropped among another folder's projects, it moves into that folder there; onto the folder, to its end", () => {
  const { store, model, names } = setup();
  const loose = addProject(store, model(), { name: "Loose" });
  const garage = addFolder(store, model(), "Garage");
  const paint = addProject(store, model(), { name: "Paint", folderId: garage });
  addProject(store, model(), { name: "Shelves", folderId: garage });

  reorderProject(store, model(), loose, { folderId: garage, beforeId: paint });
  assert.deepEqual(names(garage), ["Loose", "Paint", "Shelves"]);
  assert.deepEqual(names(null), []);

  reorderProject(store, model(), paint, { folderId: null, beforeId: null });   // back out to the loose list
  assert.deepEqual(names(null), ["Paint"]);
  reorderProject(store, model(), paint, { folderId: garage, beforeId: null }); // onto the folder: its end
  assert.deepEqual(names(garage), ["Loose", "Shelves", "Paint"]);
});

test("projects with the same order (added on two devices at once) still move", () => {
  const { store, model, names } = setup();
  for (const [id, name] of [["p1", "One"], ["p2", "Two"], ["p3", "Three"]]) {
    store.put({ id, type: "project", deleted: false, data: { name, note: "", folderId: null, order: 1, kind: "parallel", status: "active",
      defer: null, due: null, flagged: false, reviewEvery: 7, lastReviewed: "2026-11-04", completedAt: null, goalId: null } as ProjectData });
  }
  const before = names(null);
  const last = model().projectOrder.at(-1)!.id;
  reorderProject(store, model(), last, { folderId: null, beforeId: model().projectOrder[0].id });
  assert.deepEqual(names(null), [before[2], before[0], before[1]]);
});

test("nothing moves for a project before itself, an unknown project, or a spot that isn't in that list", () => {
  const { store, model, names } = setup();
  const a = addProject(store, model(), { name: "A" });
  const garage = addFolder(store, model(), "Garage");
  const inside = addProject(store, model(), { name: "Inside", folderId: garage });
  assert.equal(reorderProject(store, model(), a, { folderId: null, beforeId: a }), false);
  assert.equal(reorderProject(store, model(), "nope", { folderId: null, beforeId: null }), false);
  assert.equal(reorderProject(store, model(), a, { folderId: null, beforeId: inside }), false);  // Inside isn't loose
  assert.equal(reorderProject(store, model(), a, { folderId: "no-such-folder", beforeId: null }), false);
  assert.deepEqual([names(null), names(garage)], [["A"], ["Inside"]]);
});
