import { describeRepeat } from "../recur.ts";
import type { Repeat } from "../types.ts";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { useApp, isOutline } from "./ctx.ts";
import { Icon } from "./icons.tsx";
import { addTask, indent, outdent, markReviewed, markGoalReviewed } from "../ops.ts";
import { addDays, datePart, dayDiff, fmtDay, fmtShort, fmtWhen, fromDateStr } from "../dates.ts";
import type { TaskData } from "../types.ts";
import { childrenOf, type DueState } from "../model.ts";
import { shownAncestor } from "../views.ts";
import { goalStateText } from "./GoalsView.tsx";

export const DAYS = 14;
const x = (d: number) => `${((Math.max(0, Math.min(DAYS - 1, d)) + 0.5) / DAYS * 100).toFixed(3)}%`;

/** Defer→due bar on the shared two-week track. */
export function Rail({ defer, due, dueState, blocked }: { defer: string | null; due: string | null; dueState: DueState; blocked?: boolean }) {
  const { model } = useApp();
  const di = (s: string) => dayDiff(model.today, datePart(s));
  const start = defer ? Math.max(0, di(defer)) : 0;
  const end = due ? di(due) : null;
  return (
    <div className="rail" aria-hidden="true">
      <div className="track" />
      {start > 0 && <div className="seg" style={{ left: 0, width: start >= DAYS ? "100%" : x(start) }} />}
      {end !== null && end < DAYS && !blocked && end > start && (
        <div className="seg avail" style={{ left: x(start), width: `calc(${x(end)} - ${x(start)})` }} />
      )}
      {end !== null && end < DAYS && <div className={`due ${dueState === "later" ? "" : dueState ?? ""}`} style={{ left: x(end) }} />}
      {end !== null && end >= DAYS && <span className="beyond">›</span>}
      {end === null && !blocked && start < DAYS && <div className="open" style={{ left: x(start) }} />}
    </div>
  );
}

/** Week labels, day letters, and the weekend/today columns that run down the list. */
export function TrackHead({ lead = true }: { lead?: boolean }) {
  const { model } = useApp();
  const days = Array.from({ length: DAYS }, (_, i) => fromDateStr(addDays(model.today, i)));
  const mondays = days.map((d, i) => (d.getDay() === 1 || i === 0 ? i : -1)).filter(i => i >= 0);
  return (
    <>
      <div className="bands" aria-hidden="true">
        {days.map((d, i) => <i key={i} className={i === 0 ? "today" : d.getDay() === 0 || d.getDay() === 6 ? "we" : ""} />)}
      </div>
      <div className={`cols track-head ${lead ? "" : "nolead"}`} aria-hidden="true">
        {lead && <span />}<span />
        <div>
          <div className="weeks">
            {mondays.map((i, n) => (
              <span key={i} style={{ gridColumn: `${i + 1} / ${(mondays[n + 1] ?? DAYS) + 1}` }}>
                {days[i].toLocaleDateString("en-US", { month: "short", day: "numeric" })}
              </span>
            ))}
          </div>
          <div className="days">
            {days.map((d, i) => <span key={i} className={i === 0 ? "today" : ""} title={d.toDateString()}>{i === 0 ? d.getDate() : "SMTWTFS"[d.getDay()]}</span>)}
          </div>
        </div>
      </div>
    </>
  );
}

function dueLabel(due: string, state: DueState, today: string) {
  const overdue = datePart(due) < today;
  const text = overdue ? `overdue since ${fmtDay(due, today)}` : `due ${fmtWhen(due, today)}`;
  return state === "od" || state === "today" || state === "soon" ? <span className={state}>{text}</span> : text;
}

function join(parts: React.ReactNode[]) {
  const out: React.ReactNode[] = [];
  parts.filter(Boolean).forEach((p, i) => { if (out.length) out.push(<span key={`s${i}`}> · </span>); out.push(<span key={i}>{p}</span>); });
  return out;
}

const EVENT_WORDS = { done: "Done", skipped: "Skipped", missed: "Missed" };

/** The rule, when it was last done, and the last eight dates as dots. */
function RepeatHistory({ rule, today }: { rule: Repeat; today: string }) {
  const recent = rule.log.slice(-8);
  const lastDone = rule.log.findLast(e => e.kind === "done");
  return (
    <span className="repeat-history">
      <span>{describeRepeat(rule)}</span>
      <span>{lastDone ? `last done ${fmtDay(lastDone.at, today)}` : "not done yet"}</span>
      {recent.length > 0 && (
        <span className="dots" role="img" aria-label={recent.map(e => `${EVENT_WORDS[e.kind]}${e.on ? ` ${fmtShort(e.on)}` : ""}`).join(", ")}>
          {recent.map((e, n) => <i key={n} className={e.kind} title={`${EVENT_WORDS[e.kind]}${e.on ? ` · ${fmtShort(e.on)}` : ""}`} />)}
        </span>
      )}
    </span>
  );
}

