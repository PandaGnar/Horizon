import { describeRepeat } from "../recur.ts";
import { forwardRef, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { useSlidingPick } from "./motion.ts";
import { useApp, isOutline, type Perspective } from "./ctx.ts";
import { Icon } from "./icons.tsx";
import { TaskRowView, ProjectRowView, GoalRowView, TrackHead, DAYS } from "./Rows.tsx";
import { GoalReview, GoalsView, goalStateText } from "./GoalsView.tsx";
import { parseEntry } from "../entry.ts";
import { addTask, addTag } from "../ops.ts";
import { addDays, fmtDay, fmtShort, fmtWhen, fromDateStr } from "../dates.ts";
import { forecastCounts, inboxCount, type Filter, type Row } from "../views.ts";
import type { FolderData, GoalData, ProjectData, TagData } from "../types.ts";
import { seedExample } from "./seed.ts";
import { buildModel } from "../model.ts";

const FILTERS: [Filter, string, string][] = [
  ["available", "Available", "What can be done now"],
  ["recent", "Recent", "What can be done now, and what was checked off in the last 7 days"],
  ["remaining", "Remaining", "Everything not yet done"],
  ["all", "All", "Everything, done or not"],
];

export function MainView({ rows, entryRef }: { rows: Row[]; entryRef: React.RefObject<HTMLInputElement | null> }) {
  const app = useApp();
  const { persp, model } = app;
  const listed = persp.kind !== "review" && persp.kind !== "folder";
  const hasFilter = persp.kind !== "forecast" && persp.kind !== "review" && persp.kind !== "folder" && persp.kind !== "repeating";
  const canAdd = persp.kind !== "review" && persp.kind !== "folder" && persp.kind !== "repeating";

  if (persp.kind === "goals" || persp.kind === "goal" || persp.kind === "nogoal") {
    return <main className="main" aria-label="Goals"><Header /><GoalsView /></main>;
  }
  return (
    <main className="main" aria-label="Actions">
      <Header />
      {persp.kind === "forecast" && <ForecastStrip />}
      {canAdd && <QuickEntry ref={entryRef} />}
      {rows.length === 0 ? <Empty /> : (
        <div className="list" role="treegrid" aria-label={persp.kind === "review" || persp.kind === "folder" ? "Projects" : "Actions"}>
          {listed && <TrackHead />}
          {rows.map(r =>
            r.kind === "header" ? <div key={`h:${r.key}`} className={`sect ${r.tone ?? ""}`}>{r.label}</div>
            : r.kind === "project" ? <ProjectRowView key={r.id} id={r.id} review={persp.kind === "review"} />
            : r.kind === "goal" ? <GoalRowView key={r.id} id={r.id} />
            : <TaskRowView key={r.id} id={r.id} depth={r.depth} showProject={r.showProject} />)}
        </div>
      )}
      {listed && rows.length > 0 && (
        <div className="legend">
          <span><i className="lg-def" />Deferred</span>
          <span><i className="lg-av" />Available</span>
          <span><i className="lg-dot" style={{ background: "var(--due-over)" }} />Overdue</span>
          <span><i className="lg-dot" style={{ background: "var(--due-today)" }} />Due today</span>
          <span><i className="lg-dot" style={{ background: "var(--due-soon)" }} />Due within 3 days</span>
          <span><i className="lg-dot" style={{ background: "var(--sky)" }} />Due later</span>
        </div>
      )}
      {hasFilter && model.tasks.size > 0 && <span className="sr">Showing {app.filter} actions</span>}
    </main>
  );
}

function Header() {
  const app = useApp();
  const { persp, model, store } = app;
  let title: React.ReactNode;
  let sub: React.ReactNode = null;
  let badge: string | null = null;
  let extra: React.ReactNode = null;
  const hasFilter = !["forecast", "review", "folder", "repeating", "goals", "goal", "nogoal"].includes(persp.kind);

  if (persp.kind === "inbox") {
    title = <h1>Inbox</h1>;
    const n = inboxCount(model);
    sub = n ? `${n} to sort into projects` : "Everything here has a home";
  } else if (persp.kind === "forecast") {
    const day = persp.day ?? model.today;
    title = <h1>Forecast</h1>;
    sub = day === model.today ? `Today, ${fromDateStr(day).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}` : fromDateStr(day).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
  } else if (persp.kind === "flagged") {
    title = <h1>Flagged</h1>;
    sub = "Flagged actions and actions in flagged projects";
  } else if (persp.kind === "review") {
    title = <h1>Review</h1>;
    sub = "Projects due for a look. Check each one is still right, then mark it reviewed.";
  } else if (persp.kind === "repeating") {
    title = <h1>Repeating</h1>;
    sub = "Everything that comes back, with how it's gone lately. Late ones are worth a look: skip them, change the rule, or stop them.";
  } else if (persp.kind === "project") {
    const p = model.projects.get(persp.id);
    if (!p) return <h1>Project not found</h1>;
    title = <NameInput key={p.id} value={p.data.name} placeholder="Project name" onChange={name => store.update<ProjectData>(p.id, { name })} />;
    const info = model.projectInfo.get(p.id)!;
    const folder = p.data.folderId ? model.folders.get(p.data.folderId)?.data.name : null;
    badge = { single: "Single actions", parallel: "Parallel", sequential: "Sequential" }[p.data.kind];
    sub = [folder, p.data.status === "onhold" ? "On hold" : p.data.status === "done" ? "Completed" : p.data.status === "dropped" ? "Dropped" : null,
      p.data.due && `due ${fmtWhen(p.data.due, model.today)}`, `next review ${fmtDay(info.nextReview, model.today)}`].filter(Boolean).join(" · ");
  } else if (persp.kind === "goals") {
    title = <h1>Goals</h1>;
    sub = "What your projects are for. A goal is marked stalled when it has nothing to do next, or nothing done in the last 30 days.";
  } else if (persp.kind === "nogoal") {
    title = <h1>No goal</h1>;
    sub = "Active projects that don't serve a goal. Link the ones that do; plenty of work is just upkeep.";
  } else if (persp.kind === "goal") {
    {
      const g = model.goals.get(persp.id);
      if (!g) return <h1>Goal not found</h1>;
      const i = model.goalInfo.get(g.id)!;
      title = <NameInput key={g.id} value={g.data.name} placeholder="Goal name" onChange={name => store.update<GoalData>(g.id, { name })} />;
      badge = goalStateText(i);
      extra = <GoalReview id={g.id} />;
      const parent = g.data.parentId ? model.goals.get(g.data.parentId)?.data.name : null;
      sub = [parent && `Under ${parent}`, i.lastProgress ? `last progress ${fmtDay(i.lastProgress, model.today)}` : "no progress yet",
        `${i.activeProjects} active project${i.activeProjects === 1 ? "" : "s"}`].filter(Boolean).join(" · ");
    }
  } else if (persp.kind === "folder") {
    const f = model.folders.get(persp.id);
    if (!f) return <h1>Folder not found</h1>;
    title = <NameInput key={f.id} value={f.data.name} placeholder="Folder name" onChange={name => store.update<FolderData>(f.id, { name })} />;
    sub = "Double-click a project to open it";
  } else {
    const t = model.tags.get(persp.id);
    if (!t) return <h1>Tag not found</h1>;
    title = <NameInput key={t.id} value={t.data.name} placeholder="Tag name" onChange={name => store.update<TagData>(t.id, { name })} />;
    sub = "Actions with this tag, by project";
  }

  return (
    <>
      <div className="head">
        {title}
        {badge && <span className="badge">{badge}</span>}
        <span className="spacer" />
        {extra}
        {hasFilter && <FilterSwitch />}
      </div>
      <p className="sub">{sub}</p>
    </>
  );
}

function NameInput({ value, placeholder, onChange }: { value: string; placeholder: string; onChange: (v: string) => void }) {
  const [draft, setDraft] = useState(value);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (document.activeElement !== ref.current) setDraft(value); }, [value]);
  // A layout effect, so a new item's name has focus as soon as its screen is in (typing straight away lands here).
  useLayoutEffect(() => { if (value.startsWith("New ")) { ref.current?.focus(); ref.current?.select(); } }, []);
  return <input ref={ref} className="title-input" value={draft} placeholder={placeholder} aria-label={placeholder}
    onChange={e => { setDraft(e.target.value); onChange(e.target.value); }}
    onKeyDown={e => { if (e.key === "Enter" || e.key === "Escape") (e.target as HTMLInputElement).blur(); }} />;
}

