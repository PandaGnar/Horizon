// Quick entry: "Call Dana @phone !fri ^wed * #kitchen ~weekly".
//   @tag   adds a tag (new names are created)      !date  due date
//   ^date  defer date                              *      flag
//   #name  project whose name starts with "name" (spaces ignored)
//   ~rule  repeat: ~daily ~weekly ~monthly ~yearly ~weekdays, ~3d ~2w ~6m ~1y, ~mon ~mon,thu;
//          ~+3d comes back 3 days after it's done
import type { Model } from "./model.ts";
import type { RepeatRule, RepeatUnit } from "./types.ts";
import { parseDateWord } from "./dates.ts";

export interface Entry {
  title: string;
  tagIds: string[];
  newTags: string[];
  due: string | null;
  defer: string | null;
  flagged: boolean;
  projectId: string | null;
  repeat: RepeatRule | null;
}

const squash = (s: string) => s.replace(/\s+/g, "").toLowerCase();

export function parseEntry(text: string, model: Model, today = model.today): Entry {
  const e: Entry = { title: "", tagIds: [], newTags: [], due: null, defer: null, flagged: false, projectId: null, repeat: null };
  const kept: string[] = [];
  for (const tok of text.trim().split(/\s+/).filter(Boolean)) {
    const tag = /^@(.+)$/.exec(tok);
    if (tag) {
      const t = [...model.tags.values()].find(t => t.data.name.toLowerCase() === tag[1].toLowerCase());
      if (t) { if (!e.tagIds.includes(t.id)) e.tagIds.push(t.id); }
      else if (!e.newTags.includes(tag[1])) e.newTags.push(tag[1]);
      continue;
    }
    const date = /^([!^])(.+)$/.exec(tok);
    const parsed = date && parseDateWord(date[2], today);
    if (date && parsed) {
      if (date[1] === "!") e.due = parsed; else e.defer = parsed;
      continue;
    }
    if (tok === "*") { e.flagged = true; continue; }
    const repeat = tok.startsWith("~") ? parseRepeat(tok.slice(1)) : null;
    if (repeat) { e.repeat = repeat; continue; }
    const proj = /^#(.+)$/.exec(tok);
    if (proj) {
      const q = proj[1].toLowerCase();
      const match = model.projectOrder.find(p => p.data.status === "active" && squash(p.data.name).startsWith(q))
        ?? model.projectOrder.find(p => squash(p.data.name).startsWith(q));
      if (match) { e.projectId = match.id; continue; }
    }
    kept.push(tok);
  }
  e.title = kept.join(" ");
  return e;
}

const NAMED: Record<string, RepeatUnit> = { daily: "day", weekly: "week", monthly: "month", yearly: "year" };
const LETTER: Record<string, RepeatUnit> = { d: "day", w: "week", m: "month", y: "year" };
const DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
/** "mon", "thurs", "friday" → 1, 4, 5; -1 if it isn't a day. */
const dayOf = (s: string) => s.length >= 3 ? DAY_NAMES.findIndex(d => d.startsWith(s)) : -1;

/** "weekly", "3d", "+2w" (after completion), "weekdays", "mon,thu"; null if it isn't one of those. */
export function parseRepeat(text: string): RepeatRule | null {
  const rule = (unit: RepeatUnit, every = 1, days: number[] = [], from: RepeatRule["from"] = "schedule"): RepeatRule =>
    ({ from, every, unit, days, monthBy: "date" });
  const s = text.toLowerCase();
  if (NAMED[s]) return rule(NAMED[s]);
  if (s === "weekdays") return rule("day", 1, [1, 2, 3, 4, 5]);
  const n = /^(\+)?(\d{1,3})([dwmy])$/.exec(s);
  if (n) return Number(n[2]) >= 1 ? rule(LETTER[n[3]], Number(n[2]), [], n[1] ? "completion" : "schedule") : null;
  const days = s.split(",").map(dayOf);
  return days.every(d => d >= 0) ? rule("week", 1, [...new Set(days)].sort((a, b) => a - b)) : null;
}
