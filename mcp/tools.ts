// Horizon's MCP tools. They work like another device: a Store syncs with the server before every call and after
// every change, and edits go through the same operations the app uses, so they mean exactly what the app shows.
import { Store, memoryPersistence } from "../client/src/store.ts";
import { buildModel, taskKey, type Model } from "../client/src/model.ts";
import {
  addGoal, addProject, addTag, addTask, advanceRepeat, deleteItems, linkProject, markGoalReviewed, markReviewed, moveProjectToFolder, moveToProject,
  reorderGoal, setGoalParent,
  setRepeat, setTaskDates, toggleComplete,
} from "../client/src/ops.ts";
import { flaggedRows, forecastRows, groupedRows, hasTag, outlineRows, repeatingRows, tagRows, type Filter, type Row } from "../client/src/views.ts";
import { parseEntry, parseRepeat } from "../client/src/entry.ts";
import { describeRepeat } from "../client/src/recur.ts";
import { datePart, fmtWhen, isDateStr, parseDateWord } from "../client/src/dates.ts";
import type { GoalData, GoalStatus, ProjectData, ProjectStatus, Rec, TaskData } from "../client/src/types.ts";

export interface ToolResult { content: { type: "text"; text: string }[]; isError?: boolean }
export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
}
type Args = Record<string, unknown>;

/** A mistake in the arguments or the data: reported to the model as a tool error it can act on. */
class Refused extends Error {}

const REF_LEN = 8;
const ref = (id: string) => id.slice(0, REF_LEN);
const DATE_HELP = 'a date as YYYY-MM-DD (optionally THH:mm), or a word like "today", "tomorrow", "fri", "3d", "12/24"';
const RECONNECT = "Horizon refused this app's token: it was revoked, expired, or the password changed. Create a new one in Horizon (account menu → Connected apps) and update HORIZON_TOKEN.";

const str = { type: "string" };
const ID = { type: "string", description: "The action's ref (the 8 characters in brackets in listings) or full id." };
const DATE = { type: ["string", "null"], description: `${DATE_HELP}; null clears it.` };

