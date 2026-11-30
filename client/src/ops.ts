// Edits to the outline. Each takes the current model for context and writes through the store.
import type { Store } from "./store.ts";
import type { TaskData, ProjectData, FolderData, TagData, GoalData, Repeat, RepeatEvent, RepeatRule } from "./types.ts";
import { REPEAT_LOG_MAX } from "./types.ts";
import { containerOf, childrenOf, rootOf, taskKey, type Model } from "./model.ts";
import { normaliseRecord } from "./schema.ts";
import { addDays, datePart, dayDiff, todayStr } from "./dates.ts";
import { afterCompletion, catchUp, nextAfter } from "./recur.ts";

const nowIso = () => new Date().toISOString();

/**
 * Writes only the fields that differ from the stored record, and nothing at all if none do. Sync is whole-record
 * last-write-wins, so a needless write could override another device's concurrent edit to the same record.
 * Compares with the record as the model reads it (schema.ts), so a field an older version never stored counts as
 * its default rather than as changed. The one default that depends on the day (a missing lastReviewed reads as
 * today) is always written, since it isn't really stored.
 */
function write<T extends object>(store: Store, id: string, patch: Partial<T>) {
  const r = store.records.get(id);
  if (!r) return;
  const raw = r.data as Record<string, unknown>;
  const data = (normaliseRecord(r, todayStr())?.data ?? raw) as Record<string, unknown>;
  const unstored = (k: string) => (r.type === "project" || r.type === "goal") && k === "lastReviewed" && !(k in raw);
  const changed = Object.entries(patch).filter(([k, v]) => unstored(k) || !Object.is(data[k], v));
  if (changed.length) store.update<T>(id, Object.fromEntries(changed) as Partial<T>);
}

/**
 * Writes a structural change to an action along with where the outline shows it. buildModel repairs parentId and
 * projectId on its copies (a nested action takes its parent's project), so the store must get the shown values,
 * not whatever stale ones it holds.
 */
function place(store: Store, model: Model, id: string, patch: Partial<TaskData>) {
  const t = model.tasks.get(id);
  if (t) write<TaskData>(store, id, { parentId: t.data.parentId, projectId: t.data.projectId, ...patch });
}

/** The action and every group above it, as shown. */
function lineage(model: Model, id: string | null): string[] {
  const out: string[] = [];
  for (let t = model.tasks.get(id ?? ""); t; t = model.tasks.get(t.data.parentId ?? "")) out.push(t.id);
  return out;
}

/**
 * Before a structural edit that writes `ids`: store buildModel's repairs (a parent cycle, or a missing parent or
 * project) of those actions, and of every other action in a cycle with one of them, since breaking one link of a
 * cycle in the store would otherwise make the rest of it nest for real and jump in the outline. Nothing else is
 * written: a record the edit doesn't touch must not override another device's concurrent edit to it.
 */
function settle(store: Store, model: Model, ids: Iterable<string>) {
  const done = new Set<string>();
  for (const id of ids) {
    if (!model.repaired.has(id)) continue;
    for (const r of model.cycles.get(id) ?? [id]) {
      if (done.has(r)) continue;
      done.add(r);
      place(store, model, r, {});
    }
  }
}

/**
 * Every action under `key`, a container key: "inbox", "p:<projectId>", or taskKey(<action id>) (see model.ts).
 * Stops at repeats, so a bad tree can't loop.
 */
export function descendants(model: Model, key: string): string[] {
  const seen = new Set<string>([key]);
  const out: string[] = [];
  const stack = [key];
  while (stack.length) {
    for (const c of model.children.get(stack.pop()!) ?? []) {
      const k = taskKey(c.id);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(c.id);
      stack.push(k);
    }
  }
  return out;
}

/** Writes orders 1, 2, 3… to siblings, storing their repairs first (see settle). */
function renumber(store: Store, model: Model, sibs: readonly { id: string }[]) {
  settle(store, model, sibs.map(s => s.id));
  sibs.forEach((s, n) => place(store, model, s.id, { order: n + 1 }));
}

/** An order value that places a new item after `afterId` (or at the end) in container `key`. */
function orderAfter(store: Store, model: Model, key: string, afterId?: string | null): number {
  const sibs = model.children.get(key) ?? [];
  const i = afterId ? sibs.findIndex(s => s.id === afterId) : -1;
  if (i < 0) return (sibs.at(-1)?.data.order ?? 0) + 1;
  const next = sibs[i + 1];
  if (!next) return sibs[i].data.order + 1;
  if (next.data.order - sibs[i].data.order < 1e-6) {
    // Repeated inserts at one spot have used up the gap; renumber the siblings.
    renumber(store, model, sibs);
    return i + 1.5;
  }
  return (sibs[i].data.order + next.data.order) / 2;
}

