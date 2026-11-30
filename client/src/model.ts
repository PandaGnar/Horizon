// Derived view of the records: the outline tree, and what's available, blocked, deferred, or due.
import type { Rec, TaskData, ProjectData, FolderData, TagData, GoalData, GoalStatus, Kind, Repeat } from "./types.ts";
import { toDateStr, addDays, dayDiff, datePart, dueMoment, deferMoment } from "./dates.ts";
import { normaliseRecord } from "./schema.ts";

/** "od" = overdue (a past day, or a time today that has passed), "today" = due later today, "soon" = within 3 days,
 *  "later" = further out. */
export type DueState = "od" | "today" | "soon" | "later" | null;

export interface TaskInfo {
  done: boolean;
  blocked: boolean;   // on-hold project, or waiting on an earlier action in a sequential list
  deferred: boolean;  // defer date (own or inherited) still in the future
  available: boolean;
  isGroup: boolean;
  leaf: boolean;      // counts as one action: no children, or an open group whose children are all done
  repeat: Repeat | null; // the action's repeat rule; null for groups, which don't repeat
  flagged: boolean;   // own flag, or inherited from a flagged group or project
  effDefer: string | null;
  effDue: string | null;
  dueState: DueState;
  seq: number;        // position in the full outline, for stable ordering in flat lists
  depth: number;
}

export interface ProjectInfo { remaining: number; available: number; nextReview: string; reviewDue: boolean }

/** Where an active goal stands. Someday, achieved and dropped goals just have their status. */
export type GoalState = "moving" | "stalled" | Exclude<GoalStatus, "active">;
export type StallReason = "no active project" | "nothing to do next" | "nothing done in 30 days";
export interface GoalInfo {
  depth: 0 | 1;
  state: GoalState;
  reason: StallReason | null;  // why it's stalled
  /** Counts and dates include the goal's active sub-goals. */
  activeProjects: number;
  available: number;           // actions that can be done now, in its active projects
  lastProgress: string | null; // the latest day an action under it was completed (repeats included)
  nextReview: string;
  reviewDue: boolean;
}
/** How long a goal can go without anything done for it before it counts as stalled. */
export const STALL_DAYS = 30;

export interface Model {
  now: Date;
  today: string;
  /** Normalised copies; parentId/projectId are repaired to what the outline actually shows (see buildModel). */
  tasks: Map<string, Rec<TaskData>>;
  projects: Map<string, Rec<ProjectData>>;
  folders: Map<string, Rec<FolderData>>;
  tags: Map<string, Rec<TagData>>;
  goals: Map<string, Rec<GoalData>>;
  /** Top-level goals in order; their sub-goals are in goalChildren. parentIds are repaired as for actions. */
  goalOrder: string[];
  goalChildren: Map<string, string[]>;
  goalInfo: Map<string, GoalInfo>;
  /** Goal id → its projects in sidebar order; null → projects with no goal. Every key present for every goal. */
  projectsByGoal: Map<string | null, string[]>;
  /**
   * Container key → children in order. Keys: "inbox", "p:<projectId>", or taskKey(<parent action id>), which is the
   * id itself unless the id looks like a container key. Use childrenOf() for an action's children.
   */
  children: Map<string, Rec<TaskData>[]>;
  info: Map<string, TaskInfo>;
  projectInfo: Map<string, ProjectInfo>;
  /** Projects in sidebar order. */
  projectOrder: Rec<ProjectData>[];
  /** Actions whose stored parentId or projectId was replaced (parent cycle, missing parent or project). */
  repaired: Set<string>;
  /** Each action in a stored parent cycle → every action in that cycle (itself included). */
  cycles: Map<string, string[]>;
}

/**
 * The key under which an action's children are listed in Model.children. Record ids come from other devices and
 * backups, so an action may be called "inbox" or "p:<projectId>"; those (and anything starting "t:", to keep the
 * mapping one-to-one) get a "t:" prefix, so an action can never stand for a container, or contain itself.
 */
export const taskKey = (id: string) => (id === "inbox" || id.startsWith("p:") || id.startsWith("t:") ? `t:${id}` : id);

export const containerOf = (t: Pick<TaskData, "parentId" | "projectId">) =>
  t.parentId != null ? taskKey(t.parentId) : t.projectId ? `p:${t.projectId}` : "inbox";

const none: readonly Rec<TaskData>[] = [];
/** An action's children, in order. */
export const childrenOf = (model: Pick<Model, "children">, taskId: string): readonly Rec<TaskData>[] =>
  model.children.get(taskKey(taskId)) ?? none;