const TOOLS: ToolDef[] = [
  {
    name: "list_actions", title: "List actions",
    description: "Lists actions in one view, as an indented outline for the inbox and projects. Each line starts with the action's [ref]. " +
      "Views: inbox; project (needs `project`); available (everything that can be done now, by project); forecast (overdue, due and starting on `day`, default today); " +
      "flagged; tag (needs `tag`); repeating. Completed actions are left out unless include_completed is true.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["view"],
      properties: {
        view: { type: "string", enum: ["inbox", "project", "available", "forecast", "flagged", "tag", "repeating"] },
        project: { type: "string", description: "Project name (or the start of it) or ref, for view=project." },
        tag: { type: "string", description: "Tag name, for view=tag." },
        day: { type: "string", description: "YYYY-MM-DD, for view=forecast." },
        include_completed: { type: "boolean" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "search_actions", title: "Search actions",
    description: "Finds actions whose title or note contains the text (any case), completed ones included and marked.",
    inputSchema: { type: "object", additionalProperties: false, required: ["query"], properties: { query: str } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_action", title: "Get an action",
    description: "Everything about one action: where it is, dates, tags, flag, status, note, what's inside it, and how it repeats (with recent history).",
    inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: ID } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "add_action", title: "Add an action",
    description: "Adds an action. `text` uses Horizon's quick-entry syntax: @tag (new tags are created), !date due, ^date defer, * flag, " +
      "#project (start of its name), ~rule repeat (~daily ~weekly ~monthly ~weekdays ~mon,thu ~2w; ~+3d means 3 days after it's done). " +
      "Example: \"Call Dana about the quote @phone !fri #kitchen\". Without a project it goes to the inbox.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["text"],
      properties: {
        text: str,
        project: { type: "string", description: "Project name or ref; overrides #project in the text." },
        parent: { type: "string", description: "Ref of an action to nest this one under." },
        note: str,
      },
    },
  },
  {
    name: "update_action", title: "Change an action",
    description: "Changes an action's fields; only the ones given change. Moving the due date of a scheduled repeat moves the series.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: {
        id: ID, title: str, note: str, due: DATE, defer: DATE, flagged: { type: "boolean" },
        add_tags: { type: "array", items: str, description: "Tag names; missing ones are created." },
        remove_tags: { type: "array", items: str },
        project: { type: "string", description: 'Project name or ref, or "inbox".' },
        repeat: { type: "string", description: 'A quick-entry repeat like "~weekly", "~mon,thu", "~+3d", or "none" to stop repeating.' },
      },
    },
  },
  {
    name: "complete_action", title: "Complete an action",
    description: "Checks an action off. A repeating action moves on to its next date instead (and says when). Completing a group completes what's inside it.",
    inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: ID } },
  },
  {
    name: "reopen_action", title: "Reopen an action",
    description: "Un-checks a completed action (and reopens the groups and project above it).",
    inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: ID } },
  },
  {
    name: "skip_repeat", title: "Skip a repeat",
    description: "Moves a repeating action on to its next date without counting this one as done.",
    inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: ID } },
  },
  {
    name: "delete_action", title: "Delete an action",
    description: "Deletes an action and everything inside it, on every device.",
    inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: ID } },
    annotations: { destructiveHint: true },
  },
  {
    name: "list_projects", title: "List projects",
    description: "Projects with their [ref], status, type, folder, counts, due date and review state. Completed and dropped ones only with include_inactive.",
    inputSchema: { type: "object", additionalProperties: false, properties: { include_inactive: { type: "boolean" } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "add_project", title: "Add a project",
    description: "Adds a project. kind: parallel (all actions available at once, the default), sequential (one at a time), or single (a list of unrelated actions).",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["name"],
      properties: { name: str, kind: { type: "string", enum: ["parallel", "sequential", "single"] }, folder: { type: "string", description: "Folder name." }, note: str },
    },
  },
  {
    name: "update_project", title: "Change a project",
    description: "Changes a project's fields; only the ones given change. status: active, onhold, done (completed), dropped.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: {
        id: { type: "string", description: "Project name (or the start of it) or ref." },
        name: str, note: str, due: DATE, defer: DATE, flagged: { type: "boolean" },
        status: { type: "string", enum: ["active", "onhold", "done", "dropped"] },
        kind: { type: "string", enum: ["parallel", "sequential", "single"] },
        folder: { type: ["string", "null"], description: "Folder name, or null for none." },
      },
    },
  },
  {
    name: "mark_reviewed", title: "Mark a project reviewed",
    description: "Records that a project was reviewed today, which sets when it's next due for review.",
    inputSchema: { type: "object", additionalProperties: false, required: ["project"], properties: { project: { type: "string", description: "Project name or ref." } } },
  },
  {
    name: "list_goals", title: "List goals",
    description: "The user's goals, with sub-goals indented under their goal, each with its [ref], whether it's moving or stalled (and why), " +
      "its active projects and last progress; then how many active projects serve no goal. A goal is moving when it has something to do next " +
      "and something done in the last 30 days.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_goal", title: "Get a goal",
    description: "One goal: why it matters, where it stands, its sub-goals, and its projects with each one's next action.",
    inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", description: "Goal name (or the start of it) or ref." } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "add_goal", title: "Add a goal",
    description: "Adds a goal. Goals nest two levels at most: `parent` must be a top-level goal. Ask the user for the why rather than inventing it.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["name"],
      properties: { name: str, why: str, parent: { type: "string", description: "Name or ref of a top-level goal, to make this a sub-goal." } },
    },
  },
  {
    name: "set_project_goal", title: "Link a project to a goal",
    description: "Sets the goal a project serves (a project serves at most one), or null to unlink it.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["project", "goal"],
      properties: { project: { type: "string", description: "Project name or ref." }, goal: { type: ["string", "null"], description: "Goal name or ref, or null." } },
    },
  },
  {
    name: "update_goal", title: "Change a goal",
    description: "Changes a goal; only the fields given change. status: active, someday, achieved, dropped (sub-goals of a goal that " +
      "isn't active are set aside with it). parent: a top-level goal's name or ref to make this a sub-goal, or null for top level (a goal " +
      "with sub-goals stays top level). before: a sibling goal to move this one in front of, or \"end\".",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: {
        id: { type: "string", description: "Goal name (or the start of it) or ref." },
        name: str, why: str,
        status: { type: "string", enum: ["active", "someday", "achieved", "dropped"] },
        parent: { type: ["string", "null"] },
        before: { type: "string", description: 'A sibling goal\'s name or ref, or "end".' },
      },
    },
  },
  {
    name: "mark_goal_reviewed", title: "Mark a goal reviewed",
    description: "Records that a goal was reviewed today, which sets when it's next due for review (30 days by default).",
    inputSchema: { type: "object", additionalProperties: false, required: ["goal"], properties: { goal: { type: "string", description: "Goal name or ref." } } },
  },
  {
    name: "delete_goal", title: "Delete a goal",
    description: "Deletes a goal and its sub-goals, on every device. Their projects stay, with no goal.",
    inputSchema: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", description: "Goal name or ref." } } },
    annotations: { destructiveHint: true },
  },
  {
    name: "list_tags", title: "List tags",
    description: "Tags with how many open actions each has.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true },
  },
];

// ---------- argument checks ----------

