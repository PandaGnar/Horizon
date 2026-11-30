import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { altLabel, useApp } from "./ctx.ts";
import { Icon } from "./icons.tsx";
import { addTag, advanceRepeat, linkProject, moveProjectToFolder, moveToProject, markReviewed, setRepeat, setTaskDates } from "../ops.ts";
import { GoalOptions } from "./GoalsView.tsx";
import { describeRepeat } from "../recur.ts";
import { remainingWithTag } from "../views.ts";
import { datePart, dayDiff, fmtDay, fmtShort, fmtWhen, fromDateStr, parseDateText, timePart, todayStr } from "../dates.ts";
import type { FolderData, ProjectData, ProjectStatus, Repeat, RepeatRule, RepeatUnit, TagData, TaskData } from "../types.ts";

/** Text input that keeps its own draft while focused, so store round-trips never move the caret. */
function useDraft(value: string, commit: (v: string) => void) {
  const [draft, setDraft] = useState(value);
  const focused = useRef(false);
  useEffect(() => { if (!focused.current) setDraft(value); }, [value]);
  return {
    value: draft,
    onChange: (e: { target: { value: string } }) => { setDraft(e.target.value); commit(e.target.value); },
    onFocus: () => { focused.current = true; },
    onBlur: () => { focused.current = false; },
  };
}

function Field({ label, children, htmlFor }: { label: string; children: ReactNode; htmlFor?: string }) {
  return <div className="field"><label htmlFor={htmlFor}>{label}</label>{children}</div>;
}

function DateField({ id, label, value, onChange, defaultTime, kind }: {
  id: string; label: string; value: string | null; onChange: (v: string | null) => void; defaultTime?: string; kind: "due" | "defer";
}) {
  const { model } = useApp();
  const date = value ? datePart(value) : "";
  const time = value ? timePart(value) ?? "" : "";
  const set = (d: string, t: string) => onChange(d ? (t ? `${d}T${t}` : d) : null);
  // A new due date is at 5 PM (local) unless it already has a time; a defer date has no time unless one is set.
  const setDate = (d: string) => set(d, time || (kind === "due" ? "17:00" : ""));
  // Typed text (anything quick entry takes, or "+1 day", "Nov 13"), set on Enter or on leaving the field.
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cancelled = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  const rel = (d: string) => {
    const n = dayDiff(model.today, d);
    return n === 0 ? "today" : n === 1 ? "tomorrow" : n === -1 ? "yesterday" : n > 0 ? `in ${n} days` : `${-n} days ago`;
  };
  const commit = () => {
    const text = draft?.trim();
    setDraft(null);
    if (draft === null || cancelled.current) { cancelled.current = false; return; }
    if (!text) { setError(null); if (value) onChange(null); return; }
    const d = parseDateText(text, model.today);
    if (!d) { setError(`“${text}” isn't a date. Try tom, fri, +1 day, 12/6 or Nov 13.`); return; }
    setError(null);
    if (d !== date) setDate(d);
  };
  const typed = draft?.trim() ? parseDateText(draft, model.today) : null;
  let hint: ReactNode = null;
  if (error) hint = <div className="datehint err" role="alert">{error}</div>;
  else if (typed) hint = <div className="datehint">{fmtFull(typed).replace(/, \d{4}$/, "")} ({rel(typed)})</div>;
  else if (value && draft === null) {
    const n = dayDiff(model.today, date);
    const cls = kind !== "due" ? "" : n < 0 ? "od" : n === 0 ? "today" : n <= 3 ? "soon" : "";
    hint = <div className={`datehint ${cls}`}>{rel(date)}</div>;
  }
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="datefield">
        <input id={id} type="text" value={draft ?? (date ? fmtFull(date) : "")} aria-label={`${label} date`}
          placeholder="tom, fri, +1 day, 12/6" autoComplete="off" spellCheck={false}
          onFocus={e => e.target.select()}
          onChange={e => { setDraft(e.target.value); setError(null); }}
          onKeyDown={e => {
            if (e.key === "Enter") { e.preventDefault(); commit(); }
            // Esc puts back what was there (the app then takes the focus back to the list).
            else if (e.key === "Escape") { cancelled.current = draft !== null; setDraft(null); setError(null); }
          }}
          onBlur={commit} />
        <span className="cal">
          <button type="button" aria-label={`${label} calendar`} title="Pick from a calendar"
            onClick={() => { try { picker.current?.showPicker(); } catch { picker.current?.focus(); } }}><Icon.forecast /></button>
          <input ref={picker} type="date" tabIndex={-1} aria-hidden="true" value={date} onChange={e => setDate(e.target.value)} />
        </span>
        <input type="time" value={time} onChange={e => set(date || todayStr(), e.target.value)} aria-label={`${label} time`} placeholder={defaultTime} />
        {value && <button className="clear" onClick={() => onChange(null)} aria-label={`Clear ${label.toLowerCase()}`} title="Clear">×</button>}
      </div>
      {hint}
    </div>
  );
}

