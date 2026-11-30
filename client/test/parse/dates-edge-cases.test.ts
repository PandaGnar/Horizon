import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { parseDateWord } from "../../src/dates.ts";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { parseEntry } from "../../src/entry.ts";

const TODAY = "2026-11-02"; // a Monday

describe("counterexamples: date words", () => {
  // Intended: dates that don't exist are not dates; the word should be rejected (null) so it stays in the title
  // instead of silently becoming a different day. Was: new Date() rolled them over: 2/30 -> Mar 2, 4/31 -> May 1,
  // feb30 -> Mar 2, and ISO strings were only checked by regex, so "2026-02-30" / "2026-13-01" were stored verbatim
  // (they then never matched any Forecast day).
  const invalid = ["2/30", "4/31", "feb30", "apr31", "2026-02-30", "2026-13-01"];
  for (const w of invalid) {
    test(`"${w}" is not a valid date`, () => assert.equal(parseDateWord(w, TODAY), null));
  }

  // Intended: "+1m" from Jan 31 is the end of February (clamped), not March. Was: setMonth overflowed to Mar 3.
  test(`"1m" from Jan 31 lands in February`, () => {
    assert.equal(parseDateWord("1m", "2026-01-31"), "2026-02-28");
  });

  // Same defect seen through quick entry. Was: "!2/30" became a due date of March 2 instead of staying in the title.
  test("quick entry doesn't turn !2/30 into March 2", () => {
    const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
    const e = parseEntry("Pay rent !2/30", buildModel(store.records.values()), TODAY);
    assert.equal(e.due, null);
  });
});