function need<T>(v: T | undefined, what: string): T {
  if (v === undefined || v === null || v === "") throw new Refused(`Give ${what}.`);
  return v;
}
function text(a: Args, key: string, required = false): string | undefined {
  const v = a[key];
  if (v === undefined) { if (required) throw new Refused(`Give ${key}.`); return undefined; }
  if (typeof v !== "string") throw new Refused(`${key} must be text.`);
  return v;
}
function bool(a: Args, key: string): boolean | undefined {
  const v = a[key];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw new Refused(`${key} must be true or false.`);
  return v;
}
/** undefined = not given; null = clear. */
function dateArg(a: Args, key: string, today: string): string | null | undefined {
  if (!(key in a)) return undefined;
  const v = a[key];
  if (v === null || v === "") return null;
  if (typeof v !== "string") throw new Refused(`${key} must be ${DATE_HELP}, or null.`);
  const s: string = v.trim();
  const d = isDateStr(s) ? s : parseDateWord(v.trim().toLowerCase(), today);
  if (!d) throw new Refused(`"${v}" isn't a date I understand for ${key}. Use ${DATE_HELP}.`);
  return d;
}
function names(a: Args, key: string): string[] {
  const v = a[key];
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some(x => typeof x !== "string" || !x.trim())) throw new Refused(`${key} must be a list of names.`);
  return (v as string[]).map(x => x.trim().replace(/^@/, ""));
}

// ---------- lookups ----------

const squash = (s: string) => s.replace(/\s+/g, "").toLowerCase();

function findAction(m: Model, raw: unknown): Rec<TaskData> {
  const q = need(typeof raw === "string" ? raw.trim().replace(/^\[|\]$/g, "") : undefined, "the action's id (its ref)");
  const exact = m.tasks.get(q);
  if (exact) return exact;
  const hits = q.length >= 4 ? [...m.tasks.values()].filter(t => t.id.startsWith(q)) : [];
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Refused(`"${q}" matches more than one action; use more of its id.`);
  throw new Refused(`There's no action with id "${q}". Use list_actions or search_actions to find its ref.`);
}

function findProject(m: Model, raw: unknown): Rec<ProjectData> {
  const q = need(typeof raw === "string" ? raw.trim().replace(/^\[|\]$/g, "") : undefined, "a project name or ref");
  const all = m.projectOrder;
  const byId = m.projects.get(q) ?? (q.length >= 4 ? all.filter(p => p.id.startsWith(q)) : []).at(0);
  if (byId && (m.projects.get(q) || all.filter(p => p.id.startsWith(q)).length === 1)) return byId;
  const lower = q.toLowerCase();
  const exact = all.filter(p => p.data.name.toLowerCase() === lower);
  const starts = exact.length ? exact : all.filter(p => squash(p.data.name).startsWith(squash(q)));
  const live = starts.filter(p => p.data.status === "active" || p.data.status === "onhold");
  const pick = live.length === 1 ? live : starts;
  if (pick.length === 1) return pick[0];
  if (pick.length > 1) throw new Refused(`"${q}" matches several projects (${pick.map(p => p.data.name).join(", ")}); be more specific or use its ref.`);
  throw new Refused(`There's no project called "${q}". list_projects shows them all.`);
}

function findGoal(m: Model, raw: unknown): Rec<GoalData> {
  const q = need(typeof raw === "string" ? raw.trim().replace(/^\[|\]$/g, "") : undefined, "a goal name or ref");
  const all = [...m.goals.values()];
  const exactId = m.goals.get(q);
  if (exactId) return exactId;
  const byRef = q.length >= 4 ? all.filter(g => g.id.startsWith(q)) : [];
  if (byRef.length === 1) return byRef[0];
  const exact = all.filter(g => g.data.name.toLowerCase() === q.toLowerCase());
  const pick = exact.length ? exact : all.filter(g => squash(g.data.name).startsWith(squash(q)));
  if (pick.length === 1) return pick[0];
  if (pick.length > 1) throw new Refused(`"${q}" matches several goals (${pick.map(g => g.data.name).join(", ")}); be more specific or use its ref.`);
  throw new Refused(`There's no goal called "${q}". list_goals shows them all.`);
}

function goalLine(m: Model, id: string) {
  const g = m.goals.get(id)!;
  const i = m.goalInfo.get(id)!;
  const state = i.state === "stalled" ? `stalled: ${i.reason}` : i.state;
  return `[${ref(id)}] ${g.data.name || "Untitled goal"} · ${state} · ${i.activeProjects} active project${i.activeProjects === 1 ? "" : "s"}` +
    ` · ${i.lastProgress ? `last progress ${fmtWhen(i.lastProgress, m.today)}` : "no progress yet"}${i.reviewDue ? " · review due" : ""}`;
}

