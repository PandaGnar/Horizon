import { useEffect, useRef, useState } from "react";
import { useApp } from "./ctx.ts";
import { Icon } from "./icons.tsx";
import { addGoal, addProject, linkProject, markGoalReviewed, reorderGoal, setGoalParent } from "../ops.ts";
import { dayDiff, fmtDay, fromDateStr } from "../dates.ts";
import type { Model, GoalInfo } from "../model.ts";
import type { GoalData, GoalStatus } from "../types.ts";

export function goalStateText(i: GoalInfo) {
  // Moving is the normal state, so it isn't labelled: only stalled goals (and someday, achieved, dropped) are.
  return i.state === "stalled" ? `Stalled: ${i.reason}` : i.state === "moving" ? null : { someday: "Someday", achieved: "Achieved", dropped: "Dropped" }[i.state];
}

/** The first action that can be done now in a project, in outline order. */
function nextAction(model: Model, projectId: string) {
  let best: { id: string; seq: number } | null = null;
  for (const [id, i] of model.info) {
    if (!i.available || !i.leaf || i.done || model.tasks.get(id)!.data.projectId !== projectId) continue;
    if (!best || i.seq < best.seq) best = { id, seq: i.seq };
  }
  return best ? model.tasks.get(best.id)!.data.title || "Untitled action" : null;
}

/** Goals in sidebar order, sub-goals indented, as <option>s. */
export function GoalOptions({ model, exclude }: { model: Model; exclude?: string }) {
  return (
    <>
      {model.goalOrder.filter(id => id !== exclude).map(id => [
        <option key={id} value={id}>{model.goals.get(id)!.data.name || "Untitled goal"}</option>,
        ...model.goalChildren.get(id)!.filter(c => c !== exclude).map(c =>
          <option key={c} value={c}>{" "}{model.goals.get(c)!.data.name || "Untitled goal"}</option>),
      ])}
    </>
  );
}

function GoalLine({ id, sub }: { id: string; sub?: boolean }) {
  const app = useApp();
  const g = app.model.goals.get(id)!;
  const i = app.model.goalInfo.get(id)!;
  const meta = [
    `${i.activeProjects} active project${i.activeProjects === 1 ? "" : "s"}`,
    i.lastProgress ? `last progress ${fmtDay(i.lastProgress, app.model.today)}` : "no progress yet",
  ];
  return (
    <button className={`goal-line ${sub ? "sub" : ""}`} onClick={() => app.go({ kind: "goal", id })}>
      <span className={`gdot ${i.state}`} aria-hidden="true" />
      <span className="goal-name">{g.data.name || "Untitled goal"}</span>
      <span className={`goal-state ${i.state}`}>{goalStateText(i) ?? ""}</span>
      <span className="goal-meta">{meta.join(" · ")}</span>
    </button>
  );
}

function ProjectLine({ id, goalId }: { id: string; goalId: string | null }) {
  const app = useApp();
  const { model, store } = app;
  const p = model.projects.get(id)!;
  const next = nextAction(model, id);
  const status = { active: null, onhold: "On hold", done: "Completed", dropped: "Dropped" }[p.data.status];
  return (
    <li className="goal-project">
      <div className="who">
        <button className="link" onClick={() => app.go({ kind: "project", id })}><span className={`dot ${p.data.status}`} />{p.data.name || "Untitled project"}</button>
        <span>{[status, next ? `Next: ${next}` : p.data.status === "active" ? "Nothing to do next" : null].filter(Boolean).join(" · ")}</span>
      </div>
      {goalId === null
        ? (
          <select aria-label={`Goal for ${p.data.name}`} value="" onChange={e => e.target.value && linkProject(store, model, id, e.target.value)}>
            <option value="">Link to a goal…</option>
            <GoalOptions model={model} />
          </select>
        )
        : <button className="btn" onClick={() => linkProject(store, model, id, null)} aria-label={`Unlink ${p.data.name}`}>Unlink</button>}
    </li>
  );
}