/** A new action's fields; its repeat may be a bare rule, which is tied to its dates as setRepeat does. */
type NewTask = Partial<Omit<TaskData, "repeat">> & { title: string; repeat?: RepeatRule | Repeat | null };

export function addTask(store: Store, model: Model, fields: NewTask, after?: string | null): string {
  let projectId = fields.projectId ?? null;
  let parentId = fields.parentId ?? null;
  const anchor = after ? model.tasks.get(after) : undefined;
  if (anchor) { projectId = anchor.data.projectId; parentId = anchor.data.parentId; }
  const parent = parentId ? model.tasks.get(parentId) : undefined;
  if (parent) projectId = parent.data.projectId;
  settle(store, model, lineage(model, parent?.id ?? null));
  const { repeat, ...rest } = fields;
  const data: TaskData = {
    note: "", tagIds: [], defer: null, due: null, flagged: false, completedAt: null, kind: "parallel", repeat: null,
    createdAt: nowIso(), ...rest, projectId, parentId, order: 0,
  };
  if (repeat) Object.assign(data, "log" in repeat ? { repeat } : tieRepeat(repeat, [], data.defer, data.due, model.today));
  data.order = orderAfter(store, model, containerOf(data), anchor?.id);
  return store.create("task", data);
}

export function addProject(store: Store, model: Model, fields: Partial<ProjectData> & { name: string }): string {
  const folderId = fields.folderId ?? null;
  const peers = model.projectOrder.filter(p => p.data.folderId === folderId);
  const data: ProjectData = {
    note: "", folderId, order: (peers.at(-1)?.data.order ?? 0) + 1, kind: "parallel", status: "active",
    defer: null, due: null, flagged: false, reviewEvery: 7, lastReviewed: model.today, completedAt: null, goalId: null, ...fields,
  };
  return store.create("project", data);
}

export function addFolder(store: Store, model: Model, name: string): string {
  const last = Math.max(0, ...[...model.folders.values()].map(f => f.data.order));
  return store.create<FolderData>("folder", { name, order: last + 1 });
}

/** Returns the existing tag with this name (any case), or creates it. */
export function addTag(store: Store, model: Model, name: string): string {
  const existing = [...model.tags.values()].find(t => t.data.name.toLowerCase() === name.toLowerCase());
  if (existing) return existing.id;
  const last = Math.max(0, ...[...model.tags.values()].map(t => t.data.order));
  return store.create<TagData>("tag", { name, order: last + 1 });
}

export function toggleComplete(store: Store, model: Model, id: string) {
  const t = model.tasks.get(id);
  if (!t) return;
  if (model.info.get(id)?.done ?? t.data.completedAt) {
    // A dropped project's actions are all done by inheritance, and un-checking one can't undo that without
    // un-dropping the project, which is a bigger decision than a checkbox. So it does nothing, and writes nothing.
    const project = t.data.projectId ? model.projects.get(t.data.projectId) : undefined;
    if (project?.data.status === "dropped") return;
    // Done can be inherited, so reopening also reopens every completed group above it, and a done project.
    write<TaskData>(store, id, { completedAt: null });
    for (const p of lineage(model, t.data.parentId)) {
      if (model.tasks.get(p)!.data.completedAt) write<TaskData>(store, p, { completedAt: null });
    }
    if (project?.data.status === "done") write<ProjectData>(store, project.id, { status: "active", completedAt: null });
    return;
  }
  if (model.info.get(id)?.repeat) { advanceRepeat(store, model, id, "done"); return; }
  const ts = nowIso();
  write<TaskData>(store, id, { completedAt: ts });
  for (const d of descendants(model, taskKey(id))) {
    if (!model.tasks.get(d)?.data.completedAt) write<TaskData>(store, d, { completedAt: ts });
  }
}

/**
 * `shown` says which actions the screen shows (App passes the current rows). Indent and move skip siblings it hides,
 * such as completed actions under the Remaining filter, so they act on what the user sees: nesting under a hidden
 * completed action would make this one inherit "done" and vanish, and swapping with one would look like nothing.
 */
type Shown = (id: string) => boolean;
const everything: Shown = () => true;