/** "Thu, Nov 5, 2026": the date as it reads in a date field. */
const fmtFull = (d: string) =>
  fromDateStr(d).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric" });

function Toggle({ label, on, onChange }: { label: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="field">
      <div className="togglerow" role="switch" aria-checked={on} tabIndex={0} onClick={() => onChange(!on)}
        onKeyDown={e => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); onChange(!on); } }}>
        {label}<span className={`switch ${on ? "on" : ""}`} />
      </div>
    </div>
  );
}

function TagEditor({ taskId, tagIds }: { taskId: string; tagIds: string[] }) {
  const { model, store } = useApp();
  const [text, setText] = useState("");
  const set = (ids: string[]) => store.update<TaskData>(taskId, { tagIds: ids });
  function add() {
    const name = text.trim().replace(/^@/, "");
    if (!name) return;
    const id = addTag(store, model, name);
    if (!tagIds.includes(id)) set([...tagIds, id]);
    setText("");
  }
  const all = [...model.tags.values()].sort((a, b) => a.data.order - b.data.order);
  return (
    <div className="chips" onClick={e => (e.currentTarget.querySelector("input") as HTMLInputElement)?.focus()}>
      {tagIds.map(id => model.tags.get(id)).filter(Boolean).map(t => (
        <span key={t!.id} className="chip">{t!.data.name}<button aria-label={`Remove ${t!.data.name}`} onClick={() => set(tagIds.filter(x => x !== t!.id))}>×</button></span>
      ))}
      <input list="tag-names" value={text} placeholder={tagIds.length ? "" : "Add a tag"} aria-label="Add a tag"
        onChange={e => setText(e.target.value)}
        onKeyDown={e => {
          if (e.key === "Enter" || e.key === ",") { e.preventDefault(); add(); }
          if (e.key === "Backspace" && !text && tagIds.length) set(tagIds.slice(0, -1));
        }}
        onBlur={add} />
      <datalist id="tag-names">{all.filter(t => !tagIds.includes(t.id)).map(t => <option key={t.id} value={t.data.name} />)}</datalist>
    </div>
  );
}

function ProjectPicker({ value, onChange }: { value: string | null; onChange: (v: string | null) => void }) {
  const { model } = useApp();
  const loose = model.projectOrder.filter(p => !p.data.folderId || !model.folders.has(p.data.folderId));
  const folders = [...model.folders.values()].sort((a, b) => a.data.order - b.data.order);
  const opt = (p: typeof loose[number]) => <option key={p.id} value={p.id}>{p.data.name || "Untitled project"}{p.data.status !== "active" ? ` (${p.data.status === "onhold" ? "on hold" : p.data.status})` : ""}</option>;
  return (
    <select id="insp-project" value={value ?? ""} onChange={e => onChange(e.target.value || null)}>
      <option value="">Inbox</option>
      {loose.map(opt)}
      {folders.map(f => (
        <optgroup key={f.id} label={f.data.name}>{model.projectOrder.filter(p => p.data.folderId === f.id).map(opt)}</optgroup>
      ))}
    </select>
  );
}