/** The Goals page: every goal and where it stands, and the projects that serve none. */
function Overview() {
  const app = useApp();
  const { model } = app;
  const unlinked = model.projectsByGoal.get(null)!.filter(id => model.projects.get(id)!.data.status === "active").length;
  const drag = useGoalDrag();
  return (
    <div className="goals-page">
      {model.goalOrder.length === 0 && (
        <div className="empty"><strong>No goals yet</strong>Goals are what your projects are for. Add one, then link the projects that serve it.</div>
      )}
      <div className="goal-list">
        {model.goalOrder.map(id => (
          <div key={id} className="goal-drag" {...drag(id)}>
            <GoalLine id={id} />
            {model.goalChildren.get(id)!.map(c => <div key={c} className="goal-drag" {...drag(c)}><GoalLine id={c} sub /></div>)}
          </div>
        ))}
        <button className="goal-line nogoal" onClick={() => app.go({ kind: "nogoal" })}>
          <span className="gdot none" aria-hidden="true" />
          <span className="goal-name">No goal</span>
          <span className="goal-state" />
          <span className="goal-meta">{unlinked} active project{unlinked === 1 ? "" : "s"}</span>
        </button>
      </div>
      <button className="btn" onClick={() => app.newGoal()}>New goal</button>
    </div>
  );
}

function NoGoal() {
  const { model } = useApp();
  const ids = model.projectsByGoal.get(null)!.filter(id => model.projects.get(id)!.data.status === "active");
  return (
    <div className="goals-page">
      {ids.length === 0
        ? <div className="empty"><strong>Every active project serves a goal</strong>Projects you add without one show up here.</div>
        : <ul className="goal-projects">{ids.map(id => <ProjectLine key={id} id={id} goalId={null} />)}</ul>}
    </div>
  );
}

function WhyEditor({ id, value }: { id: string; value: string }) {
  const { store } = useApp();
  const [draft, setDraft] = useState(value);
  const focused = useRef(false);
  useEffect(() => { if (!focused.current) setDraft(value); }, [value]);
  return (
    <div className="field">
      <label htmlFor="goal-why">Why it matters</label>
      <textarea id="goal-why" className="why" placeholder="What changes when you get there? Writing it down is most of the value."
        value={draft} onFocus={() => { focused.current = true; }} onBlur={() => { focused.current = false; }}
        onChange={e => { setDraft(e.target.value); store.update<GoalData>(id, { why: e.target.value }); }} />
    </div>
  );
}

function GoalPage({ id }: { id: string }) {
  const app = useApp();
  const { model, store } = app;
  const g = model.goals.get(id);
  if (!g) return null;
  const i = model.goalInfo.get(id)!;
  const kids = model.goalChildren.get(id) ?? [];
  const projects = model.projectsByGoal.get(id)!;
  const drag = useGoalDrag();
  const setStatus = (status: GoalStatus) =>
    store.update<GoalData>(id, { status, completedAt: status === "achieved" ? new Date().toISOString() : null });

  return (
    <div className="goals-page">
      <WhyEditor id={id} value={g.data.why} />
      <div className="goal-controls">
        <div className="field">
          <label htmlFor="goal-status">Status</label>
          <select id="goal-status" value={g.data.status} onChange={e => setStatus(e.target.value as GoalStatus)}>
            <option value="active">Active</option>
            <option value="someday">Someday</option>
            <option value="achieved">Achieved</option>
            <option value="dropped">Dropped</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="goal-parent">Under</label>
          <select id="goal-parent" className={g.data.parentId ? "" : "quiet"} value={g.data.parentId ?? ""} disabled={kids.length > 0}
            title={kids.length ? "A goal with sub-goals stays at the top" : undefined}
            onChange={e => setGoalParent(store, model, id, e.target.value || null)}>
            <option value="">None</option>
            {model.goalOrder.filter(x => x !== id).map(x => <option key={x} value={x}>{model.goals.get(x)!.data.name || "Untitled goal"}</option>)}
          </select>
        </div>
      </div>
      {(g.data.status === "achieved" || g.data.status === "dropped") && projects.some(p => model.projects.get(p)!.data.status === "active") && (
        <p className="goal-note">This goal is {g.data.status}, but some of its projects are still active.</p>
      )}

      {i.depth === 0 && (
        <section aria-labelledby="goal-subs">
          <h2 id="goal-subs">Sub-goals</h2>
          <div className="goal-list">{kids.map(c => <div key={c} className="goal-drag" {...drag(c)}><GoalLine id={c} /></div>)}</div>
          <button className="btn" onClick={() => app.newGoal(id)}>Add sub-goal</button>
        </section>
      )}

      <section aria-labelledby="goal-projects">
        <div className="section-head">
          <h2 id="goal-projects">Projects</h2>
          <AddProject goalId={id} />
        </div>
        {projects.length > 0
          ? <ul className="goal-projects">{projects.map(p => <ProjectLine key={p} id={p} goalId={id} />)}</ul>
          : <p className="goal-note">No projects serve this goal yet.</p>}
      </section>

      <div className="goal-foot"><button className="btn danger" onClick={() => app.remove(id)}>Delete goal</button></div>
    </div>
  );
}