function nextActionTitle(m: Model, projectId: string) {
  let best: [string, number] | null = null;
  for (const [id, i] of m.info) {
    if (i.available && i.leaf && !i.done && m.tasks.get(id)!.data.projectId === projectId && (!best || i.seq < best[1])) best = [id, i.seq];
  }
  return best ? m.tasks.get(best[0])!.data.title : null;
}

function findFolder(m: Model, name: string) {
  const f = [...m.folders.values()].find(x => x.data.name.toLowerCase() === name.trim().toLowerCase());
  if (!f) throw new Refused(`There's no folder called "${name}".`);
  return f;
}

// ---------- formatting ----------

function where(m: Model, t: Rec<TaskData>) {
  return t.data.projectId ? m.projects.get(t.data.projectId)?.data.name ?? "a project" : "Inbox";
}

function actionLine(m: Model, id: string, opts: { showWhere?: boolean } = {}) {
  const t = m.tasks.get(id)!;
  const i = m.info.get(id)!;
  const bits: string[] = [];
  if (i.done) bits.push("done");
  else {
    if (i.effDue) bits.push(`due ${fmtWhen(i.effDue, m.today)}${i.dueState === "od" ? " (overdue)" : ""}`);
    if (i.deferred && i.effDefer) bits.push(`from ${fmtWhen(i.effDefer, m.today)}`);
    if (i.blocked && i.leaf) bits.push("waiting");
  }
  if (i.flagged) bits.push("flagged");
  const tags = t.data.tagIds.map(x => m.tags.get(x)?.data.name).filter(Boolean);
  if (tags.length) bits.push(tags.map(x => `@${x}`).join(" "));
  if (i.repeat) bits.push(`repeats: ${describeRepeat(i.repeat)}`);
  if (opts.showWhere) bits.push(`in ${where(m, t)}`);
  if (t.data.note.trim()) bits.push("has note");
  return `[${ref(id)}] ${t.data.title || "Untitled"}${bits.length ? ` · ${bits.join(" · ")}` : ""}`;
}

function render(m: Model, rows: Row[], showWhere: boolean) {
  return rows.map(r => {
    if (r.kind === "header") return `\n${r.label}`;
    if (r.kind === "project") return `- [${ref(r.id)}] ${m.projects.get(r.id)?.data.name}`;
    if (r.kind === "goal") return `- [${ref(r.id)}] ${m.goals.get(r.id)?.data.name}`;
    return `${"  ".repeat(r.depth)}- ${actionLine(m, r.id, { showWhere: showWhere && !!r.showProject })}`;
  }).join("\n").trim();
}

function projectLine(m: Model, p: Rec<ProjectData>) {
  const info = m.projectInfo.get(p.id)!;
  const d = p.data;
  const status = { active: "active", onhold: "on hold", done: "completed", dropped: "dropped" }[d.status];
  const kind = { parallel: "parallel", sequential: "sequential", single: "single actions" }[d.kind];
  const bits = [status, kind];
  if (d.folderId) bits.push(`folder ${m.folders.get(d.folderId)?.data.name ?? "?"}`);
  if (d.goalId) bits.push(`goal ${m.goals.get(d.goalId)?.data.name ?? "?"}`);
  bits.push(`${info.remaining} remaining, ${info.available} available`);
  if (d.due) bits.push(`due ${fmtWhen(d.due, m.today)}`);
  if (d.flagged) bits.push("flagged");
  bits.push(info.reviewDue ? "review due" : `next review ${fmtWhen(info.nextReview, m.today)}`);
  return `[${ref(p.id)}] ${d.name || "Untitled project"} · ${bits.join(" · ")}`;
}

// ---------- the tools ----------

