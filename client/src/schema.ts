// Record data arrives from other devices and backups, possibly from older or buggy versions: missing fields,
// wrong types, impossible dates. These fill defaults and coerce types so the model can rely on the shape.
import type { Rec, RecordType, TaskData, ProjectData, FolderData, TagData, GoalData, GoalStatus, Kind, ProjectStatus, Repeat, RepeatEvent, RepeatUnit } from "./types.ts";
import { REPEAT_LOG_MAX } from "./types.ts";
// Unknown fields are kept everywhere (normalise*, backups): a newer version may have written them, and dropping them
// here would erase them on every device once this one edits or restores the record.
import { isDateStr } from "./dates.ts";

type Raw = Record<string, unknown>;

const RECORD_TYPES: RecordType[] = ["task", "project", "folder", "tag", "goal"];
const GOAL_STATUSES: GoalStatus[] = ["active", "someday", "achieved", "dropped"];
const STATUSES: ProjectStatus[] = ["active", "onhold", "done", "dropped"];

const str = (v: unknown, fallback = "") => (typeof v === "string" ? v : fallback);
const id = (v: unknown) => (typeof v === "string" && v ? v : null);
const num = (v: unknown, fallback = 0) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
// Other versions or tools may add seconds ("…T09:00:00", "…T09:00:00.250"); those are cut to the minute.
const date = (v: unknown) => {
  const s = typeof v === "string" ? v.replace(/^(.{16}):[0-5]\d(?:\.\d+)?$/, "$1") : v;
  return isDateStr(s) ? s : null;
};
// Only a claude.ai address over https: a link from another device or a backup can't run script or lead elsewhere.
const chatUrl = (v: unknown) => {
  if (typeof v !== "string") return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && u.hostname === "claude.ai" && !u.port && !u.username && !u.password ? u.href : null;
  } catch { return null; }
};
const kind = (v: unknown): Kind => (v === "sequential" ? "sequential" : "parallel");
// Any non-empty string counts as "completed"; older versions may have stored other timestamp formats.
const stamp = (v: unknown) => (typeof v === "string" && v ? v : null);

export const isRecordType = (v: unknown): v is RecordType => RECORD_TYPES.includes(v as RecordType);
export const isPlainObject = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);

export function normaliseTask(d: Raw): TaskData {
  return {
    ...d,
    title: str(d.title), note: str(d.note),
    projectId: id(d.projectId), parentId: id(d.parentId),
    order: num(d.order),
    tagIds: Array.isArray(d.tagIds) ? d.tagIds.filter((t): t is string => typeof t === "string") : [],
    defer: date(d.defer), due: date(d.due),
    flagged: d.flagged === true,
    completedAt: stamp(d.completedAt),
    kind: kind(d.kind),
    createdAt: str(d.createdAt),
    repeat: normaliseRepeat(d.repeat),
    // Only on actions that have had one; a link that isn't claude.ai's is cleared.
    ...("chatUrl" in d ? { chatUrl: chatUrl(d.chatUrl) } : {}),
  };
}

const UNITS: RepeatUnit[] = ["day", "week", "month", "year"];
const EVENT_KINDS: RepeatEvent["kind"][] = ["done", "skipped", "missed"];
const day = (v: unknown) => { const s = date(v); return s ? s.slice(0, 10) : null; };

/** A rule with a known unit and a usable interval, cleaned up; anything else means "doesn't repeat". */
export function normaliseRepeat(v: unknown): Repeat | null {
  if (!isPlainObject(v) || !UNITS.includes(v.unit as RepeatUnit)) return null;
  const every = typeof v.every === "number" && Number.isFinite(v.every) ? Math.min(999, Math.floor(v.every)) : 1;
  if (every < 1) return null;
  const from = v.from === "completion" ? "completion" : "schedule";
  const days = Array.isArray(v.days)
    ? [...new Set(v.days.filter((n): n is number => Number.isInteger(n) && n >= 0 && n <= 6))].sort((a, b) => a - b)
    : [];
  const log = (Array.isArray(v.log) ? v.log : [])
    .filter(isPlainObject)
    .map(e => ({ ...e, on: day(e.on), at: day(e.at), kind: e.kind }))
    .filter((e): e is RepeatEvent => !!e.at && EVENT_KINDS.includes(e.kind as RepeatEvent["kind"]))
    .slice(-REPEAT_LOG_MAX);
  return {
    ...v, from, every, unit: v.unit as RepeatUnit, days,
    monthBy: v.monthBy === "weekday" ? "weekday" : "date",
    anchor: from === "schedule" ? day(v.anchor) : null,
    log,
  };
}

