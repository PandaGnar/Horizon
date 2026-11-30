import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { exportData, importData } from "../../src/backup.ts";
import { normaliseProject } from "../../src/schema.ts";
import { rank } from "../../src/fuzzy.ts";
import type { Rec } from "../../src/types.ts";

const NOW = new Date(2026, 10, 2, 9, 0);
const newStore = () => new Store({ token: "", persistence: memoryPersistence(), autoSync: false });

describe("counterexamples (round 2): backups", () => {
  // Intended: "Export backup" produces a file that "Import backup" accepts; a backup that can't be restored is no
  // backup. Records synced from older or buggy versions may lack fields; the app shows such an action (as an
  // untitled action, via schema.ts). Was: exportData() writes the raw stored data, and importData() refuses the
  // whole file if any task lacks a title, so one damaged record that the app itself displays makes the user's own
  // export unrestorable.
  test("an export of an account the app displays fine can be imported again", () => {
    const store = newStore();
    store.create("task", { title: "Fine" });
    // Arrived by sync from an older version: no title field.
    const old: Rec = { id: "old", type: "task", data: { note: "from an old version" }, deleted: false, updatedAt: 1 };
    store.records.set(old.id, old);
    assert.ok(buildModel(store.records.values(), NOW).info.has("old"), "the app shows it");

    const file = exportData(store, NOW);
    const fresh = newStore();
    assert.doesNotThrow(() => importData(fresh, file));
    assert.equal(buildModel(fresh.records.values(), NOW).tasks.size, 2);
  });
});

describe("counterexamples (round 2): normalisation", () => {
  // Intended (schema.ts): "Other versions or tools may add seconds"; those are cut to the minute, not dropped.
  // Was: due and defer are cut, but lastReviewed with a time and seconds isn't a date to isDateStr, so it is
  // replaced by today: a project last reviewed weeks ago silently stops coming up for review.
  test("a lastReviewed with a time and seconds keeps its date", () => {
    const p = normaliseProject({ name: "P", lastReviewed: "2026-10-01T09:00:00" }, "2026-11-02");
    assert.equal(p.lastReviewed, "2026-10-01");
  });
});

describe("counterexamples (round 2): command palette ranking", () => {
  // Intended (fuzzy.ts): "Whole substrings beat scattered letters", and spaces in the query don't matter. Was: the
  // query's spaces are removed but the text's aren't, so a query that is literally the start of a title ("pay r" of
  // "Pay rent") can never be a substring of it and falls to the scattered-letters tier (score < 100), while a title
  // that merely contains "payr" mid-word ("Prepayroll check") gets the substring score (~99.7) and ranks first.
  // ("Payroll report" scores 150 against "Pay rent"'s ~14.)
  test("typing the start of a title, with its space, ranks that title first", () => {
    assert.deepEqual(rank("pay r", ["Prepayroll check", "Pay rent"], s => s), ["Pay rent", "Prepayroll check"]);
  });
});
