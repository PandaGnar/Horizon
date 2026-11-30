// Dates typed into the due and defer fields: everything quick entry takes, plus the way people say it
// ("+1 day", "in 2 weeks", "Nov 13"). Expected dates are worked out by hand (Nov 2 2026 is a Monday).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDateText } from "../../src/dates.ts";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { parseEntry } from "../../src/entry.ts";

const TODAY = "2026-11-02";

test("numbers of days, weeks, months and years, written out or short, with or without + or 'in'", () => {
  const cases: [string, string][] = [
    ["+1 day", "2026-11-03"], ["1 day", "2026-11-03"], ["+1day", "2026-11-03"], ["+3 days", "2026-11-05"], ["in 3 days", "2026-11-05"],
    ["2 weeks", "2026-11-16"], ["+2 wks", "2026-11-16"], ["in 2 weeks", "2026-11-16"], ["+2w", "2026-11-16"],
    ["1 month", "2026-12-02"], ["+3 mos", "2027-02-02"], ["1 year", "2027-11-02"], ["+2y", "2028-11-02"],
  ];
  for (const [text, want] of cases) assert.equal(parseDateText(text, TODAY), want, text);
});

test("the words quick entry takes, in any case and with spaces around them", () => {
  const cases: [string, string][] = [
    ["today", "2026-11-02"], ["  TOMORROW ", "2026-11-03"], ["tom", "2026-11-03"], ["fri", "2026-11-06"], ["Friday", "2026-11-06"],
    ["12/6", "2026-12-06"], ["nov13", "2026-11-13"], ["Nov 13", "2026-11-13"], ["December 6", "2026-12-06"], ["2026-11-13", "2026-11-13"],
  ];
  for (const [text, want] of cases) assert.equal(parseDateText(text, TODAY), want, text);
});

test("anything else isn't a date", () => {
  for (const text of ["", "   ", "soon", "+1 dayz", "1 fortnight", "2/30", "in", "+0.5 days"]) {
    assert.equal(parseDateText(text, TODAY), null, JSON.stringify(text));
  }
});

test("quick entry takes the written-out units too, as one word: !+1day, ^2weeks", () => {
  const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
  const e = parseEntry("Call the bank !+1day ^2weeks", buildModel(store.records.values()), TODAY);
  assert.deepEqual([e.title, e.due, e.defer], ["Call the bank", "2026-11-03", "2026-11-16"]);
});