/** `today` stands in for a missing lastReviewed, so a damaged project isn't instantly due for review. */
export function normaliseProject(d: Raw, today: string): ProjectData {
  return {
    ...d,
    name: str(d.name), note: str(d.note),
    folderId: id(d.folderId),
    order: num(d.order),
    kind: d.kind === "single" ? "single" : kind(d.kind),
    status: STATUSES.includes(d.status as ProjectStatus) ? d.status as ProjectStatus : "active",
    defer: date(d.defer), due: date(d.due),
    flagged: d.flagged === true,
    reviewEvery: num(d.reviewEvery, 7) > 0 ? num(d.reviewEvery, 7) : 7,
    lastReviewed: date(d.lastReviewed)?.slice(0, 10) ?? today,
    completedAt: stamp(d.completedAt),
    goalId: id(d.goalId),
  };
}

/** Like projects, `today` stands in for a missing lastReviewed. */
export function normaliseGoal(d: Raw, today: string): GoalData {
  return {
    ...d,
    name: str(d.name), why: str(d.why),
    parentId: id(d.parentId),
    order: num(d.order),
    status: GOAL_STATUSES.includes(d.status as GoalStatus) ? d.status as GoalStatus : "active",
    reviewEvery: num(d.reviewEvery, 30) > 0 ? num(d.reviewEvery, 30) : 30,
    lastReviewed: date(d.lastReviewed)?.slice(0, 10) ?? today,
    createdAt: str(d.createdAt),
    completedAt: stamp(d.completedAt),
  };
}

export function normaliseNamed(d: Raw): FolderData & TagData {
  return { ...d, name: str(d.name), order: num(d.order) };
}

/**
 * A copy of the record with well-formed data, or null if it can't be one (unknown type, missing id,
 * data that isn't an object).
 */
export function normaliseRecord(r: unknown, today: string): Rec | null {
  if (!isPlainObject(r) || typeof r.id !== "string" || !r.id || !isRecordType(r.type) || !isPlainObject(r.data)) return null;
  const data = r.type === "task" ? normaliseTask(r.data)
    : r.type === "project" ? normaliseProject(r.data, today)
    : r.type === "goal" ? normaliseGoal(r.data, today)
    : normaliseNamed(r.data);
  return { ...(r as unknown as Rec), data, deleted: r.deleted === true };
}

// Limits the sync server enforces on every record; a record outside them is refused, so nothing may produce one.
const ID_RULE = /^[A-Za-z0-9_-]{1,64}$/;
/** Largest JSON-encoded `data` the server stores, in UTF-8 bytes. */
export const MAX_DATA_BYTES = 1024 * 1024;
/** Deepest nesting of objects and arrays accepted in `data` (the data object itself is level 1). */
export const MAX_DEPTH = 64;

/** Ids are short and URL-safe; "inbox" names the inbox in the outline, so no record may take it. */
export const isValidId = (v: unknown): v is string => typeof v === "string" && ID_RULE.test(v) && v !== "inbox";

/** True if `v` nests objects or arrays deeper than `max` levels. Iterative, so absurd depths can't overflow the stack. */
export function tooDeep(v: unknown, max = MAX_DEPTH): boolean {
  const stack: [unknown, number][] = [[v, 1]];
  while (stack.length) {
    const [node, depth] = stack.pop()!;
    if (typeof node !== "object" || node === null) continue;
    if (depth > max) return true;
    for (const child of Object.values(node)) if (typeof child === "object" && child !== null) stack.push([child, depth + 1]);
  }
  return false;
}

/** True if `data` serialises to JSON within the server's size limit. */
export function fitsSize(data: unknown): boolean {
  let json: string | undefined;
  try { json = JSON.stringify(data); } catch { return false; }
  if (json === undefined) return false;
  // UTF-8 takes at least one byte per UTF-16 unit and at most three, so most records skip the encoding.
  if (json.length > MAX_DATA_BYTES) return false;
  return json.length * 3 <= MAX_DATA_BYTES || new TextEncoder().encode(json).length <= MAX_DATA_BYTES;
}

/** Whether the server will accept the record as it stands: valid id, a safe positive timestamp, data within limits. */
export function withinLimits(r: Pick<Rec, "id" | "updatedAt" | "data">): boolean {
  return isValidId(r.id) && Number.isSafeInteger(r.updatedAt) && r.updatedAt > 0 && !tooDeep(r.data) && fitsSize(r.data);
}

/** The length of `s` in UTF-8 bytes, without encoding it. */
export function utf8Length(s: string): number {
  let n = s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    // Two bytes below U+0800, three above; a surrogate pair's two units make four.
    if (c >= 0x80) n += c < 0x800 || (c >= 0xd800 && c <= 0xdfff) ? 1 : 2;
  }
  return n;
}