function ForecastStrip() {
  const app = useApp();
  const { model, persp } = app;
  const day = persp.kind === "forecast" ? persp.day ?? model.today : model.today;
  const counts = forecastCounts(model, 7);
  const go = (d: string) => app.go({ kind: "forecast", day: d } as Perspective);
  return (
    <div className="strip" role="group" aria-label="Days">
      <button className="past" aria-pressed={false} disabled={!counts.overdue} onClick={() => go(model.today)} title="Overdue actions are listed under today">
        <span className="wd">Past</span><span className="dd">Overdue</span>
        <span className={`ct ${counts.overdue ? "some" : ""}`}>{counts.overdue || "–"}</span>
      </button>
      {counts.days.map(({ date, due }, i) => {
        const d = fromDateStr(date);
        const we = d.getDay() === 0 || d.getDay() === 6;
        return (
          <button key={date} className={we ? "weekend" : ""} aria-pressed={date === day} onClick={() => go(date)}
            aria-label={`${fmtDay(date, model.today)}, ${due} due`}>
            <span className="wd">{i === 0 ? "Today" : d.toLocaleDateString("en-US", { weekday: "short" })}</span>
            <span className="dd">{d.getDate()}</span>
            <span className={`ct ${due ? "some" : ""}`}>{due ? `${due} due` : "–"}</span>
          </button>
        );
      })}
    </div>
  );
}