export function indent(store: Store, model: Model, id: string, shown: Shown = everything): boolean {
  const t = model.tasks.get(id);
  if (!t) return false;
  const sibs = model.children.get(containerOf(t.data)) ?? [];
  const i = sibs.findIndex(s => s.id === id);
  if (i <= 0) return false;
  const prev = sibs.slice(0, i).findLast(s => shown(s.id));
  if (!prev) return false;
  const last = childrenOf(model, prev.id).at(-1);
  settle(store, model, [id, ...lineage(model, prev.id)]);
  place(store, model, id, { parentId: prev.id, projectId: prev.data.projectId, order: (last?.data.order ?? 0) + 1 });
  return true;
}

export function outdent(store: Store, model: Model, id: string): boolean {
  const t = model.tasks.get(id);
  const parent = t?.data.parentId ? model.tasks.get(t.data.parentId) : undefined;
  if (!t || !parent) return false;
  settle(store, model, lineage(model, id));
  const order = orderAfter(store, model, containerOf(parent.data), parent.id);
  place(store, model, id, { parentId: parent.data.parentId, projectId: parent.data.projectId, order });
  return true;
}

/** Swaps an action with the next shown sibling above or below it; hidden siblings in between stay where they are. */
export function move(store: Store, model: Model, id: string, dir: -1 | 1, shown: Shown = everything): boolean {
  const t = model.tasks.get(id);
  if (!t) return false;
  const sibs = model.children.get(containerOf(t.data)) ?? [];
  const i = sibs.findIndex(s => s.id === id);
  if (i < 0) return false;
  let j = i + dir;
  while (j >= 0 && j < sibs.length && !shown(sibs[j].id)) j += dir;
  if (j < 0 || j >= sibs.length) return false;
  let [a, b] = [sibs[i].data.order, sibs[j].data.order];
  // Swapping the two order values moves the action exactly one place only if no sibling from just before the first
  // to just after the second shares a value with its neighbour (equal orders come from two devices appending at
  // once); otherwise the id tie-break could move it further.
  const lo = Math.min(i, j), hi = Math.max(i, j);
  const span = sibs.slice(Math.max(0, lo - 1), hi + 2);
  const tied = span.some((s, n) => n > 0 && span[n - 1].data.order === s.data.order);
  settle(store, model, [...lineage(model, id), sibs[j].id]);
  if (tied) { a = i + 1; b = j + 1; renumber(store, model, sibs); }
  place(store, model, sibs[i].id, { order: b });
  place(store, model, sibs[j].id, { order: a });
  return true;
}

export function moveToProject(store: Store, model: Model, id: string, projectId: string | null) {
  const t = model.tasks.get(id);
  if (!t) return;
  const order = (rootOf(model, projectId).at(-1)?.data.order ?? 0) + 1;
  const inside = descendants(model, taskKey(id));
  settle(store, model, [...lineage(model, id), ...inside]);
  place(store, model, id, { projectId, parentId: null, order });
  for (const d of inside) place(store, model, d, { projectId });
}

export function moveProjectToFolder(store: Store, model: Model, id: string, folderId: string | null) {
  const peers = model.projectOrder.filter(p => p.data.folderId === folderId && p.id !== id);
  write<ProjectData>(store, id, { folderId, order: (peers.at(-1)?.data.order ?? 0) + 1 });
}

/**
 * Moves a project to just before `beforeId` in a folder's list (`folderId` null: the projects in no folder), or
 * (`beforeId` null) to the end of it, moving it into that folder if it's elsewhere. The list is renumbered, so equal
 * orders (two devices adding projects at once) still move. False if `beforeId` isn't in that list, or there's no
 * such folder.
 */
export function reorderProject(store: Store, model: Model, id: string, to: { folderId: string | null; beforeId: string | null }): boolean {
  const { folderId, beforeId } = to;
  if (!model.projects.has(id) || beforeId === id || (folderId !== null && !model.folders.has(folderId))) return false;
  // A project whose folder is gone shows with the loose ones.
  const folderOf = (f: string | null) => (f && model.folders.has(f) ? f : null);
  const list = model.projectOrder.filter(p => folderOf(p.data.folderId) === folderId).map(p => p.id);
  if (beforeId !== null && !list.includes(beforeId)) return false;
  const rest = list.filter(x => x !== id);
  rest.splice(beforeId === null ? rest.length : rest.indexOf(beforeId), 0, id);
  rest.forEach((x, i) => write<ProjectData>(store, x, x === id ? { folderId, order: i + 1 } : { order: i + 1 }));
  return true;
}

