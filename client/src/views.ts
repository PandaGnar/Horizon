// Turns the model into the rows each perspective shows.
import { localDay, taskKey, type Model, type TaskInfo } from "./model.ts";
import { datePart, addDays } from "./dates.ts";

/** Recent: available, or checked off in the last 7 days (today and the 6 before). */
export type Filter = "available" | "recent" | "remaining" | "all";

export interface TaskRow { kind: "task"; id: string; depth: number; showProject?: boolean }
export interface ProjectRow { kind: "project"; id: string }
export interface HeaderRow { kind: "header"; key: string; label: string; tone?: "od" }
export interface GoalRow { kind: "goal"; id: string }
export type Row = TaskRow | ProjectRow | GoalRow | HeaderRow;

/** `keep` holds actions completed during this visit, so they don't vanish the moment they're checked off. */
function passes(model: Model, id: string, i: TaskInfo, filter: Filter, keep: Set<string>) {
  if (filter === "all" || keep.has(id)) return true;
  if (filter === "remaining") return !i.done;
  if (filter === "recent" && i.done) {
    const at = model.tasks.get(id)?.data.completedAt;
    const day = at ? localDay(at) : null;
    return !!day && day >= addDays(model.today, -6);
  }
  return i.available;
}

/** The outline under a container ("inbox", "p:<id>"), filtered, with collapsed groups folded. */
export function outlineRows(model: Model, root: string, filter: Filter, collapsed: Set<string>, keep: Set<string>): TaskRow[] {
  // Iterative, so a very deep outline can't overflow the call stack. First list everything in outline order,
  // then (backwards) keep an action if it passes or anything under it is kept, then fold collapsed groups.
  const all: { id: string; depth: number; up: number; show: boolean }[] = [];
  const stack: { id: string; depth: number; up: number }[] = [];
  const push = (key: string, depth: number, up: number) => {
    const kids = model.children.get(key) ?? [];
    for (let n = kids.length - 1; n >= 0; n--) stack.push({ id: kids[n].id, depth, up });
  };
  push(root, 0, -1);
  while (stack.length) {
    const e = stack.pop()!;
    const i = model.info.get(e.id);
    if (!i) continue;
    all.push({ ...e, show: passes(model, e.id, i, filter, keep) });
    if (i.isGroup) push(taskKey(e.id), e.depth + 1, all.length - 1);
  }
  for (let n = all.length - 1; n >= 0; n--) if (all[n].show && all[n].up >= 0) all[all[n].up].show = true;
  const out: TaskRow[] = [];
  let foldedBelow = Infinity; // depth of a collapsed group whose descendants are hidden
  for (const e of all) {
    if (e.depth > foldedBelow) continue;
    foldedBelow = Infinity;
    if (!e.show) continue;
    out.push({ kind: "task", id: e.id, depth: e.depth });
    if (collapsed.has(e.id)) foldedBelow = e.depth;
  }
  return out;
}

/** A flat list of matching actions grouped under project headings, in outline order. */
export function groupedRows(model: Model, match: (id: string, i: TaskInfo) => boolean): Row[] {
  const hits = [...model.info.entries()].filter(([id, i]) => match(id, i)).sort((a, b) => a[1].seq - b[1].seq);
  const out: Row[] = [];
  let current: string | undefined;
  for (const [id] of hits) {
    // Keyed like Model.children, so a project whose id is "inbox" can't pass for the inbox.
    const projectId = model.tasks.get(id)!.data.projectId;
    const key = projectId ? `p:${projectId}` : "inbox";
    if (key !== current) {
      current = key;
      out.push({ kind: "header", key, label: projectId ? model.projects.get(projectId)?.data.name ?? "Project" : "Inbox" });
    }
    out.push({ kind: "task", id, depth: 0 });
  }
  return out;
}

/**
 * Flat lists show actions, not containers: a leaf (see TaskInfo.leaf), or anything in `keep`, which may be a group
 * that stopped being a leaf the moment it was checked off.
 */
const listed = (id: string, i: TaskInfo, keep: Set<string>) => i.leaf || keep.has(id);

/** Flags pass down from projects and groups, so a flagged group lists its actions. */
/** Repeating actions still to do, by project. */
export function repeatingRows(model: Model): Row[] {
  return groupedRows(model, (_, i) => !!i.repeat && !i.done);
}

export function flaggedRows(model: Model, filter: Filter, keep: Set<string>): Row[] {
  return groupedRows(model, (id, i) => i.flagged && listed(id, i, keep) && passes(model, id, i, filter, keep));
}

/**
 * Tags pass down from groups like flags do: an action has a tag if it or any group above it carries it. So a
 * tagged group lists its actions (and, once they're all done, itself), never the group with open children.
 * Returns a predicate over action ids; use it for counts so they match tagRows.
 */
export function hasTag(model: Model, tagId: string): (id: string) => boolean {
  const memo = new Map<string, boolean>();
  return (id: string) => {
    const path: string[] = [];
    let found: boolean | undefined;
    for (let t = model.tasks.get(id); t; t = model.tasks.get(t.data.parentId ?? "")) {
      found = memo.get(t.id) ?? (t.data.tagIds.includes(tagId) || undefined);
      if (found !== undefined) break;
      path.push(t.id);
    }
    for (const p of path) memo.set(p, !!found);
    return !!found;
  };
}

export function tagRows(model: Model, tagId: string, filter: Filter, keep: Set<string>): Row[] {
  const tagged = hasTag(model, tagId);
  return groupedRows(model, (id, i) => listed(id, i, keep) && tagged(id) && passes(model, id, i, filter, keep));
}

