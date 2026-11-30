import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { fuzzyScore, rank } from "../../src/fuzzy.ts";

describe("command palette matching", () => {
  test("letters must appear in order; anything else doesn't match", () => {
    assert.ok(fuzzyScore("kit", "Kitchen renovation") > 0);
    assert.ok(fuzzyScore("krn", "Kitchen renovation") > 0);   // initials across words
    assert.equal(fuzzyScore("xyz", "Kitchen renovation"), 0);
    assert.equal(fuzzyScore("nk", "Kitchen"), 0);              // out of order
  });

  test("case and extra spaces don't matter", () => {
    assert.equal(fuzzyScore("KIT CHEN", "kitchen"), fuzzyScore("kitchen", "Kitchen"));
  });

  test("an empty query matches everything equally", () => {
    assert.equal(fuzzyScore("", "Anything"), fuzzyScore("  ", "Something else"));
  });

  test("prefixes beat word starts, which beat scattered letters", () => {
    const items = ["Take it easy", "Kitchen renovation", "Pick up kit"];
    assert.deepEqual(rank("kit", items, s => s), ["Kitchen renovation", "Pick up kit", "Take it easy"]);
  });

  test("ranking drops non-matches and keeps ties in their original order", () => {
    assert.deepEqual(rank("go", ["Go to Inbox", "Go to Forecast", "Sync now"], s => s), ["Go to Inbox", "Go to Forecast"]);
  });
});