export function GoalsView() {
  const { persp } = useApp();
  if (persp.kind === "goals") return <Overview />;
  if (persp.kind === "nogoal") return <NoGoal />;
  if (persp.kind === "goal") return <GoalPage id={persp.id} />;
  return null;
}

/** Creates a goal (under `parentId`, which must be top-level) and returns its id. */
export function newGoal(store: Parameters<typeof addGoal>[0], model: Model, parentId: string | null = null) {
  return addGoal(store, model, { name: "New goal", parentId });
}

const siblingsOf = (model: Model, id: string) => {
  const parent = model.goals.get(id)?.data.parentId;
  return parent ? model.goalChildren.get(parent)! : model.goalOrder;
};

/** Moves a goal one place up (-1) or down (1) among its siblings. */
export function stepGoal(store: Parameters<typeof reorderGoal>[0], model: Model, id: string, dir: -1 | 1) {
  const s = siblingsOf(model, id);
  const i = s.indexOf(id);
  if (i < 0 || (dir < 0 && i === 0) || (dir > 0 && i === s.length - 1)) return false;
  return reorderGoal(store, model, id, dir < 0 ? s[i - 1] : s[i + 2] ?? null);
}

/** The goal page's review status and Mark reviewed button, for the top right of the header. */
export function GoalReview({ id }: { id: string }) {
  const app = useApp();
  const { model, store } = app;
  const g = model.goals.get(id)!;
  const i = model.goalInfo.get(id)!;
  if (!i.nextReview) return null;
  const n = dayDiff(model.today, i.nextReview);
  const day = fromDateStr(i.nextReview);
  const text = !i.reviewDue ? `Next review ${day.toLocaleDateString("en-US", { month: "short", day: "numeric" })}`
    : n < -1 ? `Review ${-n} days overdue` : n === -1 ? "Review 1 day overdue" : "Review due";
  return (
    <div className={`head-review ${i.reviewDue ? "due" : ""}`}>
      <span title={day.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" })}>{text}</span>
      <button className="btn" onClick={() => { markGoalReviewed(store, id, model.today); app.toast(`Marked “${g.data.name}” reviewed`); }}>Mark reviewed</button>
    </div>
  );
}

// The goal being dragged. Kept outside React: drag events can't read dataTransfer until the drop.
let dragging: string | null = null;
const sameParent = (model: Model, a: string, b: string) =>
  (model.goals.get(a)?.data.parentId ?? null) === (model.goals.get(b)?.data.parentId ?? null);

/**
 * Drag to reorder goals among their siblings (a sub-goal stays under its parent). Spread `drag(id)` on the element
 * that holds a goal's row; a top-level goal's element may hold its sub-goals too.
 */
export function useGoalDrag() {
  const { store, model } = useApp();
  const [over, setOver] = useState<{ id: string; after: boolean } | null>(null);
  const lower = (e: React.DragEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientY > r.top + r.height / 2;
  };
  return (id: string) => ({
    draggable: true,
    "data-drop": over?.id === id ? (over.after ? "after" : "before") : undefined,
    onDragStart: (e: React.DragEvent<HTMLElement>) => {
      e.stopPropagation();
      dragging = id;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", model.goals.get(id)?.data.name ?? "");
    },
    onDragEnd: () => { dragging = null; setOver(null); },
    onDragOver: (e: React.DragEvent<HTMLElement>) => {
      if (!dragging || dragging === id || !sameParent(model, dragging, id)) return; // a parent's handler may take it
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "move";
      const after = lower(e);
      if (over?.id !== id || over.after !== after) setOver({ id, after });
    },
    onDragLeave: (e: React.DragEvent<HTMLElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(o => (o?.id === id ? null : o));
    },
    onDrop: (e: React.DragEvent<HTMLElement>) => {
      if (!dragging || dragging === id || !sameParent(model, dragging, id)) return;
      e.preventDefault();
      e.stopPropagation();
      const s = siblingsOf(model, id);
      const before = lower(e) ? s[s.indexOf(id) + 1] ?? null : id;
      if (before !== dragging) reorderGoal(store, model, dragging, before);
      dragging = null;
      setOver(null);
    },
  });
}

type PickerOption = { key: string; label: string; detail?: string; create?: boolean; run: () => void };

/**
 * The + by a goal's Projects heading: search your projects to link one, or create a new one by name. Projects
 * that are done or dropped aren't offered; one serving another goal says which, and moves here if picked.
 */
function AddProject({ goalId }: { goalId: string }) {
  const app = useApp();
  const { model, store } = app;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  const close = (refocus = true) => {
    setOpen(false);
    setQuery("");
    setActive(0);
    if (refocus) button.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) close(false); };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open]);

  const name = query.trim();
  const q = name.toLowerCase();
  const options: PickerOption[] = model.projectOrder
    .filter(p => p.data.goalId !== goalId && (p.data.status === "active" || p.data.status === "onhold")
      && (p.data.name || "Untitled project").toLowerCase().includes(q))
    .map(p => ({
      key: p.id,
      label: p.data.name || "Untitled project",
      detail: p.data.goalId ? `now: ${model.goals.get(p.data.goalId)?.data.name || "Untitled goal"}` : p.data.status === "onhold" ? "On hold" : undefined,
      run: () => { linkProject(store, model, p.id, goalId); app.toast(`Linked “${p.data.name || "Untitled project"}”`); },
    }));
  if (name && !model.projectOrder.some(p => p.data.name.trim().toLowerCase() === q)) {
    options.push({
      key: "create", label: `Create project “${name}”`, create: true,
      run: () => { addProject(store, model, { name, goalId }); app.toast(`Created “${name}”`); },
    });
  }
  const pick = (o: PickerOption | undefined) => { if (!o) return; o.run(); close(); };

  function onKey(e: React.KeyboardEvent<HTMLInputElement>) {
    e.stopPropagation();
    if (e.key === "ArrowDown") { e.preventDefault(); setActive(i => Math.min(options.length - 1, i + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive(i => Math.max(0, i - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); pick(options[active]); }
    else if (e.key === "Escape") { e.preventDefault(); close(); }
    else if (e.key === "Tab") close(false);
  }

  return (
    <div className="add-project" ref={wrap}>
      <button ref={button} className="add" aria-label="Add a project" title="Add a project" aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}><Icon.plus /></button>
      {open && (
        <div className="picker" role="dialog" aria-label="Add a project">
          <input autoFocus role="combobox" aria-expanded="true" aria-controls="goal-project-options" aria-autocomplete="list"
            aria-activedescendant={options[active] ? `gpo-${active}` : undefined} aria-label="Find or create a project"
            placeholder="Find or create a project…" value={query}
            onChange={e => { setQuery(e.target.value); setActive(0); }} onKeyDown={onKey} />
          <div className="picker-list" id="goal-project-options" role="listbox" aria-label="Projects">
            {options.length === 0 && <div className="picker-empty">{name ? "Already serves this goal" : "Type a name to create a project"}</div>}
            {options.map((o, i) => (
              <div key={o.key} id={`gpo-${i}`} role="option" aria-selected={i === active}
                className={`picker-item ${i === active ? "active" : ""} ${o.create ? "create" : ""}`}
                onMouseMove={() => setActive(i)} onMouseDown={e => e.preventDefault()} onClick={() => pick(o)}>
                {o.create && <Icon.plus />}<span>{o.label}</span>{o.detail && <em>{o.detail}</em>}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