/** Deletes an item and everything inside it. Returns every deleted id so the delete can be undone. */
export function deleteItems(store: Store, model: Model, id: string): string[] {
  let ids: string[] = [id];
  if (model.tasks.has(id)) ids.push(...descendants(model, taskKey(id)));
  else if (model.projects.has(id)) ids.push(...descendants(model, `p:${id}`));
  // A goal takes its sub-goals with it; its projects stay, showing as having no goal (undo links them again).
  else if (model.goals.has(id)) ids.push(...(model.goalChildren.get(id) ?? []));
  else if (model.folders.has(id)) {
    for (const p of model.projectOrder.filter(p => p.data.folderId === id)) ids.push(p.id, ...descendants(model, `p:${p.id}`));
  }
  ids = [...new Set(ids)];
  store.setDeleted(ids, true);
  return ids;
}

export function restoreItems(store: Store, ids: string[]) {
  store.setDeleted(ids, false);
}

export function markReviewed(store: Store, projectId: string, today: string) {
  write<ProjectData>(store, projectId, { lastReviewed: today });
}

/**
 * Moves a repeating action on to its next date, logging this one as done or skipped (and, for a schedule that was
 * late, the dates it passed over as missed). Both dates move by the same number of days, keeping their gap and
 * times; an action with no dates gets the next date as its due date (schedule) or defer date (after completion).
 * Returns the next date, or null if the action doesn't repeat.
 */
export function advanceRepeat(store: Store, model: Model, id: string, kind: "done" | "skipped", today = model.today): string | null {
  const t = model.tasks.get(id);
  const stored = model.info.get(id)?.repeat;
  if (!t || !stored) return null;
  const rule = onItsDate(stored);
  const { defer, due } = t.data;
  const current = due ?? defer;
  const cur = current ? datePart(current) : null;
  let next: string, missed: string[] = [];
  let anchor: string | null = null;
  if (rule.from === "schedule") {
    anchor = rule.anchor ?? cur ?? today;
    const r = { ...rule, anchor };
    if (cur) ({ next, missed } = catchUp(r, cur, today));
    else next = nextAfter(r, today);
  } else next = afterCompletion(rule, today);
  const shift = (s: string | null) => s && cur ? addDays(datePart(s), dayDiff(cur, next)) + s.slice(10) : s;
  const dates = cur ? { defer: shift(defer), due: shift(due) }
    : rule.from === "schedule" ? { due: next } : { defer: next };
  const log: RepeatEvent[] = [
    ...rule.log,
    { on: cur, at: today, kind },
    ...missed.map(on => ({ on, at: today, kind: "missed" as const })),
  ].slice(-REPEAT_LOG_MAX);
  write<TaskData>(store, id, { ...dates, repeat: { ...rule, anchor, log } });
  return next;
}

/**
 * Sets how an action repeats (null stops it), keeping its history. A schedule counts from the action's due date
 * (or defer date); one with neither gets its first date from today on as its due date.
 */
export function setRepeat(store: Store, model: Model, id: string, rule: RepeatRule | null, today = model.today) {
  const t = model.tasks.get(id);
  if (!t) return;
  write<TaskData>(store, id, rule ? tieRepeat(rule, t.data.repeat?.log ?? [], t.data.defer, t.data.due, today) : { repeat: null });
}

/**
 * Yearly actions (birthdays, renewals) always fall on their date, so a yearly rule is a schedule even when it was set
 * (or stored, by an older version or an import) to come back after it's done.
 */
function onItsDate<R extends RepeatRule>(rule: R): R {
  return rule.unit === "year" && rule.from === "completion" ? { ...rule, from: "schedule" } : rule;
}

function tieRepeat(picked: RepeatRule, log: RepeatEvent[], defer: string | null, due: string | null, today: string): { repeat: Repeat; due?: string } {
  const rule = onItsDate(picked);
  const current = due ?? defer;
  if (rule.from === "completion") return { repeat: { ...rule, anchor: null, log } };
  if (current) return { repeat: { ...rule, anchor: datePart(current), log } };
  const first = nextAfter({ ...rule, anchor: today, log }, addDays(today, -1));
  return { due: first, repeat: { ...rule, anchor: first, log } };
}