export function TaskRowView({ id, depth, showProject }: { id: string; depth: number; showProject?: boolean }) {
  const app = useApp();
  const { model, store, selected, editing, persp, collapsed } = app;
  const t = model.tasks.get(id);
  const i = model.info.get(id);
  const rowRef = useRef<HTMLDivElement>(null);
  // Checking an action off: the circle pops and its tick draws in (the title's strike fades in through CSS).
  const wasDone = useRef(!!i?.done);
  useLayoutEffect(() => {
    if (i?.done && !wasDone.current) popCheck(rowRef.current);
    wasDone.current = !!i?.done;
  }, [i?.done]);
  const isSel = selected === id;
  // A line appearing under the title (checking off adds "done …") eases open, so the row grows instead of jumping;
  // one going away (un-checking) eases the row shorter again.
  const hadMeta = useRef<boolean | null>(null);
  const metaHeight = useRef(0);
  useLayoutEffect(() => {
    const row = rowRef.current;
    const line = row?.querySelector<HTMLElement>(":scope > .title > .meta");
    if (line && hadMeta.current === false) metaHeight.current = growIn(line);
    else if (row && !line && hadMeta.current && metaHeight.current) shrinkBy(row, metaHeight.current);
    // Measured only while it's still: mid-animation it isn't its full height yet.
    else if (line && !line.getAnimations().length) metaHeight.current = lineHeight(line);
    hadMeta.current = !!line;
  });
  // A row just added in place (N, or Enter to add the next) eases open, so the rows below slide down instead of jumping.
  useLayoutEffect(() => { if (app.fresh.has(id)) openRow(rowRef.current); }, []);
  useEffect(() => { if (isSel) rowRef.current?.scrollIntoView({ block: "nearest" }); }, [isSel]);
  if (!t || !i) return null;
  const d = t.data;

  const meta: React.ReactNode[] = [];
  if (i.isGroup) {
    const kids = childrenOf(model, id);
    const open = kids.filter(k => !model.info.get(k.id)?.done).length;
    meta.push(`${d.kind === "sequential" ? "Sequential" : "Parallel"} · ${open} of ${kids.length} remaining`);
  } else {
    const tagNames = d.tagIds.map(tid => model.tags.get(tid)?.data.name).filter(Boolean).join(", ");
    if (tagNames) meta.push(tagNames);
  }
  if (showProject || !isOutline(persp)) {
    meta.push(d.projectId ? model.projects.get(d.projectId)?.data.name ?? "" : "Inbox");
  }
  if (i.done && d.completedAt) meta.push(`done ${fmtShort(d.completedAt.slice(0, 10))}`);
  else {
    if (i.blocked && i.leaf) {
      const status = d.projectId ? model.projects.get(d.projectId)?.data.status : null;
      meta.push(status === "onhold" ? "project on hold" : "waiting on an earlier action");
    }
    if (i.deferred && i.effDefer) meta.push(`from ${fmtWhen(i.effDefer, model.today)}`);
    if (i.effDue) meta.push(dueLabel(i.effDue, i.dueState, model.today));
  }
  if (d.note.trim()) meta.push("note");

  const dim = !i.done && !i.available;
  const cls = ["row", "cols", isSel && "sel", i.done && "done", dim && "dim", i.isGroup && "group"].filter(Boolean).join(" ");
  const closed = collapsed.has(id);

  return (
    <div ref={rowRef} className={cls} style={{ ["--depth" as string]: depth }} role="row" aria-selected={isSel}
      aria-level={depth + 1} aria-expanded={i.isGroup ? !closed : undefined}
      onClick={() => app.select(id)} onDoubleClick={() => app.setEditing(id)}>
      <span className="lead" role="gridcell">
        {i.isGroup
          ? <button className={`chev ${closed ? "closed" : ""}`} aria-label={closed ? "Expand" : "Collapse"} onClick={e => {
            e.stopPropagation();
            app.toggleCollapsed(id);
            // Collapsing over the selection selects the group, so the selection never sits on a hidden row.
            if (!closed && selected && selected !== id && shownAncestor(model, selected, new Set([id])) === id) app.select(id, { open: false });
          }}><Icon.chevron /></button>
          : <span className="chev-space" />}
        <button className="check" role="checkbox" aria-checked={i.done} aria-label={`Complete ${d.title || "untitled action"}`}
          onClick={e => { e.stopPropagation(); app.complete(id); }} />
      </span>
      <span className="title" role="gridcell">
        {editing === id
          ? <TitleEditor id={id} initial={d.title} />
          : <b className={d.title ? "" : "untitled"}>{d.flagged && <span className="flag" title="Flagged" />}{d.title || "Untitled action"}
            {i.repeat && !i.done && <span className="repeats" title={describeRepeat(i.repeat)} aria-label={`Repeats: ${describeRepeat(i.repeat)}`}><Icon.repeat /></span>}</b>}
        {meta.length > 0 && <span className="meta">{join(meta)}</span>}
        {persp.kind === "repeating" && i.repeat && <RepeatHistory rule={i.repeat} today={model.today} />}
      </span>
      <Rail defer={i.done ? null : i.effDefer} due={i.done || !i.leaf ? null : i.effDue} dueState={i.dueState} blocked={i.blocked || !i.leaf || i.done} />
    </div>
  );
}

