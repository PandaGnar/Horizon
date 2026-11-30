// Import refuses what sync can't carry, and export writes only what import accepts.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { exportData, importData } from "../../src/backup.ts";
import { tooDeep, fitsSize, isValidId, MAX_DATA_BYTES } from "../../src/schema.ts";
import type { Rec } from "../../src/types.ts";

const newStore = () => new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
const file = (records: unknown[]) => JSON.stringify({ app: "horizon", version: 1, records });

describe("import limits", () => {
  test("records with a bad id, too much data or too deep nesting are skipped and counted; the rest import", () => {
    const store = newStore();
    const result = importData(store, file([
      { id: "x".repeat(65), type: "task", data: { title: "long id" } },
      { id: "has space", type: "task", data: { title: "bad id" } },
      { id: "inbox", type: "task", data: { title: "reserved" } },
      { id: "big", type: "task", data: { title: "big", note: "é".repeat(MAX_DATA_BYTES / 2) } },
      { id: "deep", type: "task", data: { title: "deep", x: JSON.parse("[".repeat(65) + "]".repeat(65)) } },
      { id: "ok", type: "task", data: { title: "fine" } },
    ]));
    assert.deepEqual(result, { imported: 1, skipped: 5 });
    assert.deepEqual([...store.records.keys()], ["ok"]);
  });

  test("an id that's a different type here refuses the whole file, naming the record, and writes nothing", () => {
    const store = newStore();
    const p = store.create("project", { name: "Kitchen" });
    const before = JSON.stringify([...store.records.values()]);
    assert.throws(() => importData(store, file([
      { id: "new", type: "task", data: { title: "harmless" } },
      { id: p, type: "task", data: { title: "Not a project" } },
    ])), (e: Error) => e.message.includes(p) && e.message.includes("Not a project") && /project/.test(e.message));
    assert.equal(JSON.stringify([...store.records.values()]), before);
    assert.equal(store.status.pending, 1);
  });

  test("the same id twice in one file with different types is refused too", () => {
    const store = newStore();
    assert.throws(() => importData(store, file([
      { id: "a", type: "tag", data: { name: "t" } },
      { id: "a", type: "folder", data: { name: "f" } },
    ])), /"f"/);
    assert.equal(store.records.size, 0);
  });

  test("unknown fields are kept (a newer version wrote them); a missing title becomes empty", () => {
    const store = newStore();
    importData(store, file([{ id: "t", type: "task", data: { note: "n", extra: { a: 1 } } }]));
    const d = store.records.get("t")!.data as Record<string, unknown>;
    assert.equal(d.title, "");
    assert.equal(d.note, "n");
    assert.deepEqual(d.extra, { a: 1 });
  });
});

describe("export", () => {
  test("writes normalised data, keeping unknown fields, which imports again", () => {
    const store = newStore();
    const odd: Rec = { id: "odd", type: "project", data: { name: 5, lastReviewed: "2026-10-01T09:00:00", future: [1] }, deleted: false, updatedAt: 1 };
    store.records.set(odd.id, odd);
    const out = JSON.parse(exportData(store, new Date(2026, 10, 2)));
    const data = out.records[0].data;
    assert.equal(data.name, "");
    assert.equal(data.lastReviewed, "2026-10-01");
    assert.deepEqual(data.future, [1]);
    assert.deepEqual(importData(newStore(), JSON.stringify(out)), { imported: 1, skipped: 0 });
  });
});

describe("limit helpers", () => {
  test("tooDeep counts the data object as level 1 and survives absurd depth", () => {
    assert.equal(tooDeep({ a: JSON.parse("[".repeat(63) + "]".repeat(63)) }), false);
    assert.equal(tooDeep({ a: JSON.parse("[".repeat(64) + "]".repeat(64)) }), true);
    assert.equal(tooDeep(JSON.parse("[".repeat(100_000) + "]".repeat(100_000))), true);
  });

  test("fitsSize measures UTF-8 bytes and refuses what can't be serialised", () => {
    assert.equal(fitsSize({ n: "a".repeat(MAX_DATA_BYTES - 10) }), true);
    assert.equal(fitsSize({ n: "é".repeat(MAX_DATA_BYTES / 2) }), false);
    assert.equal(fitsSize({ n: 1n }), false);
  });

  test("isValidId follows the server's rule", () => {
    for (const ok of ["a", "A-z_0", "x".repeat(64), crypto.randomUUID()]) assert.ok(isValidId(ok), ok);
    for (const bad of ["", "x".repeat(65), "a b", "a/b", "inbox", 5, null]) assert.ok(!isValidId(bad), String(bad));
  });
});