function TaskInspector({ id }: { id: string }) {
  const app = useApp();
  const { model, store } = app;
  const t = model.tasks.get(id)!;
  const i = model.info.get(id)!;
  const d = t.data;
  const up = (patch: Partial<TaskData>) => store.update<TaskData>(id, patch);
  const title = useDraft(d.title, v => up({ title: v }));
  const note = useDraft(d.note, v => up({ note: v }));
  const parent = d.parentId ? model.tasks.get(d.parentId) : null;
  const where = [d.projectId ? model.projects.get(d.projectId)?.data.name : "Inbox", parent?.data.title].filter(Boolean).join(" › ");

  let status = "Available";
  if (i.done) status = `Completed ${d.completedAt ? fmtShort(d.completedAt.slice(0, 10)) : ""}`;
  else if (i.blocked) status = "Waiting on an earlier action or an on-hold project";
  else if (i.deferred) status = `Deferred until ${fmtWhen(i.effDefer!, model.today)}`;
  else if (i.isGroup && !i.available) status = "Nothing inside is available yet";

  return (
    <>
      <textarea className="title" rows={1} aria-label="Title" placeholder="Untitled action" {...title} />
      <div className="where">{where}</div>
      <div className="status">
        <button className="btn" onClick={() => app.complete(id)}>{i.done ? "Mark incomplete" : "Complete"}</button>
        <span>{status}</span>
      </div>
      <Field label="Project" htmlFor="insp-project"><ProjectPicker value={d.projectId} onChange={p => moveToProject(store, model, id, p)} /></Field>
      <div className="field"><label>Tags</label><TagEditor taskId={id} tagIds={d.tagIds} /></div>
      <DateField id="insp-defer" label="Defer until" kind="defer" value={d.defer} onChange={v => setTaskDates(store, model, id, { defer: v })} />
      <DateField id="insp-due" label="Due" kind="due" value={d.due} onChange={v => setTaskDates(store, model, id, { due: v })} />
      {i.effDue && i.effDue !== d.due && <div className="datehint" style={{ marginTop: -6, marginBottom: 12 }}>Due {fmtWhen(i.effDue, model.today)} through its project or group</div>}
      <Toggle label="Flagged" on={d.flagged} onChange={v => up({ flagged: v })} />
      {i.isGroup
        ? d.repeat && <div className="datehint" style={{ marginTop: -6, marginBottom: 12 }}>Its repeat is paused while it has actions inside</div>
        : !i.done && <RepeatEditor id={id} rule={d.repeat} />}
      {i.isGroup && (
        <Field label="Actions inside" htmlFor="insp-kind">
          <select id="insp-kind" value={d.kind} onChange={e => up({ kind: e.target.value as TaskData["kind"] })}>
            <option value="parallel">Parallel: all available at once</option>
            <option value="sequential">Sequential: one at a time, in order</option>
          </select>
        </Field>
      )}
      <Field label="Note" htmlFor="insp-note"><textarea id="insp-note" className="note" placeholder="Details, links, phone numbers…" {...note} /></Field>
      <div className="field claude">
        <label>Claude</label>
        <div className="claude-row">
          {d.chatUrl && <a href={d.chatUrl} target="_blank" rel="noopener noreferrer">Open chat</a>}
          <button className="btn" onClick={() => app.askClaude(id)} title="Start a Claude chat that tries to handle this action (C)">
            {d.chatUrl ? "Ask again" : "Ask Claude"}
          </button>
        </div>
      </div>
      <div className="foot">
        <span>Added {fmtShort(d.createdAt.slice(0, 10))}</span>
        <button className="btn danger" onClick={() => app.remove(id)}>Delete</button>
      </div>
    </>
  );
}

