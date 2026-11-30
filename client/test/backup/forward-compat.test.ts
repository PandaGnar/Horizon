// Backups keep fields this version doesn't know (written by a newer version), within the sync server's limits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { exportData, importData } from "../../src/backup.ts";
import { MAX_DATA_BYTES } from "../../src/schema.ts";

const newStore = () => new Store({ token: "t", persistence: memoryPersistence(), autoSync: false });
const file = (records: unknown[]) => JSON.stringify({ app: "horizon", version: 1, records });
const data = (s: Store, id: string) => s.records.get(id)!.data as Record<string, unknown>;

// Ported from the reviewer's "import/export dropping newer-version fields".
test("export keeps a newer version's fields, normalising the known ones", () => {
  const s = newStore();
  s.create("task", { title: 5, estimate: 30, nested: { a: [1] } } as object, "abc");
  const out = JSON.parse(exportData(s));
  assert.equal(out.records[0].data.estimate, 30);
  assert.deepEqual(out.records[0].data.nested, { a: [1] });
  assert.equal(out.records[0].data.title, "", "known fields are still normalised");
});

test("import keeps a newer version's fields", () => {
  const s = newStore();
  s.create("task", { title: "a", estimate: 30 } as object, "abc");
  importData(s, file([{ id: "abc", type: "task", data: { title: "a", estimate: 30 } }]));
  assert.equal(data(s, "abc").estimate, 30);
});

test("export then import round-trips unknown fields", () => {
  const a = newStore();
  a.create("project", { name: "P", colour: "teal" } as object, "p");
  const b = newStore();
  assert.deepEqual(importData(b, exportData(a)), { imported: 1, skipped: 0 });
  assert.equal(data(b, "p").colour, "teal");
});

test("a record whose data, filled out by normalising, would pass the size limit is skipped", () => {
  const s = newStore();
  // Just under the limit as written; the defaults normalising adds push it over.
  const filler = "x".repeat(MAX_DATA_BYTES - 40);
  const r = importData(s, file([{ id: "t", type: "task", data: { f: filler } }, { id: "ok", type: "task", data: { title: "ok" } }]));
  assert.deepEqual(r, { imported: 1, skipped: 1 });
  assert.ok(!s.records.has("t"));
});

test("unknown fields nested too deeply are skipped with their record", () => {
  const s = newStore();
  const deep = JSON.parse("[".repeat(70) + "]".repeat(70));
  assert.deepEqual(importData(s, file([{ id: "t", type: "task", data: { title: "t", x: deep } }])), { imported: 0, skipped: 1 });
});

test("unknown fields can't smuggle in a prototype", () => {
  const s = newStore();
  importData(s, '{"app":"horizon","version":1,"records":[{"id":"t","type":"task","data":{"title":"t","__proto__":{"polluted":1}}}]}');
  const d = data(s, "t");
  assert.equal(Object.getPrototypeOf(d), Object.prototype);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});