function TitleEditor({ id, initial }: { id: string; initial: string }) {
  const app = useApp();
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  // A layout effect: focused in the same commit, so typing right after a double-click lands here.
  useLayoutEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);

  function finish(how: "enter" | "blur" | "escape" | "tab" | "shift-tab") {
    if (done.current && how === "blur") return;
    const { store, model, fresh } = app;
    const title = how === "escape" ? initial : value.trim();
    const isFresh = fresh.has(id);
    if (!title && isFresh) {
      done.current = true;
      fresh.delete(id);
      store.setDeleted([id], true);
      app.setEditing(null);
      return;
    }
    if (title && title !== initial) store.update<TaskData>(id, { title });
    fresh.delete(id);
    if (how === "tab" || how === "shift-tab") {
      // Stay in this row after re-nesting it.
      const m = app.model;
      if (how === "tab") {
        // Nesting into a collapsed group opens it, so the row being edited stays on screen.
        const parent = indent(store, m, id) ? (store.records.get(id)?.data as TaskData | undefined)?.parentId : null;
        if (parent && app.collapsed.has(parent)) app.toggleCollapsed(parent);
      } else outdent(store, m, id);
      return;
    }
    done.current = true;
    // Enter saves and stops; Enter again, straight after, adds the next action below (App's keys).
    if (how === "enter" && title && isOutline(app.persp)) app.addNext.id = id;
    app.setEditing(null);
  }

  function onKey(e: KeyboardEvent<HTMLInputElement>) {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); finish("enter"); }
    else if (e.key === "Escape") { e.preventDefault(); finish("escape"); }
    else if (e.key === "Tab") { e.preventDefault(); if (value.trim()) app.store.update<TaskData>(id, { title: value.trim() }); finish(e.shiftKey ? "shift-tab" : "tab"); }
  }

  return <input ref={ref} className="edit" value={value} aria-label="Action title" placeholder="New action"
    onChange={e => setValue(e.target.value)} onKeyDown={onKey} onBlur={() => finish("blur")} onClick={e => e.stopPropagation()} />;
}

export function ProjectRowView({ id, review }: { id: string; review?: boolean }) {
  const app = useApp();
  const { model, store, selected } = app;
  const p = model.projects.get(id);
  const info = model.projectInfo.get(id);
  if (!p || !info) return null;
  const d = p.data;
  const folder = d.folderId ? model.folders.get(d.folderId)?.data.name : null;
  const status = { active: null, onhold: "On hold", done: "Completed", dropped: "Dropped" }[d.status];
  const meta = join([
    review && folder,
    status,
    `${info.remaining} remaining`,
    info.available > 0 && `${info.available} available`,
    review ? `last reviewed ${fmtDay(d.lastReviewed, model.today)}` : `next review ${fmtDay(info.nextReview, model.today)}`,
  ]);
  return (
    <div className={`row cols project ${selected === id ? "sel" : ""} ${d.status !== "active" ? "dim" : ""}`} role="row" aria-level={1}
      aria-selected={selected === id} onClick={() => app.select(id)} onDoubleClick={() => app.go({ kind: "project", id })}>
      <span className="lead" role="gridcell"><span className="pdot"><span className={`dot ${d.status}`} /></span></span>
      <span className="title" role="gridcell"><b>{d.flagged && <span className="flag" title="Flagged" />}{d.name || "Untitled project"}</b><span className="meta">{meta}</span></span>
      {review
        ? <span style={{ justifySelf: "end" }}><button className="act" onClick={e => { e.stopPropagation(); markReviewed(store, id, model.today); app.toast(`Marked “${d.name}” reviewed`); }}>Mark reviewed</button></span>
        : <Rail defer={d.defer} due={d.due} dueState={null} blocked={d.status !== "active"} />}
    </div>
  );
}