const UNITS: RepeatUnit[] = ["day", "week", "month", "year"];
const DAY_LETTERS = ["S", "M", "T", "W", "T", "F", "S"];
const DAY_FULL = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Days of the week as toggle buttons; `implied` shows a day as on while none are picked (a weekly schedule's own day). */
function DayPicker({ label, days, implied, onChange }: { label: string; days: number[]; implied?: number; onChange: (days: number[]) => void }) {
  const on = (d: number) => days.length ? days.includes(d) : d === implied;
  const toggle = (d: number) => {
    const base = days.length ? days : implied !== undefined ? [implied] : [];
    const next = base.includes(d) ? base.filter(x => x !== d) : [...base, d].sort((a, b) => a - b);
    onChange(implied !== undefined && !next.length ? base : next); // a weekly schedule keeps at least one day
  };
  return (
    <div className="daypick" role="group" aria-label={label}>
      {DAY_LETTERS.map((l, d) => (
        <button key={d} type="button" aria-pressed={on(d)} aria-label={DAY_FULL[d]} title={DAY_FULL[d]} onClick={() => toggle(d)}>{l}</button>
      ))}
    </div>
  );
}

function RepeatEditor({ id, rule }: { id: string; rule: Repeat | null }) {
  const app = useApp();
  const { model, store } = app;
  const set = (r: RepeatRule | null) => setRepeat(store, model, id, r);
  const current: RepeatRule = rule ?? { from: "schedule", every: 1, unit: "week", days: [], monthBy: "date" };
  // Picked days mean "falls on" for a weekly schedule and "only on" otherwise, so a change of meaning clears them.
  const change = (patch: Partial<RepeatRule>) => {
    const next = { ...current, ...patch };
    const fallsOn = (r: RepeatRule) => r.from === "schedule" && r.unit === "week";
    if (fallsOn(next) !== fallsOn(current)) next.days = [];
    set(next);
  };
  const anchor = rule?.anchor ? fromDateStr(rule.anchor) : null;
  const plural = current.every !== 1;
  const weekly = rule?.from === "schedule" && rule.unit === "week";
  return (
    <div className="field repeat">
      <label htmlFor="insp-repeat">Repeat</label>
      <select id="insp-repeat" value={rule ? rule.from : "none"}
        onChange={e => e.target.value === "none" ? set(null) : change({ from: e.target.value as RepeatRule["from"] })}>
        <option value="none">Doesn't repeat</option>
        <option value="schedule">On a schedule</option>
        {/* Yearly actions always fall on their date (see onItsDate in ops.ts). */}
        <option value="completion" disabled={current.unit === "year"}>Again after it's done</option>
      </select>
      {rule && (
        <div className="repeat-body">
          <div className="every">
            <span>{rule.from === "completion" ? "After" : "Every"}</span>
            <input type="number" min={1} max={999} value={rule.every} aria-label="How many"
              onChange={e => change({ every: Math.max(1, Math.min(999, Math.floor(Number(e.target.value)) || 1)) })} />
            <select aria-label="Unit" value={rule.unit} onChange={e => change({ unit: e.target.value as RepeatUnit })}>
              {UNITS.map(u => <option key={u} value={u}>{plural ? `${u}s` : u}</option>)}
            </select>
          </div>
          {weekly && (
            <div className="sub-field"><span>On</span><DayPicker label="Days of the week" days={rule.days} implied={anchor?.getDay()} onChange={days => change({ days })} /></div>
          )}
          {rule.from === "schedule" && rule.unit === "month" && anchor && (
            <div className="sub-field"><span>On</span>
              <select aria-label="Day of the month" value={rule.monthBy} onChange={e => change({ monthBy: e.target.value as RepeatRule["monthBy"] })}>
                <option value="date">{describeRepeat({ ...rule, monthBy: "date", days: [] }).replace(/^.* on /, "")}</option>
                <option value="weekday">{describeRepeat({ ...rule, monthBy: "weekday", days: [] }).replace(/^.* on /, "")}</option>
              </select>
            </div>
          )}
          {!weekly && (
            <div className="sub-field"><span>Only on</span><DayPicker label="Allowed days" days={rule.days} onChange={days => change({ days })} /></div>
          )}
          <div className="repeat-foot">
            <span>{describeRepeat(rule)}</span>
            <button className="btn" onClick={() => {
              const next = advanceRepeat(store, model, id, "skipped");
              if (next) app.toast(`Skipped. Next: ${fmtDay(next, model.today)}`);
            }}>Skip this one</button>
          </div>
        </div>
      )}
    </div>
  );
}

function ProjectInspector({ id }: { id: string }) {
  const app = useApp();
  const { model, store } = app;
  const p = model.projects.get(id)!;
  const info = model.projectInfo.get(id)!;
  const d = p.data;
  const up = (patch: Partial<ProjectData>) => store.update<ProjectData>(id, patch);
  const name = useDraft(d.name, v => up({ name: v }));
  const note = useDraft(d.note, v => up({ note: v }));
  const folders = [...model.folders.values()].sort((a, b) => a.data.order - b.data.order);
  const weeks = d.reviewEvery % 7 === 0;
  return (
    <>
      <textarea className="title" rows={1} aria-label="Project name" placeholder="Untitled project" {...name} />
      <div className="where">{info.remaining} remaining · {info.available} available</div>
      <ReviewBox next={info.nextReview} today={model.today} due={info.reviewDue}
        onReviewed={() => { markReviewed(store, id, model.today); app.toast("Marked reviewed"); }} />
      <Field label="Goal" htmlFor="insp-goal">
        <select id="insp-goal" value={d.goalId ?? ""} onChange={e => linkProject(store, model, id, e.target.value || null)}>
          <option value="">No goal</option>
          <GoalOptions model={model} />
        </select>
      </Field>
      <Field label="Folder" htmlFor="insp-folder">
        <select id="insp-folder" value={d.folderId ?? ""} onChange={e => moveProjectToFolder(store, model, id, e.target.value || null)}>
          <option value="">No folder</option>
          {folders.map(f => <option key={f.id} value={f.id}>{f.data.name}</option>)}
        </select>
      </Field>
      <div className="pair">
        <Field label="Type" htmlFor="insp-ptype">
          <select id="insp-ptype" value={d.kind} onChange={e => up({ kind: e.target.value as ProjectData["kind"] })}>
            <option value="parallel">Parallel</option>
            <option value="sequential">Sequential</option>
            <option value="single">Single actions</option>
          </select>
        </Field>
        <Field label="Status" htmlFor="insp-pstatus">
          <select id="insp-pstatus" value={d.status} onChange={e => {
            const status = e.target.value as ProjectStatus;
            up({ status, completedAt: status === "done" ? new Date().toISOString() : null });
          }}>
            <option value="active">Active</option>
            <option value="onhold">On hold</option>
            <option value="done">Completed</option>
            <option value="dropped">Dropped</option>
          </select>
        </Field>
      </div>
      <DateField id="insp-pdefer" label="Defer until" kind="defer" value={d.defer} onChange={v => up({ defer: v })} />
      <DateField id="insp-pdue" label="Due" kind="due" value={d.due} onChange={v => up({ due: v })} />
      <Toggle label="Flagged" on={d.flagged} onChange={v => up({ flagged: v })} />
      <Field label="Review every" htmlFor="insp-review">
        <div className="pair">
          <input id="insp-review" type="number" min={1} max={365} value={weeks ? d.reviewEvery / 7 : d.reviewEvery}
            onChange={e => { const n = Math.max(1, Math.min(365, Number(e.target.value) || 1)); up({ reviewEvery: weeks ? n * 7 : n }); }} />
          <select aria-label="Review unit" value={weeks ? "w" : "d"} onChange={e => up({ reviewEvery: e.target.value === "w" ? Math.max(1, Math.round(d.reviewEvery / 7)) * 7 : d.reviewEvery + (weeks ? 1 : 0) })}>
            <option value="d">days</option>
            <option value="w">weeks</option>
          </select>
        </div>
      </Field>
      <Field label="Note" htmlFor="insp-pnote"><textarea id="insp-pnote" className="note" placeholder="What does done look like?" {...note} /></Field>
      <div className="foot">
        <button className="btn" onClick={() => app.go({ kind: "project", id })}>Open project</button>
        <button className="btn danger" onClick={() => app.remove(id)}>Delete project</button>
      </div>
    </>
  );
}

function SimpleInspector({ id, kind }: { id: string; kind: "folder" | "tag" }) {
  const app = useApp();
  const { model, store } = app;
  const rec = kind === "folder" ? model.folders.get(id)! : model.tags.get(id)!;
  const name = useDraft(rec.data.name, v => store.update<FolderData | TagData>(id, { name: v }));
  const count = kind === "folder"
    ? `${model.projectOrder.filter(p => p.data.folderId === id).length} projects`
    : `${remainingWithTag(model, id)} remaining actions`;
  return (
    <>
      <textarea className="title" rows={1} aria-label="Name" {...name} />
      <div className="where">{kind === "folder" ? "Folder" : "Tag"} · {count}</div>
      <div className="foot">
        <span />
        <button className="btn danger" onClick={() => app.remove(id)}>{kind === "folder" ? "Delete folder and its projects" : "Delete tag"}</button>
      </div>
    </>
  );
}

/** Label on top, then the date and how far away it is, with the action beside them. */
function ReviewBox({ next, today, due, onReviewed }: { next: string; today: string; due: boolean; onReviewed: () => void }) {
  const n = dayDiff(today, next);
  const rel = n === 0 ? "today" : n === 1 ? "tomorrow" : n > 0 ? `in ${n} days` : n === -1 ? "1 day overdue" : `${-n} days overdue`;
  const date = fromDateStr(next).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  return (
    <section className={`reviewbox ${due ? "due" : ""}`} aria-labelledby="insp-next-review">
      <div>
        <h3 id="insp-next-review">Next review</h3>
        <p><strong>{date}</strong> <span>{rel}</span></p>
      </div>
      <button className="btn" onClick={onReviewed}>Mark reviewed</button>
    </section>
  );
}

/** "↑ ↓ or J K" as a box per key, with "or" and "/" as plain text between them; wraps between boxes, never inside one. */
function KeyCombo({ keys }: { keys: string }) {
  return (
    <span className="combo">
      {keys.split(/ (or|\/) /).map((part, i) => i % 2
        ? <span key={i} className="sep">{part}</span>
        : <span key={i} className="alt">{part.split(" ").map((key, j) => <kbd key={j}>{key}</kbd>)}</span>)}
    </span>
  );
}

function Help() {
  const keys: [string, string][] = [
    ["N", "New action (after the selected one)"], ["P", "New project (with an action selected: move it to a project)"], ["G", "New goal"], ["1–6", "Inbox, Forecast, Flagged, Review, Repeating, Goals"], ["↑ ↓ or J K", "Move selection"],
    ["← or H", "Collapse group / go to parent"], ["→ or L", "Expand group / go to first action in it"], ["⇧← ⇧→", "Collapse / expand all"],
    ["Space", "Complete"], ["Enter or E", "Edit title (Enter saves; Enter again: next action)"], ["Tab / ⇧Tab", "Indent / outdent"],
    [`${altLabel} ↑ ↓ or ${altLabel} J K`, "Move up / down within its group (on a goal's page, the goal)"],
    ["T", "Add or remove tags"], ["D", "Set the due date"], ["R", "Set the repeat"], ["F", "Flag"],
    ["Delete", "Delete (undoable)"], ["Esc", "Deselect (in a details field: back to the list)"],
  ];
  return (
    <div className="help">
      <h2>Nothing selected</h2>
      Select an action or project to see and edit its details.
      <div className="keys">{keys.map(([k, v]) => <Fragment key={k}><KeyCombo keys={k} /><span>{v}</span></Fragment>)}</div>
      <div className="syntax">
        Quick entry understands:
        <ul>
          <li><code>@phone</code> tag</li>
          <li><code>!fri</code> <code>!11/13</code> <code>!3d</code> due date</li>
          <li><code>^mon</code> defer until</li>
          <li><code>*</code> flag, <code>#kitchen</code> project</li>
          <li><code>~weekly</code> <code>~mon,thu</code> <code>~2w</code> repeat; <code>~+3d</code> 3 days after done</li>
        </ul>
      </div>
    </div>
  );
}

export function Inspector() {
  const app = useApp();
  const { model, selected, persp } = app;
  const target = selected ?? (persp.kind === "project" || persp.kind === "folder" || persp.kind === "tag" ? persp.id : null);
  let body: ReactNode;
  if (target && model.tasks.has(target)) body = <TaskInspector key={target} id={target} />;
  else if (target && model.projects.has(target)) body = <ProjectInspector key={target} id={target} />;
  else if (target && model.folders.has(target)) body = <SimpleInspector key={target} id={target} kind="folder" />;
  else if (target && model.tags.has(target)) body = <SimpleInspector key={target} id={target} kind="tag" />;
  else body = <Help />;
  const ref = useRef<HTMLElement>(null);
  useSlideIn(ref, target ?? "help");
  return (
    <aside className="insp" aria-label="Details" ref={ref}>
      <button className="btn insp-back" onClick={app.closeInspector}><Icon.back /> Back</button>
      {body}
    </aside>
  );
}

/**
 * When the panel switches to another item, its new content slides in from the left. A screen change does this
 * (and slides the old content out) as a view transition instead, so this stands aside while one is running.
 */
function useSlideIn(ref: React.RefObject<HTMLElement | null>, key: string) {
  const last = useRef(key);
  useLayoutEffect(() => {
    if (last.current === key) return;
    last.current = key;
    const el = ref.current;
    if (!el || typeof el.animate !== "function" || document.documentElement.dataset.vt?.includes("insp")
      || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    for (const child of el.children) {
      if (child.classList.contains("insp-back")) continue;
      child.animate([{ opacity: 0, transform: "translateX(-18px)" }, { opacity: 1, transform: "none" }],
        { duration: 240, easing: "cubic-bezier(.2, .8, .2, 1)" });
    }
  }, [ref, key]);
}