export function horizonTools(opts: { token: string; baseUrl: string }) {
  let authLost = false;
  const store = new Store({ token: opts.token, baseUrl: opts.baseUrl, persistence: memoryPersistence(), autoSync: false, onAuthLost: () => { authLost = true; } });
  const opened = store.open();
  const model = () => buildModel(store.records.values());
  // One call at a time: each reads what the last one wrote.
  let queue: Promise<unknown> = Promise.resolve();

  async function sync() {
    await store.sync();
    if (authLost) throw new Refused(RECONNECT);
  }
  /** After a change: push it, and say so if it's still only here. */
  async function push(): Promise<string> {
    await sync();
    return store.status.pending ? `\n(Saved, but not synced yet: ${store.status.message ?? "the server can't be reached"}. It will sync on the next call.)` : "";
  }

  const handlers: Record<string, (a: Args, m: Model) => Promise<string> | string> = {
    list_actions(a, m) {
      const view = text(a, "view", true)!;
      const filter: Filter = bool(a, "include_completed") ? "all" : "remaining";
      const none = new Set<string>();
      let rows: Row[], title: string, showWhere = false;
      switch (view) {
        case "inbox": rows = outlineRows(m, "inbox", filter, none, none); title = "Inbox"; break;
        case "project": {
          const p = findProject(m, a.project);
          rows = outlineRows(m, `p:${p.id}`, filter, none, none);
          title = projectLine(m, p);
          break;
        }
        case "available": rows = groupedRows(m, (_, i) => i.available && i.leaf && !i.done); title = "Available now"; break;
        case "forecast": {
          const day = a.day === undefined ? m.today : dateArg(a, "day", m.today);
          if (!day) throw new Refused("Give day as a date.");
          rows = forecastRows(m, datePart(day), none); title = `Forecast for ${fmtWhen(datePart(day), m.today)}`; showWhere = true; break;
        }
        case "flagged": rows = flaggedRows(m, filter, none); title = "Flagged"; break;
        case "tag": {
          const name = need(text(a, "tag"), "tag (a tag name)").replace(/^@/, "").toLowerCase();
          const tag = [...m.tags.values()].find(x => x.data.name.toLowerCase() === name);
          if (!tag) throw new Refused(`There's no tag called "${name}". list_tags shows them all.`);
          rows = tagRows(m, tag.id, filter, none); title = `@${tag.data.name}`; break;
        }
        case "repeating": rows = repeatingRows(m); title = "Repeating"; break;
        default: throw new Refused(`view must be one of inbox, project, available, forecast, flagged, tag, repeating.`);
      }
      return `${title}\n${rows.length ? render(m, rows, showWhere) : "(nothing here)"}`;
    },

    search_actions(a, m) {
      const q = need(text(a, "query"), "query")!.trim().toLowerCase();
      const hits = [...m.info.entries()]
        .filter(([id]) => { const d = m.tasks.get(id)!.data; return d.title.toLowerCase().includes(q) || d.note.toLowerCase().includes(q); })
        .sort((x, y) => Number(x[1].done) - Number(y[1].done) || x[1].seq - y[1].seq);
      if (!hits.length) return `No actions mention "${q}".`;
      const shown = hits.slice(0, 50).map(([id]) => `- ${actionLine(m, id, { showWhere: true })}`);
      return `${hits.length} match${hits.length === 1 ? "" : "es"}${hits.length > 50 ? " (first 50)" : ""}:\n${shown.join("\n")}`;
    },

    get_action(a, m) {
      const t = findAction(m, a.id);
      const i = m.info.get(t.id)!;
      const d = t.data;
      const parent = d.parentId ? m.tasks.get(d.parentId) : undefined;
      const lines = [actionLine(m, t.id), `In: ${where(m, t)}${parent ? ` › ${parent.data.title}` : ""}`];
      lines.push(`Status: ${i.done ? `completed ${d.completedAt?.slice(0, 10) ?? ""}` : i.blocked ? "waiting on an earlier action or an on-hold project" : i.deferred ? "deferred" : "available"}`);
      if (d.due) lines.push(`Due: ${d.due}`);
      if (d.defer) lines.push(`Defer until: ${d.defer}`);
      if (i.effDue && i.effDue !== d.due) lines.push(`Due through its project or group: ${i.effDue}`);
      if (i.repeat) {
        lines.push(`Repeats: ${describeRepeat(i.repeat)}`);
        const recent = i.repeat.log.slice(-8).map(e => `${e.kind}${e.on ? ` ${e.on}` : ""}`);
        if (recent.length) lines.push(`Recently: ${recent.join(", ")}`);
      } else if (d.repeat) lines.push("Repeat paused while it has actions inside");
      const kids = (m.children.get(taskKey(t.id)) ?? []).map(k => `  - ${actionLine(m, k.id)}`);
      if (kids.length) lines.push(`Inside (${d.kind}):`, ...kids);
      if (d.note.trim()) lines.push(`Note:\n${d.note}`);
      return lines.join("\n");
    },

    async add_action(a, m) {
      const raw = need(text(a, "text", true)!.trim(), "text (the action's title, with any quick-entry tokens)");
      const e = parseEntry(raw, m);
      if (!e.title) throw new Refused("The text has no title left once its @tags, dates and other tokens are taken out.");
      const project = a.project !== undefined ? findProject(m, a.project).id : e.projectId;
      const parent = a.parent !== undefined ? findAction(m, a.parent) : undefined;
      const note = text(a, "note") ?? "";
      const tagIds = [...e.tagIds, ...e.newTags.map(n => addTag(store, model(), n))];
      const id = addTask(store, model(), {
        title: e.title, note, tagIds, due: e.due, defer: e.defer, flagged: e.flagged, repeat: e.repeat,
        projectId: parent ? parent.data.projectId : project, parentId: parent?.id ?? null,
      });
      const after = await push();
      return `Added ${actionLine(model(), id, { showWhere: true })}${after}`;
    },

    async update_action(a, m) {
      const t = findAction(m, a.id);
      // Check everything before writing anything.
      const title = text(a, "title"), note = text(a, "note"), flagged = bool(a, "flagged");
      if (title !== undefined && !title.trim()) throw new Refused("title can't be empty.");
      const due = dateArg(a, "due", m.today), defer = dateArg(a, "defer", m.today);
      const add = names(a, "add_tags"), remove = names(a, "remove_tags").map(x => x.toLowerCase());
      const project = a.project === undefined ? undefined
        : typeof a.project === "string" && a.project.trim().toLowerCase() === "inbox" ? null : findProject(m, a.project).id;
      let repeat: ReturnType<typeof parseRepeat> | "none" | undefined;
      if (a.repeat !== undefined) {
        const r = typeof a.repeat === "string" ? a.repeat.trim() : "";
        repeat = r.toLowerCase() === "none" ? "none" : parseRepeat(r.replace(/^~/, ""));
        if (!repeat) throw new Refused(`"${String(a.repeat)}" isn't a repeat I understand. Use ~daily, ~weekly, ~monthly, ~weekdays, ~mon,thu, ~2w, ~+3d, or "none".`);
      }

      const patch: Partial<TaskData> = {};
      if (title !== undefined) patch.title = title.trim();
      if (note !== undefined) patch.note = note;
      if (flagged !== undefined) patch.flagged = flagged;
      if (add.length || remove.length) {
        const ids = t.data.tagIds.filter(x => !remove.includes(m.tags.get(x)?.data.name.toLowerCase() ?? ""));
        for (const n of add) {
          const existing = [...model().tags.values()].find(x => x.data.name.toLowerCase() === n.toLowerCase());
          const id = existing?.id ?? addTag(store, model(), n);
          if (!ids.includes(id)) ids.push(id);
        }
        patch.tagIds = ids;
      }
      if (Object.keys(patch).length) store.update<TaskData>(t.id, patch);
      if (due !== undefined || defer !== undefined) {
        setTaskDates(store, model(), t.id, { ...(due !== undefined ? { due } : {}), ...(defer !== undefined ? { defer } : {}) });
      }
      if (project !== undefined && project !== t.data.projectId) moveToProject(store, model(), t.id, project);
      if (repeat !== undefined) setRepeat(store, model(), t.id, repeat === "none" ? null : repeat);
      const after = await push();
      return `Updated ${actionLine(model(), t.id, { showWhere: true })}${after}`;
    },

    async complete_action(a, m) {
      const t = findAction(m, a.id);
      const i = m.info.get(t.id)!;
      if (i.done) return `Already done: ${actionLine(m, t.id)}`;
      toggleComplete(store, m, t.id);
      const after = await push();
      const now = model();
      if (i.repeat) {
        const d = now.tasks.get(t.id)!.data;
        const next = d.due ?? d.defer;
        return `Done. Next: ${next ? fmtWhen(next, now.today) : "whenever it's next"}. ${actionLine(now, t.id)}${after}`;
      }
      return `Completed ${actionLine(now, t.id)}${after}`;
    },

    async reopen_action(a, m) {
      const t = findAction(m, a.id);
      if (!m.info.get(t.id)!.done) return `It isn't completed: ${actionLine(m, t.id)}`;
      toggleComplete(store, m, t.id);
      const after = await push();
      const now = model();
      if (now.info.get(t.id)!.done) throw new Refused("It's done because its project was dropped; make the project active first.");
      return `Reopened ${actionLine(now, t.id)}${after}`;
    },

    async skip_repeat(a, m) {
      const t = findAction(m, a.id);
      const next = advanceRepeat(store, m, t.id, "skipped");
      if (!next) throw new Refused("That action doesn't repeat.");
      const after = await push();
      return `Skipped. Next: ${fmtWhen(next, m.today)}. ${actionLine(model(), t.id)}${after}`;
    },

    async delete_action(a, m) {
      const t = findAction(m, a.id);
      const ids = deleteItems(store, m, t.id);
      const after = await push();
      return `Deleted "${t.data.title}"${ids.length > 1 ? ` and ${ids.length - 1} inside it` : ""}.${after}`;
    },

    list_projects(a, m) {
      const all = bool(a, "include_inactive");
      const ps = m.projectOrder.filter(p => all || p.data.status === "active" || p.data.status === "onhold");
      return ps.length ? ps.map(p => `- ${projectLine(m, p)}`).join("\n") : "No projects yet.";
    },

    async add_project(a, m) {
      const name = need(text(a, "name", true)!.trim(), "name");
      const kind = text(a, "kind") as ProjectData["kind"] | undefined;
      if (kind && !["parallel", "sequential", "single"].includes(kind)) throw new Refused("kind must be parallel, sequential or single.");
      const folderId = a.folder !== undefined ? findFolder(m, need(text(a, "folder"), "folder")!).id : null;
      const id = addProject(store, m, { name, kind: kind ?? "parallel", note: text(a, "note") ?? "", folderId });
      const after = await push();
      return `Added ${projectLine(model(), model().projects.get(id)!)}${after}`;
    },

    async update_project(a, m) {
      const p = findProject(m, a.id);
      const patch: Partial<ProjectData> = {};
      const name = text(a, "name"), note = text(a, "note"), flagged = bool(a, "flagged");
      if (name !== undefined) { if (!name.trim()) throw new Refused("name can't be empty."); patch.name = name.trim(); }
      if (note !== undefined) patch.note = note;
      if (flagged !== undefined) patch.flagged = flagged;
      const due = dateArg(a, "due", m.today), defer = dateArg(a, "defer", m.today);
      if (due !== undefined) patch.due = due;
      if (defer !== undefined) patch.defer = defer;
      const status = text(a, "status") as ProjectStatus | undefined;
      if (status !== undefined) {
        if (!["active", "onhold", "done", "dropped"].includes(status)) throw new Refused("status must be active, onhold, done or dropped.");
        patch.status = status;
        patch.completedAt = status === "done" ? new Date().toISOString() : null;
      }
      const kind = text(a, "kind") as ProjectData["kind"] | undefined;
      if (kind !== undefined) {
        if (!["parallel", "sequential", "single"].includes(kind)) throw new Refused("kind must be parallel, sequential or single.");
        patch.kind = kind;
      }
      const folder = a.folder === undefined ? undefined : a.folder === null ? null : findFolder(m, need(text(a, "folder"), "folder")!).id;
      if (Object.keys(patch).length) store.update<ProjectData>(p.id, patch);
      if (folder !== undefined) moveProjectToFolder(store, model(), p.id, folder);
      const after = await push();
      return `Updated ${projectLine(model(), model().projects.get(p.id)!)}${after}`;
    },

    async mark_reviewed(a, m) {
      const p = findProject(m, a.project);
      markReviewed(store, p.id, m.today);
      const after = await push();
      return `Marked reviewed: ${projectLine(model(), model().projects.get(p.id)!)}${after}`;
    },

    list_goals(_a, m) {
      const lines: string[] = [];
      for (const id of m.goalOrder) {
        lines.push(`- ${goalLine(m, id)}`);
        for (const c of m.goalChildren.get(id)!) lines.push(`  - ${goalLine(m, c)}`);
      }
      const none = m.projectsByGoal.get(null)!.filter(id => m.projects.get(id)!.data.status === "active").length;
      return `${lines.length ? lines.join("\n") : "No goals yet."}\nNo goal: ${none} active project${none === 1 ? "" : "s"} serve${none === 1 ? "s" : ""} no goal.`;
    },

    get_goal(a, m) {
      const g = findGoal(m, a.id);
      const i = m.goalInfo.get(g.id)!;
      const lines = [goalLine(m, g.id)];
      if (g.data.parentId) lines.push(`Under: ${m.goals.get(g.data.parentId)?.data.name}`);
      lines.push(`Why: ${g.data.why.trim() || "(not written yet)"}`);
      lines.push(`Next review: ${i.reviewDue ? "due now" : fmtWhen(i.nextReview, m.today)}`);
      const kids = m.goalChildren.get(g.id) ?? [];
      if (kids.length) lines.push("Sub-goals:", ...kids.map(c => `  - ${goalLine(m, c)}`));
      const ps = m.projectsByGoal.get(g.id)!;
      if (ps.length) {
        lines.push("Projects:", ...ps.map(pid => {
          const next = nextActionTitle(m, pid);
          return `  - ${projectLine(m, m.projects.get(pid)!)}${next ? ` · Next: ${next}` : ""}`;
        }));
      } else lines.push("Projects: none yet");
      return lines.join("\n");
    },

    async add_goal(a, m) {
      const name = need(text(a, "name", true)!.trim(), "name");
      const parent = a.parent !== undefined ? findGoal(m, a.parent) : undefined;
      if (parent && m.goalInfo.get(parent.id)!.depth !== 0) throw new Refused(`"${parent.data.name}" is already a sub-goal; goals nest two levels at most.`);
      const id = addGoal(store, m, { name, why: text(a, "why") ?? "", parentId: parent?.id ?? null });
      const after = await push();
      return `Added ${goalLine(model(), id)}${after}`;
    },

    async set_project_goal(a, m) {
      const p = findProject(m, a.project);
      if (!("goal" in a)) throw new Refused("Give goal (a goal name or ref, or null to unlink).");
      const goal = a.goal === null ? null : findGoal(m, a.goal);
      linkProject(store, m, p.id, goal?.id ?? null);
      const after = await push();
      return `${goal ? `"${p.data.name}" now serves "${goal.data.name}".` : `"${p.data.name}" no longer serves a goal.`}${after}`;
    },

    async update_goal(a, m) {
      const g = findGoal(m, a.id);
      // Check everything before writing anything.
      const name = text(a, "name"), why = text(a, "why");
      if (name !== undefined && !name.trim()) throw new Refused("name can't be empty.");
      const status = text(a, "status") as GoalStatus | undefined;
      if (status !== undefined && !["active", "someday", "achieved", "dropped"].includes(status)) throw new Refused("status must be active, someday, achieved or dropped.");
      let parent: string | null | undefined;
      if ("parent" in a) {
        parent = a.parent === null ? null : findGoal(m, a.parent).id;
        if (parent && m.goalInfo.get(parent)!.depth !== 0) throw new Refused(`"${m.goals.get(parent)!.data.name}" is a sub-goal; goals nest two levels at most.`);
        if (parent && (parent === g.id || (m.goalChildren.get(g.id)?.length ?? 0) > 0)) throw new Refused("A goal with sub-goals stays at the top level, and a goal can't go under itself.");
      }
      const siblingsAfter = (parent === undefined ? g.data.parentId : parent) ?? null;
      let before: string | null | undefined;
      if (a.before !== undefined) {
        if (typeof a.before === "string" && a.before.trim().toLowerCase() === "end") before = null;
        else {
          const b = findGoal(m, a.before);
          if ((b.data.parentId ?? null) !== siblingsAfter || b.id === g.id) throw new Refused(`"${b.data.name}" isn't a sibling of this goal${parent !== undefined ? " where it's moving to" : ""}.`);
          before = b.id;
        }
      }

      const patch: Partial<GoalData> = {};
      if (name !== undefined) patch.name = name.trim();
      if (why !== undefined) patch.why = why;
      if (status !== undefined) { patch.status = status; patch.completedAt = status === "achieved" ? new Date().toISOString() : null; }
      if (Object.keys(patch).length) store.update<GoalData>(g.id, patch);
      if (parent !== undefined) setGoalParent(store, model(), g.id, parent);
      if (before !== undefined) reorderGoal(store, model(), g.id, before);
      const after = await push();
      return `Updated ${goalLine(model(), g.id)}${after}`;
    },

    async mark_goal_reviewed(a, m) {
      const g = findGoal(m, a.goal);
      markGoalReviewed(store, g.id, m.today);
      const after = await push();
      return `Marked reviewed: ${goalLine(model(), g.id)}${after}`;
    },

    async delete_goal(a, m) {
      const g = findGoal(m, a.id);
      const subs = m.goalChildren.get(g.id) ?? [];
      const projects = [g.id, ...subs].flatMap(id => m.projectsByGoal.get(id) ?? []).map(id => m.projects.get(id)!.data.name);
      deleteItems(store, m, g.id);
      const after = await push();
      return `Deleted "${g.data.name}"${subs.length ? ` and ${subs.length} sub-goal${subs.length === 1 ? "" : "s"}` : ""}.` +
        `${projects.length ? ` Its projects stay, with no goal: ${projects.join(", ")}.` : ""}${after}`;
    },

    list_tags(_a, m) {
      const tags = [...m.tags.values()].sort((x, y) => x.data.order - y.data.order);
      if (!tags.length) return "No tags yet.";
      return tags.map(tag => {
        const has = hasTag(m, tag.id);
        const open = [...m.info.entries()].filter(([id, i]) => !i.done && i.leaf && has(id)).length;
        return `- @${tag.data.name} · ${open} open`;
      }).join("\n");
    },
  };

  async function run(name: string, args: Args): Promise<ToolResult> {
    try {
      await opened;
      await sync();
      const out = await handlers[name](args ?? {}, model());
      return { content: [{ type: "text", text: out }] };
    } catch (e) {
      if (e instanceof Refused) return { content: [{ type: "text", text: e.message }], isError: true };
      return { content: [{ type: "text", text: `Something went wrong: ${e instanceof Error ? e.message : String(e)}` }], isError: true };
    }
  }

  return {
    list: () => TOOLS,
    has: (name: string) => name in handlers,
    call(name: string, args: Args): Promise<ToolResult> {
      const result = queue.then(() => run(name, args));
      queue = result.catch(() => {});
      return result;
    },
    close: () => store.close(),
  };
}