/** A goal in Review: where it stands, and a button to mark it reviewed. */
export function GoalRowView({ id }: { id: string }) {
  const app = useApp();
  const { model, store, selected } = app;
  const g = model.goals.get(id);
  const i = model.goalInfo.get(id);
  if (!g || !i) return null;
  const meta = join([goalStateText(i), `${i.activeProjects} active project${i.activeProjects === 1 ? "" : "s"}`, `last reviewed ${fmtDay(g.data.lastReviewed, model.today)}`]);
  return (
    <div className={`row cols project ${selected === id ? "sel" : ""}`} role="row" aria-level={1} aria-selected={selected === id}
      onClick={() => app.select(id, { open: false })} onDoubleClick={() => app.go({ kind: "goal", id })}>
      <span className="lead" role="gridcell"><span className="pdot"><span className={`gdot ${i.state}`} /></span></span>
      <span className="title" role="gridcell"><b>{g.data.name || "Untitled goal"}</b><span className="meta">{meta}</span></span>
      <span style={{ justifySelf: "end", display: "flex", gap: 6 }}>
        <button className="act" onClick={e => { e.stopPropagation(); app.go({ kind: "goal", id }); }}>Open</button>
        <button className="act" onClick={e => { e.stopPropagation(); markGoalReviewed(store, id, model.today); app.toast(`Marked “${g.data.name}” reviewed`); }}>Mark reviewed</button>
      </span>
    </div>
  );
}

function popCheck(row: HTMLElement | null) {
  const check = row?.querySelector<HTMLElement>(".check");
  if (!check || typeof check.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const easing = "cubic-bezier(.2, .8, .2, 1)";
  check.animate([{ transform: "scale(.82)" }, { transform: "scale(1.12)", offset: .5 }, { transform: "scale(1)" }], { duration: 320, easing });
  check.animate([{ opacity: 0, transform: "rotate(45deg) scale(.3)" }, { opacity: 1, transform: "rotate(45deg) scale(1)" }],
    { duration: 240, delay: 70, easing, fill: "backwards", pseudoElement: "::after" });
}

/** Opens a new row from nothing: it grows to its height while fading in. Clipped only while it grows. */
function openRow(row: HTMLElement | null) {
  if (!row || typeof row.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const h = row.getBoundingClientRect().height;
  const cs = getComputedStyle(row);
  const anim = row.animate([
    { height: "0px", paddingTop: "0px", paddingBottom: "0px", opacity: 0, overflow: "hidden" },
    { height: `${h}px`, paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom, opacity: 1, overflow: "hidden" },
  ], { duration: 180, easing: "cubic-bezier(.2, .8, .2, 1)" });
  // The row is selected as it's added; once it's full height, make sure all of it is on screen.
  anim.finished.then(() => row.scrollIntoView({ block: "nearest" }), () => {});
}

/** Eases a row down to its new height from `by` pixels taller (the line under its title that just went). */
function shrinkBy(row: HTMLElement, by: number) {
  if (typeof row.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const to = row.getBoundingClientRect().height;
  row.animate([{ height: `${to + by}px`, overflow: "hidden" }, { height: `${to}px`, overflow: "hidden" }],
    { duration: 200, easing: "cubic-bezier(.2, .8, .2, 1)" });
}

/** How much taller a line under the title makes its row: its height and the gap above it. */
const lineHeight = (el: HTMLElement) => el.getBoundingClientRect().height + (parseFloat(getComputedStyle(el).marginTop) || 0);

/** Eases a line under the title open from nothing; returns its full height (lineHeight), measured before it starts. */
function growIn(el: HTMLElement): number {
  const full = lineHeight(el);
  if (typeof el.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return full;
  const h = el.getBoundingClientRect().height;
  el.animate([{ height: "0px", marginTop: "0px", opacity: 0 }, { height: `${h}px`, marginTop: getComputedStyle(el).marginTop, opacity: 1 }],
    { duration: 200, easing: "cubic-bezier(.2, .8, .2, 1)" });
  return full;
}