/** Changes an action's dates by hand. A schedule's dates follow its due date (or defer date), so moving that moves the series. */
export function setTaskDates(store: Store, model: Model, id: string, patch: { defer?: string | null; due?: string | null }) {
  const t = model.tasks.get(id);
  if (!t) return;
  const rule = t.data.repeat;
  const next = { defer: t.data.defer, due: t.data.due, ...patch };
  const was = t.data.due ?? t.data.defer, now = next.due ?? next.defer;
  const moved = rule?.from === "schedule" && now && datePart(now) !== (was && datePart(was));
  write<TaskData>(store, id, moved ? { ...patch, repeat: { ...rule, anchor: datePart(now) } } : patch);
}

const lastOrder = (model: Model, siblings: string[]) => Math.max(0, ...siblings.map(id => model.goals.get(id)!.data.order));

/** A new goal, last among its siblings. A parent must be a top-level goal: goals go two levels deep at most. */
export function addGoal(store: Store, model: Model, fields: Partial<GoalData> & { name: string }): string {
  const parentId = fields.parentId ?? null;
  if (parentId && model.goalInfo.get(parentId)?.depth !== 0) throw new Error("A sub-goal can only go under a top-level goal.");
  if (parentId) settleGoals(store, model, [parentId]);
  const siblings = parentId ? model.goalChildren.get(parentId)! : model.goalOrder;
  const data: GoalData = {
    why: "", status: "active", reviewEvery: 30, lastReviewed: model.today, createdAt: nowIso(), completedAt: null,
    ...fields, parentId, order: lastOrder(model, siblings) + 1,
  };
  return store.create("goal", data);
}

/**
 * Stores the goal tree as buildModel shows it, for the goals an edit involves (`ids`): any of them, or any goal whose
 * stored parents lead to one of them, that's shown at the top although its stored parent says otherwise (a third
 * level, a cycle from concurrent edits) gets parentId null. The edit then starts from what the user sees, so it
 * neither does nothing nor makes an untouched goal jump. Like settle() for actions, it leaves other goals alone: a
 * goal the edit doesn't involve must not override another device's concurrent edit to it.
 */
function settleGoals(store: Store, model: Model, ids: (string | null)[]) {
  const involved = new Set(ids.filter((x): x is string => !!x));
  const storedParent = (id: string) => (store.records.get(id)?.data as GoalData | undefined)?.parentId ?? null;
  const leadsToInvolved = (id: string) => {
    const seen = new Set<string>();
    for (let at: string | null = id; at && !seen.has(at); at = storedParent(at)) {
      if (involved.has(at)) return true;
      seen.add(at);
    }
    return false;
  };
  for (const g of model.goals.values()) {
    if (storedParent(g.id) !== g.data.parentId && leadsToInvolved(g.id)) write<GoalData>(store, g.id, { parentId: g.data.parentId });
  }
}

/** Moves a goal under a top-level goal, or (null) to the top. False, and nothing written, if that would nest too deep. */
export function setGoalParent(store: Store, model: Model, id: string, parentId: string | null): boolean {
  const g = model.goals.get(id);
  if (!g || parentId === id) return false;
  if (parentId && (model.goalInfo.get(parentId)?.depth !== 0 || (model.goalChildren.get(id)?.length ?? 0) > 0)) return false;
  settleGoals(store, model, [id, parentId]);
  if (g.data.parentId === parentId) return true;
  const siblings = parentId ? model.goalChildren.get(parentId)! : model.goalOrder;
  write<GoalData>(store, id, { parentId, order: lastOrder(model, siblings) + 1 });
  return true;
}

/** Sets the goal a project serves (null: none). */
export function linkProject(store: Store, model: Model, projectId: string, goalId: string | null) {
  if (model.projects.has(projectId) && (goalId === null || model.goals.has(goalId))) write<ProjectData>(store, projectId, { goalId });
}

export function markGoalReviewed(store: Store, goalId: string, today: string) {
  write<GoalData>(store, goalId, { lastReviewed: today });
}

/**
 * Moves a goal to just before `beforeId` among its siblings, or (null) to the end. The siblings are renumbered, so
 * equal orders (two devices adding goals at once) still move. False if `beforeId` isn't a sibling.
 */
export function reorderGoal(store: Store, model: Model, id: string, beforeId: string | null): boolean {
  const g = model.goals.get(id);
  if (!g || beforeId === id) return false;
  const siblings = g.data.parentId ? model.goalChildren.get(g.data.parentId)! : model.goalOrder;
  if (beforeId !== null && !siblings.includes(beforeId)) return false;
  const rest = siblings.filter(x => x !== id);
  const at = beforeId === null ? rest.length : rest.indexOf(beforeId);
  rest.splice(at, 0, id);
  rest.forEach((x, i) => write<GoalData>(store, x, { order: i + 1 }));
  return true;
}