/** The top-level actions of the inbox (projectId null) or a project. */
export const rootOf = (model: Pick<Model, "children">, projectId: string | null): readonly Rec<TaskData>[] =>
  model.children.get(projectId ? `p:${projectId}` : "inbox") ?? none;

export const byOrder = <T extends { order: number }>(a: Rec<T>, b: Rec<T>) =>
  a.data.order - b.data.order || (a.id < b.id ? -1 : 1);

const laterDefer = (a: string | null, b: string | null) => (!a ? b : !b ? a : deferMoment(a) >= deferMoment(b) ? a : b);
const earlierDue = (a: string | null, b: string | null) => (!a ? b : !b ? a : dueMoment(a) <= dueMoment(b) ? a : b);

export function dueStateOf(due: string | null, now: Date, today = toDateStr(now)): DueState {
  if (!due) return null;
  if (dueMoment(due) < now || datePart(due) < today) return "od";
  if (datePart(due) === today) return "today";
  return dayDiff(today, datePart(due)) <= 3 ? "soon" : "later";
}

export function buildModel(records: Iterable<Rec>, now = new Date()): Model {
  const today = toDateStr(now);
  const tasks = new Map<string, Rec<TaskData>>();
  const projects = new Map<string, Rec<ProjectData>>();
  const folders = new Map<string, Rec<FolderData>>();
  const tags = new Map<string, Rec<TagData>>();
  const goals = new Map<string, Rec<GoalData>>();
  for (const raw of records) {
    const r = normaliseRecord(raw, today);
    if (!r || r.deleted) continue;
    if (r.type === "task") tasks.set(r.id, r as Rec<TaskData>);
    else if (r.type === "project") projects.set(r.id, r as Rec<ProjectData>);
    else if (r.type === "folder") folders.set(r.id, r as Rec<FolderData>);
    else if (r.type === "tag") tags.set(r.id, r as Rec<TagData>);
    else if (r.type === "goal") goals.set(r.id, r as Rec<GoalData>);
  }

  // Synced edits can leave an action under a deleted parent or project, or (concurrent indents) make parents
  // form a cycle. Those actions are shown at the top of their project, or the inbox; the store is untouched
  // until a structural edit touches them (see ops.ts).
  const cycles = new Map<string, string[]>();
  const repaired = new Set<string>();
  const state = new Map<string, "path" | "done">();
  for (const start of tasks.keys()) {
    const path: string[] = [];
    let id: string | null = start;
    while (id && !state.has(id)) {
      state.set(id, "path");
      path.push(id);
      const p: string | null = tasks.get(id)!.data.parentId;
      id = p && tasks.has(p) ? p : null;
    }
    if (id && state.get(id) === "path") {
      const cycle = path.slice(path.indexOf(id));
      for (const c of cycle) cycles.set(c, cycle);
    }
    for (const c of path) state.set(c, "done");
  }
  for (const t of tasks.values()) {
    const d = t.data;
    if (d.parentId && (!tasks.has(d.parentId) || cycles.has(t.id))) { d.parentId = null; repaired.add(t.id); }
    if (d.projectId && !projects.has(d.projectId)) { d.projectId = null; repaired.add(t.id); }
  }
  for (const p of projects.values()) if (p.data.goalId && !goals.has(p.data.goalId)) p.data.goalId = null;

  const children = new Map<string, Rec<TaskData>[]>();
  for (const t of tasks.values()) {
    const key = containerOf(t.data);
    const list = children.get(key);
    if (list) list.push(t); else children.set(key, [t]);
  }
  for (const list of children.values()) list.sort(byOrder);

  const folderRank = (id: string | null) => (id && folders.has(id) ? folders.get(id)!.data.order : -Infinity);
  const projectOrder = [...projects.values()].sort((a, b) =>
    folderRank(a.data.folderId) - folderRank(b.data.folderId) || byOrder(a, b));

  const info = new Map<string, TaskInfo>();
  const projectInfo = new Map<string, ProjectInfo>();
  let seq = 0;

  interface Ctx {
    blocked: boolean; defer: string | null; due: string | null; done: boolean; flagged: boolean;
    projectId: string | null; depth: number;
  }
  /** One container being walked. `group` is the info of the action that owns it (absent for the root). */
  interface Frame {
    list: Rec<TaskData>[]; next: number; kind: Kind; ctx: Ctx; group?: TaskInfo;
    remaining: number; available: number; anyAvailable: boolean; seenOpen: boolean;
  }
  const frame = (key: string, kind: Kind, ctx: Ctx, group?: TaskInfo): Frame =>
    ({ list: children.get(key) ?? [], next: 0, kind, ctx, group, remaining: 0, available: 0, anyAvailable: false, seenOpen: false });
  /** Adds a finished action (or group) to its container's counts. */
  const tally = (f: Frame, i: TaskInfo) => {
    if (i.leaf) {
      i.available = !i.done && !i.blocked && !i.deferred;
      if (!i.done) f.remaining++;
      if (i.available) f.available++;
    }
    if (i.available) f.anyAvailable = true;
  };
  // Depth-first with an explicit stack, so a very deep chain of nested actions can't overflow the call stack.
  const walk = (key: string, kind: Kind, ctx: Ctx) => {
    const stack = [frame(key, kind, ctx)];
    for (;;) {
      const f = stack.at(-1)!;
      if (f.next < f.list.length) {
        const t = f.list[f.next++];
        const d = t.data;
        const c = f.ctx;
        d.projectId = c.projectId; // a nested action lives in its parent's project
        const done = c.done || !!d.completedAt;
        const blocked = c.blocked || (f.kind === "sequential" && f.seenOpen);
        if (!done) f.seenOpen = true;
        const effDefer = laterDefer(c.defer, d.defer);
        const effDue = earlierDue(c.due, d.due);
        const i: TaskInfo = {
          done, blocked,
          deferred: !!effDefer && deferMoment(effDefer) > now,
          available: false,
          isGroup: (children.get(taskKey(t.id))?.length ?? 0) > 0,
          leaf: true,
          repeat: null,
          flagged: c.flagged || d.flagged,
          effDefer, effDue,
          dueState: done ? null : dueStateOf(effDue, now, today),
          seq: seq++,
          depth: c.depth,
        };
        if (!i.isGroup) i.repeat = d.repeat;
        info.set(t.id, i);
        if (i.isGroup) {
          stack.push(frame(taskKey(t.id), d.kind, {
            blocked, defer: effDefer, due: effDue, done, flagged: i.flagged, projectId: c.projectId, depth: c.depth + 1,
          }, i));
        } else tally(f, i);
        continue;
      }
      stack.pop();
      const parent = stack.at(-1);
      const i = f.group;
      if (!parent || !i) return f;
      // An open group whose children are all done is what's left to do (check it off), so it acts as an
      // action: available, counted, and next in a sequential list instead of stalling it.
      i.leaf = !i.done && f.remaining === 0;
      if (!i.leaf) {
        i.available = !i.done && f.anyAvailable;
        parent.remaining += f.remaining;
        parent.available += f.available;
      }
      tally(parent, i);
    }
  };

  walk("inbox", "parallel", { blocked: false, defer: null, due: null, done: false, flagged: false, projectId: null, depth: 0 });
  for (const p of projectOrder) {
    const d = p.data;
    const r = walk(`p:${p.id}`, d.kind === "sequential" ? "sequential" : "parallel", {
      blocked: d.status !== "active", defer: d.defer, due: d.due, done: d.status === "done" || d.status === "dropped",
      flagged: d.flagged, projectId: p.id, depth: 0,
    });
    const nextReview = addDays(d.lastReviewed, d.reviewEvery);
    projectInfo.set(p.id, {
      remaining: r.remaining,
      available: r.available,
      nextReview,
      reviewDue: (d.status === "active" || d.status === "onhold") && nextReview <= today,
    });
  }

  const g = goalModel(goals, projects, projectOrder, projectInfo, tasks, today);
  return { now, today, tasks, projects, folders, tags, goals, ...g, children, info, projectInfo, projectOrder, repaired, cycles };
}