const QuickEntry = forwardRef<HTMLInputElement>(function QuickEntry(_, ref) {
  const app = useApp();
  const { model, store, persp } = app;
  const [text, setText] = useState("");
  const parsed = text.trim() ? parseEntry(text, model) : null;

  const where = persp.kind === "project" ? model.projects.get(persp.id)?.data.name : "Inbox";
  const placeholder = persp.kind === "project" ? `Add an action to ${where}` : "Add an action to the inbox";

  function submit() {
    if (!parsed?.title) return;
    const tagIds = [...parsed.tagIds, ...parsed.newTags.map(n => addTag(store, app.model, n))];
    if (persp.kind === "tag" && !tagIds.includes(persp.id)) tagIds.push(persp.id);
    const projectId = parsed.projectId ?? (persp.kind === "project" ? persp.id : null);
    const due = parsed.due ?? (persp.kind === "forecast" ? persp.day ?? model.today : null);
    const id = addTask(store, app.model, {
      title: parsed.title, tagIds, projectId, due, defer: parsed.defer,
      flagged: parsed.flagged || persp.kind === "flagged", repeat: parsed.repeat,
    });
    setText("");
    if (projectId && persp.kind === "project" && projectId !== persp.id) app.toast(`Added to ${model.projects.get(projectId)?.data.name}`);
    else app.select(id);
  }

  function onKey(e: KeyboardEvent<HTMLInputElement>) {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); submit(); }
    if (e.key === "Escape") { setText(""); (e.target as HTMLInputElement).blur(); }
  }

  const chips: string[] = [];
  if (parsed) {
    parsed.tagIds.forEach(id => chips.push(`@${model.tags.get(id)?.data.name}`));
    parsed.newTags.forEach(n => chips.push(`@${n} (new)`));
    if (parsed.due) chips.push(`due ${fmtDay(parsed.due, model.today)}`);
    if (parsed.defer) chips.push(`from ${fmtDay(parsed.defer, model.today)}`);
    if (parsed.flagged) chips.push("flagged");
    if (parsed.repeat) chips.push(describeRepeat({ ...parsed.repeat, anchor: parsed.due ?? parsed.defer, log: [] }).replace(/^Every/, "every"));
    if (parsed.projectId) chips.push(`→ ${model.projects.get(parsed.projectId)?.data.name}`);
  }

  return (
    <div className="entry-wrap">
      <label className="entry">
        <Icon.plus />
        <input ref={ref} value={text} onChange={e => setText(e.target.value)} onKeyDown={onKey} placeholder={placeholder} aria-label="New action" />
        <kbd title="Press N to jump here">N</kbd>
      </label>
      <div className="entry-preview" aria-live="polite">
        {chips.length ? chips.map(c => <span key={c} className="chip">{c}</span>)
          : text ? null : <span>Type <b>@tag</b>, <b>!fri</b> for due, <b>^mon</b> to defer, <b>*</b> to flag, <b>#project</b>, <b>~weekly</b> to repeat</span>}
      </div>
    </div>
  );
});

