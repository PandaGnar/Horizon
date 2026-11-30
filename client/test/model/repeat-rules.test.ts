// The date rules behind repeating actions: which dates a series falls on, and when it comes back after completion.
// Expected dates are worked out by hand from a calendar (Nov 2 2026 is a Monday).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { nextAfter, afterCompletion, catchUp, describeRepeat } from "../../src/recur.ts";
import type { Repeat } from "../../src/types.ts";

const rule = (r: Partial<Repeat>): Repeat =>
  ({ from: "schedule", every: 1, unit: "day", days: [], monthBy: "date", anchor: "2026-11-02", log: [], ...r });

/** The first `n` dates of a schedule, starting from its anchor. */
function first(r: Repeat, n: number) {
  const out = [r.anchor!];
  while (out.length < n) out.push(nextAfter(r, out.at(-1)!));
  return out;
}

describe("schedules", () => {
  test("every 3 days", () => {
    assert.deepEqual(first(rule({ every: 3 }), 4), ["2026-11-02", "2026-11-05", "2026-11-08", "2026-11-11"]);
  });

  test("every 2 weeks on Monday and Thursday", () => {
    assert.deepEqual(first(rule({ unit: "week", every: 2, days: [1, 4] }), 5),
      ["2026-11-02", "2026-11-05", "2026-11-16", "2026-11-19", "2026-11-30"]);
  });

  test("weekly with no days picked falls on the anchor's weekday", () => {
    assert.deepEqual(first(rule({ unit: "week", anchor: "2026-11-04" }), 3), ["2026-11-04", "2026-11-11", "2026-11-18"]);
  });

  test("monthly on the 31st lands on the last day of shorter months, without drifting", () => {
    assert.deepEqual(first(rule({ unit: "month", anchor: "2026-01-31" }), 5),
      ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31"]);
  });

  test("monthly on the same weekday: the 2nd Tuesday", () => {
    // Nov 10 2026 is the 2nd Tuesday.
    assert.deepEqual(first(rule({ unit: "month", monthBy: "weekday", anchor: "2026-11-10" }), 4),
      ["2026-11-10", "2026-12-08", "2027-01-12", "2027-02-09"]);
  });

  test("monthly on the same weekday: a 5th Friday means the last Friday", () => {
    // Oct 30 2026 is the 5th (and last) Friday of October.
    assert.deepEqual(first(rule({ unit: "month", monthBy: "weekday", anchor: "2026-10-30" }), 3),
      ["2026-10-30", "2026-11-27", "2026-12-25"]);
  });

  test("yearly on Feb 29 is Feb 28 in other years, and Feb 29 again in leap years", () => {
    assert.deepEqual(first(rule({ unit: "year", anchor: "2028-02-29" }), 5),
      ["2028-02-29", "2029-02-28", "2030-02-28", "2031-02-28", "2032-02-29"]);
  });

  test("monthly on the 15th, moved to the next weekday when it falls on a weekend", () => {
    // Nov 15 2026 is a Sunday, Aug 15 2027 a Sunday.
    const r = rule({ unit: "month", anchor: "2026-10-15", days: [1, 2, 3, 4, 5] });
    assert.deepEqual(first(r, 3), ["2026-10-15", "2026-11-16", "2026-12-15"]);
    assert.equal(nextAfter(r, "2027-07-31"), "2027-08-16");
  });

  test("every day on weekdays only", () => {
    // Fri Nov 6 → Mon Nov 9: the weekend days both move to Monday, and Monday comes once.
    assert.deepEqual(first(rule({ anchor: "2026-11-05", days: [1, 2, 3, 4, 5] }), 4),
      ["2026-11-05", "2026-11-06", "2026-11-09", "2026-11-10"]);
  });

  test("the next date after any day, not only after a date of the series", () => {
    const r = rule({ unit: "week", every: 2, days: [1, 4] });
    assert.equal(nextAfter(r, "2026-11-10"), "2026-11-16"); // a Tuesday in the off week
    assert.equal(nextAfter(r, "2026-10-01"), "2026-11-02"); // before the series starts
  });
});

describe("after completion", () => {
  test("3 days after the day it's done", () => {
    assert.equal(afterCompletion(rule({ from: "completion", every: 3, anchor: null }), "2026-11-04"), "2026-11-07");
  });

  test("a month after Jan 31 is Feb 28", () => {
    assert.equal(afterCompletion(rule({ from: "completion", unit: "month", anchor: null }), "2027-01-31"), "2027-02-28");
  });

  test("2 weeks later, moved forward to a weekend day", () => {
    // Done Wed Nov 4 → Wed Nov 18 → Sat Nov 21.
    assert.equal(afterCompletion(rule({ from: "completion", unit: "week", every: 2, days: [0, 6], anchor: null }), "2026-11-04"), "2026-11-21");
  });
});

describe("catching up a late schedule", () => {
  test("dates that passed while it was late are missed; the next one is the first still to come", () => {
    // Weekly on Mondays, due Mon Nov 2, done Wed Nov 18.
    assert.deepEqual(catchUp(rule({ unit: "week" }), "2026-11-02", "2026-11-18"),
      { next: "2026-11-23", missed: ["2026-11-09", "2026-11-16"] });
  });

  test("a date falling on the day it's done is the next one, not a missed one", () => {
    // Daily, due Nov 2, done Nov 4: Nov 3 was missed and Nov 4's is still to do.
    assert.deepEqual(catchUp(rule({}), "2026-11-02", "2026-11-04"), { next: "2026-11-04", missed: ["2026-11-03"] });
  });

  test("done early, the series simply moves on", () => {
    assert.deepEqual(catchUp(rule({ unit: "week" }), "2026-11-09", "2026-11-04"), { next: "2026-11-16", missed: [] });
  });

  test("years behind on a daily schedule stays quick and lists a bounded number of misses", () => {
    const started = Date.now();
    const { next, missed } = catchUp(rule({ anchor: "2016-01-01" }), "2016-01-01", "2026-11-04");
    assert.equal(next, "2026-11-04");
    assert.ok(missed.length <= 30);
    assert.equal(missed.at(-1), "2026-11-03");
    assert.ok(Date.now() - started < 1000);
  });
});

describe("in words", () => {
  const cases: [Partial<Repeat>, string][] = [
    [{}, "Every day"],
    [{ every: 3 }, "Every 3 days"],
    [{ unit: "week", days: [1, 4], every: 2 }, "Every 2 weeks on Mon, Thu"],
    [{ unit: "week", anchor: "2026-11-04" }, "Every week on Wed"],
    [{ days: [1, 2, 3, 4, 5] }, "Every weekday"],
    [{ unit: "month", anchor: "2026-01-31" }, "Every month on the 31st"],
    [{ unit: "month", monthBy: "weekday", anchor: "2026-11-10" }, "Every month on the 2nd Tue"],
    [{ unit: "month", monthBy: "weekday", anchor: "2026-10-30" }, "Every month on the last Fri"],
    [{ unit: "month", anchor: "2026-10-15", days: [1, 2, 3, 4, 5] }, "Every month on the 15th, on a weekday"],
    [{ unit: "year", anchor: "2026-03-14" }, "Every year on Mar 14"],
    [{ from: "completion", every: 3, anchor: null }, "3 days after done"],
    [{ from: "completion", unit: "week", every: 2, days: [0, 6], anchor: null }, "2 weeks after done, on a weekend"],
    [{ from: "completion", unit: "month", days: [2, 4], anchor: null }, "1 month after done, on Tue or Thu"],
  ];
  for (const [r, words] of cases) test(words, () => assert.equal(describeRepeat(rule(r)), words));
});