/** The day an ISO timestamp falls on, locally; null if it isn't one. */
export function localDay(iso: string): string | null {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : toDateStr(new Date(t));
}
const later = (a: string | null, b: string | null) => (a && b ? (a > b ? a : b) : a ?? b);

/**
 * The goal tree and where each goal stands. A goal is a sub-goal only if its parent exists and is itself top-level;
 * anything else (a missing parent, itself, a third level, a cycle from concurrent edits) shows at the top, without
 * touching the store, like an action's repaired parent.
 */
function goalModel(goals: Map<string, Rec<GoalData>>, projects: Map<string, Rec<ProjectData>>, projectOrder: Rec<ProjectData>[],
  projectInfo: Map<string, ProjectInfo>, tasks: Map<string, Rec<TaskData>>, today: string) {
  // Decided from the stored parents, then applied, so the result doesn't depend on the order goals are read in.
  const topLevel = (g: Rec<GoalData>) => { const p = g.data.parentId; return !p || p === g.id || !goals.has(p); };
  const promote = [...goals.values()].filter(g => topLevel(g) || !topLevel(goals.get(g.data.parentId!)!));
  for (const g of promote) g.data.parentId = null;
  const sorted = [...goals.values()].sort(byOrder);
  const goalOrder = sorted.filter(g => !g.data.parentId).map(g => g.id);
  const goalChildren = new Map<string, string[]>(goalOrder.map(id => [id, []]));
  for (const g of sorted) if (g.data.parentId) goalChildren.get(g.data.parentId)!.push(g.id);

  const projectsByGoal = new Map<string | null, string[]>([[null, []], ...[...goals.keys()].map(id => [id, []] as [string, string[]])]);
  for (const p of projectOrder) projectsByGoal.get(p.data.goalId)!.push(p.id);

  // The latest day anything in each project was done.
  const progress = new Map<string, string | null>();
  for (const t of tasks.values()) {
    const pid = t.data.projectId;
    if (!pid) continue;
    let day = t.data.completedAt ? localDay(t.data.completedAt) : null;
    for (const e of t.data.repeat?.log ?? []) if (e.kind === "done") day = later(day, e.at);
    if (day) progress.set(pid, later(progress.get(pid) ?? null, day));
  }

  type Stats = { activeProjects: number; available: number; lastProgress: string | null };
  const own = (id: string): Stats => {
    const s: Stats = { activeProjects: 0, available: 0, lastProgress: null };
    for (const pid of projectsByGoal.get(id)!) {
      const p = projects.get(pid)!;
      s.lastProgress = later(s.lastProgress, progress.get(pid) ?? null);
      if (p.data.status !== "active") continue;
      s.activeProjects++;
      s.available += projectInfo.get(pid)?.available ?? 0;
    }
    return s;
  };
  const recent = (day: string | null) => !!day && dayDiff(day, today) <= STALL_DAYS;
  const judge = (g: Rec<GoalData>, s: Stats): Pick<GoalInfo, "state" | "reason"> => {
    if (g.data.status !== "active") return { state: g.data.status, reason: null };
    if (!s.activeProjects) return { state: "stalled", reason: "no active project" };
    if (!s.available) return { state: "stalled", reason: "nothing to do next" };
    const created = g.data.createdAt ? localDay(g.data.createdAt) : null;
    if (!recent(s.lastProgress) && !recent(created)) return { state: "stalled", reason: "nothing done in 30 days" };
    return { state: "moving", reason: null };
  };

  const goalInfo = new Map<string, GoalInfo>();
  const review = (g: Rec<GoalData>) => {
    const nextReview = addDays(g.data.lastReviewed, g.data.reviewEvery);
    return { nextReview, reviewDue: (g.data.status === "active" || g.data.status === "someday") && nextReview <= today };
  };
  for (const id of goalOrder) {
    const g = goals.get(id)!;
    const total = own(id);
    let childMoving = false;
    for (const cid of goalChildren.get(id)!) {
      const c = goals.get(cid)!;
      const cs = own(cid);
      // Under a someday, achieved or dropped goal, a sub-goal is set aside with it: shown with its parent's status,
      // never stalled, and not up for review.
      const asleep = g.data.status !== "active";
      const cj: Pick<GoalInfo, "state" | "reason"> = asleep
        ? { state: (c.data.status === "active" ? g.data.status : c.data.status) as GoalState, reason: null }
        : judge(c, cs);
      const cr = review(c);
      goalInfo.set(cid, { depth: 1, ...cj, ...cs, nextReview: cr.nextReview, reviewDue: !asleep && cr.reviewDue });
      if (c.data.status !== "active") continue;
      childMoving ||= cj.state === "moving";
      total.activeProjects += cs.activeProjects;
      total.available += cs.available;
      total.lastProgress = later(total.lastProgress, cs.lastProgress);
    }
    // It moves if it or any active sub-goal moves; otherwise the reason comes from everything under it.
    let j = judge(g, total);
    if (g.data.status === "active" && childMoving) j = { state: "moving", reason: null };
    goalInfo.set(id, { depth: 0, ...j, ...total, ...review(g) });
  }
  return { goalOrder, goalChildren, goalInfo, projectsByGoal };
}