/** An action still to do, as counted everywhere: a leaf (see TaskInfo.leaf) that isn't done. */
const remains = (i: TaskInfo) => i.leaf && !i.done;

/** Actions still to do in the inbox, including ones inside inbox groups. */
export function inboxCount(model: Model): number {
  let n = 0;
  for (const [id, i] of model.info) if (remains(i) && !model.tasks.get(id)?.data.projectId) n++;
  return n;
}

/** Actions still to do that have the tag (directly or through a group above them; see hasTag). */
export function remainingWithTag(model: Model, tagId: string): number {
  const tagged = hasTag(model, tagId);
  let n = 0;
  for (const [id, i] of model.info) if (remains(i) && tagged(id)) n++;
  return n;
}

/** Forecast: one day's due and newly-available actions; "today" also lists everything overdue. */
export function forecastRows(model: Model, day: string, keep: Set<string>): Row[] {
  const live = (id: string, i: TaskInfo) => keep.has(id) || (i.leaf && !i.done);
  const sorted = (ids: [string, TaskInfo][]) => ids.sort((a, b) => a[1].seq - b[1].seq).map(([id]) => ({ kind: "task" as const, id, depth: 0, showProject: true }));
  const entries = [...model.info.entries()];
  const out: Row[] = [];
  if (day === model.today) {
    const overdue = sorted(entries.filter(([id, i]) => live(id, i) && i.effDue && datePart(i.effDue) < day));
    if (overdue.length) out.push({ kind: "header", key: "overdue", label: "Overdue", tone: "od" }, ...overdue);
  }
  const due = sorted(entries.filter(([id, i]) => live(id, i) && i.effDue && datePart(i.effDue) === day));
  if (due.length) out.push({ kind: "header", key: "due", label: "Due" }, ...due);
  const starting = sorted(entries.filter(([id, i]) => live(id, i) && i.effDefer && datePart(i.effDefer) === day && !(i.effDue && datePart(i.effDue) === day)));
  if (starting.length) out.push({ kind: "header", key: "starts", label: "Becomes available" }, ...starting);
  return out;
}

/** Due counts for the Forecast day strip: overdue, then one per day from today. */
export function forecastCounts(model: Model, days: number) {
  const counts = new Map<string, number>();
  let overdue = 0;
  for (const i of model.info.values()) {
    if (i.done || !i.leaf || !i.effDue) continue;
    const d = datePart(i.effDue);
    if (d < model.today) overdue++;
    else counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  return { overdue, days: Array.from({ length: days }, (_, n) => { const d = addDays(model.today, n); return { date: d, due: counts.get(d) ?? 0 }; }) };
}

export function reviewRows(model: Model): ProjectRow[] {
  return model.projectOrder
    .filter(p => model.projectInfo.get(p.id)?.reviewDue)
    .sort((a, b) => model.projectInfo.get(a.id)!.nextReview.localeCompare(model.projectInfo.get(b.id)!.nextReview))
    .map(p => ({ kind: "project", id: p.id }));
}

/** Goals due for review, oldest review first. */
export function goalReviewRows(model: Model): GoalRow[] {
  return [...model.goalInfo.entries()]
    .filter(([, i]) => i.reviewDue)
    .sort((a, b) => a[1].nextReview.localeCompare(b[1].nextReview))
    .map(([id]) => ({ kind: "goal", id }));
}

export function folderRows(model: Model, folderId: string): ProjectRow[] {
  return model.projectOrder.filter(p => p.data.folderId === folderId).map(p => ({ kind: "project", id: p.id }));
}

// Tree-view keyboard navigation over the rows an outline shows (see outlineRows).

/** The group a shown row sits in: the nearest row above it one level shallower. Null at the top level. */
export function parentRow(rows: readonly Row[], id: string): string | null {
  const i = rows.findIndex(r => r.kind === "task" && r.id === id);
  if (i < 0) return null;
  const depth = (rows[i] as TaskRow).depth;
  for (let n = i - 1; n >= 0; n--) {
    const r = rows[n];
    if (r.kind === "task" && r.depth < depth) return r.depth === depth - 1 ? r.id : null;
  }
  return null;
}

/** A shown group's first shown child, or null if it's collapsed, has none shown, or isn't a group. */
export function firstChildRow(rows: readonly Row[], id: string): string | null {
  const i = rows.findIndex(r => r.kind === "task" && r.id === id);
  const next = rows[i + 1];
  return i >= 0 && next?.kind === "task" && next.depth === (rows[i] as TaskRow).depth + 1 ? next.id : null;
}

/** The row that shows an action once `collapsed` is applied: the outermost collapsed group above it, or itself. */
export function shownAncestor(model: Model, id: string, collapsed: Set<string>): string {
  let out = id;
  const seen = new Set<string>([id]);
  for (let t = model.tasks.get(model.tasks.get(id)?.data.parentId ?? ""); t && !seen.has(t.id); t = model.tasks.get(t.data.parentId ?? "")) {
    seen.add(t.id);
    if (collapsed.has(t.id)) out = t.id;
  }
  return out;
}

/** Every group under a container key ("inbox", "p:<id>"), nested ones included: what collapse/expand all act on. */
export function groupsUnder(model: Model, root: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>([root]);
  const stack = [root];
  while (stack.length) {
    for (const c of model.children.get(stack.pop()!) ?? []) {
      const k = taskKey(c.id);
      if (seen.has(k)) continue;
      seen.add(k);
      if (model.info.get(c.id)?.isGroup) out.push(c.id);
      stack.push(k);
    }
  }
  return out;
}