function Empty() {
  const app = useApp();
  const { persp, model, store } = app;
  const nothingAtAll = model.tasks.size === 0 && model.projects.size === 0;
  let head = "Nothing here";
  let body: React.ReactNode = null;
  if (persp.kind === "inbox") {
    head = nothingAtAll ? "Welcome to Horizon" : "Inbox is clear";
    body = nothingAtAll
      ? "Capture anything on your mind in the field above. Sort it into projects later."
      : app.filter === "available" && model.children.get("inbox")?.length ? "Nothing in the inbox is available right now. Switch to Remaining to see deferred actions." : "Press N to capture something new.";
  } else if (persp.kind === "project") {
    head = "No actions yet";
    body = app.filter !== "all" && (model.children.get(`p:${persp.id}`)?.length ?? 0) > 0
      ? "Everything here is done or not available yet. Switch to All to see it."
      : "Add the first action above. Press Enter after each one to keep going.";
  } else if (persp.kind === "forecast") {
    const day = persp.day ?? model.today;
    head = day === model.today ? "Nothing due today" : `Nothing due ${fmtDay(day, model.today)}`;
    body = "Actions with a due or defer date on this day show up here.";
  } else if (persp.kind === "flagged") {
    head = "Nothing flagged";
    body = "Select an action and press F to flag it.";
  } else if (persp.kind === "review") {
    const next = model.projectOrder.filter(p => p.data.status === "active" || p.data.status === "onhold")
      .sort((a, b) => model.projectInfo.get(a.id)!.nextReview.localeCompare(model.projectInfo.get(b.id)!.nextReview))[0];
    head = "All caught up";
    body = next ? `Next up: ${next.data.name}, ${fmtShort(model.projectInfo.get(next.id)!.nextReview)}.` : "Projects you create show up here when their review is due.";
  } else if (persp.kind === "repeating") {
    head = "Nothing repeats yet";
    body = "Pick a repeat in an action's details, or type one in quick entry: ~weekly, ~mon,thu, ~+3d for 3 days after it's done.";
  } else if (persp.kind === "folder") {
    head = "No projects in this folder";
    body = "Move a project here from its details panel.";
  } else if (persp.kind === "tag") {
    head = "No actions with this tag";
    body = "Add one above, or add this tag to an action from its details panel.";
  }
  return (
    <div className="empty">
      <strong>{head}</strong>
      {body}
      {nothingAtAll && persp.kind === "inbox" && (
        <div><button className="btn" onClick={() => { seedExample(store, () => buildModel(store.records.values()), model.today); app.toast("Added an example project"); }}>Add an example project</button></div>
      )}
    </div>
  );
}

export { DAYS };
export const dayAfter = (d: string) => addDays(d, 1);

/** Available / Recent / Remaining / All, with the white highlight sliding to the one picked. */
function FilterSwitch() {
  const app = useApp();
  const ref = useRef<HTMLDivElement>(null);
  useSlidingPick(ref, '[aria-pressed="true"]', app.filter);
  return (
    <div className="seg sliding" role="group" aria-label="Show" ref={ref}>
      <span className="seg-ind" aria-hidden="true" />
      {FILTERS.map(([f, label, help]) => <button key={f} aria-pressed={app.filter === f} title={help} onClick={() => app.setFilter(f)}>{label}</button>)}
    </div>
  );
}
