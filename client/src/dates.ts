// Local calendar dates as "YYYY-MM-DD", optionally with "THH:mm".

const pad = (n: number) => String(n).padStart(2, "0");
export const toDateStr = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const todayStr = () => toDateStr(new Date());
export const datePart = (s: string) => s.slice(0, 10);
export const timePart = (s: string) => (s.length > 10 ? s.slice(11, 16) : null);

function parts(s: string) {
  const [y, m, d] = s.slice(0, 10).split("-").map(Number);
  return [y, m - 1, d] as const;
}
export const fromDateStr = (s: string) => new Date(...parts(s));
const utc = (s: string) => Date.UTC(...parts(s));

export function addDays(s: string, n: number) {
  const d = fromDateStr(s);
  d.setDate(d.getDate() + n);
  return toDateStr(d);
}
export const dayDiff = (from: string, to: string) => Math.round((utc(to) - utc(from)) / 86_400_000);

/** month is 0-based. */
const daysInMonth = (year: number, month: number) => new Date(year, month + 1, 0).getDate();

/** A real "YYYY-MM-DD" or "YYYY-MM-DDTHH:mm" (no Feb 30, no month 13, no 24:00). */
export function isDateStr(s: unknown): s is string {
  const m = typeof s === "string" && /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  if (mo < 0 || mo > 11 || d < 1 || d > daysInMonth(y, mo)) return false;
  return m[4] === undefined || (Number(m[4]) < 24 && Number(m[5]) < 60);
}

function toDateTime(s: string, fallbackTime: string) {
  const d = fromDateStr(s);
  const [h, m] = (timePart(s) ?? fallbackTime).split(":").map(Number);
  d.setHours(h, m, 0, 0);
  return d;
}
/** Due: date-only means end of that day. */
export const dueMoment = (s: string) => toDateTime(s, "23:59");
/** Defer: date-only means start of that day. */
export const deferMoment = (s: string) => toDateTime(s, "00:00");

export function fmtTime(t: string) {
  const [h, m] = t.split(":").map(Number);
  return `${((h + 11) % 12) + 1}:${pad(m)} ${h < 12 ? "AM" : "PM"}`;
}

export function fmtDay(s: string, today = todayStr()) {
  const n = dayDiff(today, s);
  if (n === 0) return "today";
  if (n === 1) return "tomorrow";
  if (n === -1) return "yesterday";
  const d = fromDateStr(s);
  if (n > 1 && n < 7) return d.toLocaleDateString("en-US", { weekday: "short" });
  const sameYear = d.getFullYear() === fromDateStr(today).getFullYear();
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}

export function fmtWhen(s: string, today = todayStr()) {
  const t = timePart(s);
  return fmtDay(s, today) + (t ? ` ${fmtTime(t)}` : "");
}

export const fmtShort = (s: string) =>
  fromDateStr(s).toLocaleDateString("en-US", { month: "short", day: "numeric" });

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Units after a number: 3d, 3day, 3days; 2w, 2wk, 2weeks; 1m, 1mo, 1month; 1y, 1yr, 1year. */
const UNITS: Record<string, "d" | "w" | "m" | "y"> = {
  d: "d", day: "d", days: "d", w: "w", wk: "w", wks: "w", week: "w", weeks: "w",
  m: "m", mo: "m", mos: "m", month: "m", months: "m", y: "y", yr: "y", yrs: "y", year: "y", years: "y",
};

/** Parses quick-entry date words: today, tom, fri, 3d, +1day, 2weeks, 1y, 11/13, nov13, 2026-11-13. */
export function parseDateWord(raw: string, today = todayStr()): string | null {
  const w = raw.toLowerCase();
  if (["today", "tod", "now"].includes(w)) return today;
  if (["tomorrow", "tom", "tmr", "tmrw"].includes(w)) return addDays(today, 1);
  if (w.length >= 3) {
    const wd = WEEKDAYS.findIndex(d => d.startsWith(w));
    if (wd >= 0) return addDays(today, (wd - fromDateStr(today).getDay() + 7) % 7);
  }
  let m = /^\+?(\d{1,3})([a-z]+)$/.exec(w);
  const unit = m ? UNITS[m[2]] : undefined;
  if (m && unit) {
    const n = Number(m[1]);
    if (unit === "d") return addDays(today, n);
    if (unit === "w") return addDays(today, n * 7);
    // Clamp to the month's last day: Jan 31 + 1m is Feb 28, not Mar 3 (and Feb 29 + 1y is Feb 28).
    const [y, mo, day] = parts(today);
    const target = new Date(y, mo + (unit === "y" ? 12 * n : n), 1);
    target.setDate(Math.min(day, daysInMonth(target.getFullYear(), target.getMonth())));
    return toDateStr(target);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(w)) return isDateStr(w) ? w : null;
  m = /^(\d{1,2})\/(\d{1,2})$/.exec(w) ?? null;
  let month: number | null = null, day: number | null = null;
  if (m) { month = Number(m[1]) - 1; day = Number(m[2]); }
  const mm = /^([a-z]{3})[a-z]*(\d{1,2})$/.exec(w);
  if (mm && MONTHS.includes(mm[1])) { month = MONTHS.indexOf(mm[1]); day = Number(mm[2]); }
  if (month !== null && day !== null && month >= 0 && month < 12 && day >= 1) {
    // The next time this day exists, on or after today (Feb 29 may be up to 8 years out, across a skipped
    // century leap year like 2100; Feb 30 never is).
    const year = fromDateStr(today).getFullYear();
    for (let y = year; y <= year + 8; y++) {
      if (day > daysInMonth(y, month)) continue;
      const s = toDateStr(new Date(y, month, day));
      if (s >= today) return s;
    }
  }
  return null;
}

/**
 * A date typed into a date field: anything quick entry takes, written the way people say it too ("+1 day",
 * "in 2 weeks", "Nov 13", "December 6"). Null if it isn't a date.
 */
export function parseDateText(text: string, today = todayStr()): string | null {
  const s = text.trim().toLowerCase().replace(/\s+/g, " ").replace(/^in (?=\+?\d)/, "");
  return s ? parseDateWord(s.replace(/ /g, ""), today) : null;
}
