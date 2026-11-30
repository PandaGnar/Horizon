// The date rules for repeating actions (see Repeat in types.ts). Pure functions over "YYYY-MM-DD" dates.
import type { Repeat } from "./types.ts";
import { addDays, dayDiff, fromDateStr, toDateStr } from "./dates.ts";

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAYS = [1, 2, 3, 4, 5];
const weekday = (s: string) => fromDateStr(s).getDay();
const daysIn = (y: number, m: number) => new Date(y, m + 1, 0).getDate();
const ymd = (y: number, m: number, d: number) => toDateStr(new Date(y, m, d));
/** No series step is this many dates apart; a bound on every loop below. */
const MAX_STEPS = 5000;

/** The date `months` months after `s`, on the same day, or the month's last day if it's shorter. */
function addMonths(s: string, months: number) {
  const d = fromDateStr(s);
  const y = d.getFullYear(), m = d.getMonth() + months;
  return ymd(y, m, Math.min(d.getDate(), daysIn(new Date(y, m, 1).getFullYear(), new Date(y, m, 1).getMonth())));
}

/** The same weekday as `anchor`, in the same week of the month (2nd Tuesday), `months` months later. A 5th one is the last. */
function sameWeekdayOfMonth(anchor: string, months: number) {
  const a = fromDateStr(anchor);
  const first = new Date(a.getFullYear(), a.getMonth() + months, 1);
  const y = first.getFullYear(), m = first.getMonth(), wd = a.getDay();
  const nth = Math.ceil(a.getDate() / 7);
  const firstMatch = 1 + ((wd - first.getDay() + 7) % 7);
  let day = firstMatch + 7 * (Math.min(nth, 5) - 1);
  if (nth >= 5 || day > daysIn(y, m)) { day = firstMatch; while (day + 7 <= daysIn(y, m)) day += 7; }
  return ymd(y, m, day);
}

/** `s`, or the first later day `days` allows. */
function roll(s: string, days: number[]) {
  if (!days.length) return s;
  let d = s;
  for (let i = 0; i < 7 && !days.includes(weekday(d)); i++) d = addDays(d, 1);
  return d;
}

/** The nominal dates of a schedule from step `k` on, before any moving to allowed days; for weekly, every listed day. */
function* nominal(r: Repeat, anchor: string, k: number): Generator<string> {
  for (; ; k++) {
    const n = k * r.every;
    switch (r.unit) {
      case "day": yield addDays(anchor, n); break;
      case "week": {
        const start = addDays(anchor, 7 * n - weekday(anchor));
        for (const d of r.days.length ? r.days : [weekday(anchor)]) {
          const s = addDays(start, d);
          if (s >= anchor) yield s;
        }
        break;
      }
      case "month": yield r.monthBy === "weekday" ? sameWeekdayOfMonth(anchor, n) : addMonths(anchor, n); break;
      case "year": yield addMonths(anchor, 12 * n); break;
    }
  }
}

/** A step a little before the one that reaches `after`, so a long-running series doesn't replay its whole past. */
function startStep(r: Repeat, anchor: string, after: string) {
  const days = dayDiff(anchor, after);
  if (days <= 0) return 0;
  const per = { day: 1, week: 7, month: 31, year: 366 }[r.unit] * r.every;
  return Math.max(0, Math.floor(days / per) - 1);
}

/** The first date of the schedule strictly after `after`. */
export function nextAfter(r: Repeat, after: string): string {
  const anchor = r.anchor ?? after;
  const rolls = r.unit !== "week";
  let i = 0;
  for (const s of nominal(r, anchor, startStep(r, anchor, after))) {
    const d = rolls ? roll(s, r.days) : s;
    if (d > after) return d;
    if (++i > MAX_STEPS) break;
  }
  return addDays(after, 1);
}

/** When an action repeating after completion comes back, if it's completed on `doneOn`. */
export function afterCompletion(r: Repeat, doneOn: string): string {
  const base = r.unit === "day" ? addDays(doneOn, r.every)
    : r.unit === "week" ? addDays(doneOn, 7 * r.every)
    : addMonths(doneOn, (r.unit === "year" ? 12 : 1) * r.every);
  return roll(base, r.days);
}

/**
 * Moving a schedule on from the date `current` when it's dealt with on `today`: the next date is the first one
 * after `current` that's still to come (today counts), and any in between were missed. Lists the latest 30 misses.
 */
export function catchUp(r: Repeat, current: string, today: string): { next: string; missed: string[] } {
  const missed: string[] = [];
  let d = nextAfter(r, current);
  for (let i = 0; d < today; i++) {
    if (i > MAX_STEPS) { d = nextAfter(r, addDays(today, -1)); break; }
    missed.push(d);
    if (missed.length > 30) missed.shift();
    d = nextAfter(r, d);
  }
  return { next: d, missed };
}

const ordinal = (n: number) => {
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th";
  return `${n}${s}`;
};
const same = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const orList = (names: string[]) => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
function allowed(days: number[]) {
  if (same(days, WEEKDAYS)) return "on a weekday";
  if (same(days, [0, 6])) return "on a weekend";
  return `on ${orList(days.map(d => DAY_NAMES[d]))}`;
}

/** The rule in words: "Every 2 weeks on Mon, Thu", "3 days after done, on a weekday". */
export function describeRepeat(r: Repeat): string {
  const unit = r.every === 1 ? r.unit : `${r.unit}s`;
  if (r.from === "completion") {
    return `${r.every} ${unit} after done${r.days.length ? `, ${allowed(r.days)}` : ""}`;
  }
  if (r.unit === "day" && r.every === 1 && same(r.days, WEEKDAYS)) return "Every weekday";
  const head = r.every === 1 ? `Every ${r.unit}` : `Every ${r.every} ${unit}`;
  const a = r.anchor ? fromDateStr(r.anchor) : null;
  let on = "";
  if (r.unit === "week") {
    const days = r.days.length ? r.days : a ? [a.getDay()] : [];
    on = days.length ? ` on ${days.map(d => DAY_NAMES[d]).join(", ")}` : "";
  } else if (a && r.unit === "month") {
    const nth = Math.ceil(a.getDate() / 7);
    on = r.monthBy === "weekday"
      ? ` on the ${nth >= 5 ? "last" : ordinal(nth)} ${DAY_NAMES[a.getDay()]}`
      : ` on the ${ordinal(a.getDate())}`;
  } else if (a && r.unit === "year") {
    on = ` on ${a.toLocaleDateString("en-US", { month: "short", day: "numeric" })}`;
  }
  const limit = r.unit !== "week" && r.days.length ? `, ${allowed(r.days)}` : "";
  return head + on + limit;
}
