// Command palette (Ctrl/⌘K): find any command, project, tag or action by typing.
// Commands act on the current selection through the same ops as shortcuts and the inspector.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { VIEWS, isMac, useApp } from "./ctx.ts";
import type { Theme } from "./Sidebar.tsx";
import { rank } from "../fuzzy.ts";
import { addDays, fromDateStr } from "../dates.ts";
import { parseEntry } from "../entry.ts";
import { addFolder, addTag, addTask, indent, markReviewed, moveToProject, outdent } from "../ops.ts";
import { downloadBackup } from "./backupFile.ts";
import type { ProjectData, TaskData } from "../types.ts";
import type { Filter } from "../views.ts";

interface Command {
  id: string;
  group: string;
  label: string;
  keywords?: string;   // extra words to match ("delete" also finds "remove")
  detail?: string;     // shown muted beside the label, not matched (e.g. an action's project)
  hint?: string;       // keyboard shortcut, shown so people learn it
  run: () => void | "stay";
}

export type PalettePage = { kind: "root" } | { kind: "move"; taskId: string } | { kind: "tag"; taskId: string };
type Page = PalettePage;

export const paletteShortcut = isMac ? "⌘K" : "Ctrl K";

/** `start`: open straight on a page (P on an action opens "Move to project"); Escape then closes instead of going back. */
export function Palette({ onClose, theme, setTheme, signOut, signOutEverywhere, changePassword, start }: {
  onClose: () => void; theme: Theme; setTheme: (t: Theme) => void; signOut: () => void;
  signOutEverywhere: () => void; changePassword: () => void; start?: PalettePage;
}) {
  const app = useApp();
  const { model, store } = app;
  const [page, setPage] = useState<Page>(start ?? { kind: "root" });
  const direct = !!start && start.kind !== "root";
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<Element | null>(document.activeElement);

  useEffect(() => {
    inputRef.current?.focus();
    const back = returnFocus.current;
    return () => { if (back instanceof HTMLElement) back.focus(); };
  }, []);

  const commands = useMemo<Command[]>(() => {
    const q = query.trim();
    const out: Command[] = [];
    const add = (c: Command) => out.push(c);

    if (page.kind === "move") {
      const t = model.tasks.get(page.taskId);
      add({ id: "inbox", group: "Move to", label: "Inbox", run: () => { moveToProject(store, model, page.taskId, null); app.toast(`Moved “${t?.data.title}” to the inbox`); } });
      for (const p of model.projectOrder.filter(p => p.data.status === "active" || p.data.status === "onhold")) {
        const folder = p.data.folderId ? model.folders.get(p.data.folderId)?.data.name : null;
        add({ id: p.id, group: "Move to", label: p.data.name || "Untitled project", keywords: folder ?? "",
          run: () => { moveToProject(store, model, page.taskId, p.id); app.toast(`Moved “${t?.data.title}” to ${p.data.name}`); } });
      }
      return out;
    }

    if (page.kind === "tag") {
      const t = model.tasks.get(page.taskId);
      const has = new Set(t?.data.tagIds ?? []);
      for (const tag of [...model.tags.values()].sort((a, b) => a.data.order - b.data.order)) {
        add({ id: tag.id, group: "Tags", label: has.has(tag.id) ? `Remove ${tag.data.name}` : tag.data.name, keywords: tag.data.name,
          run: () => store.update<TaskData>(page.taskId, { tagIds: has.has(tag.id) ? [...has].filter(x => x !== tag.id) : [...has, tag.id] }) });
      }
      const exists = [...model.tags.values()].some(tag => tag.data.name.toLowerCase() === q.toLowerCase());
      if (q && !exists) {
        add({ id: "new-tag", group: "Tags", label: `Create tag “${q}”`, keywords: q,
          run: () => { const id = addTag(store, model, q); store.update<TaskData>(page.taskId, { tagIds: [...has, id] }); } });
      }
      return out;
    }

    // ---- root page ----
    const sel = app.selected;
    const task = sel ? model.tasks.get(sel) : undefined;
    const project = sel ? model.projects.get(sel) : undefined;

    if (task) {
      const d = task.data;
      const done = model.info.get(task.id)?.done;
      const name = d.title || "untitled action";
      const g = `“${name.length > 40 ? name.slice(0, 39) + "…" : name}”`;
      const nextMonday = addDays(model.today, ((8 - fromDateStr(model.today).getDay()) % 7) || 7);
      add({ id: "complete", group: g, label: done ? "Mark incomplete" : "Complete", keywords: "done check finish", hint: "Space", run: () => app.complete(task.id) });
      add({ id: "flag", group: g, label: d.flagged ? "Unflag" : "Flag", keywords: "star important", hint: "F", run: () => store.update<TaskData>(task.id, { flagged: !d.flagged }) });
      add({ id: "claude", group: g, label: d.chatUrl ? "Ask Claude again" : "Ask Claude to handle this", keywords: "ai chat agent help do", hint: "C", run: () => app.askClaude(task.id) });
      if (d.chatUrl) add({ id: "claude-open", group: g, label: "Open Claude chat", keywords: "ai chat link", run: () => { window.open(d.chatUrl!, "_blank", "noopener"); } });
      add({ id: "rename", group: g, label: "Rename", keywords: "edit title", hint: "Enter", run: () => app.setEditing(task.id) });
      add({ id: "due-today", group: g, label: "Due today", keywords: "deadline", run: () => store.update<TaskData>(task.id, { due: model.today }) });
      add({ id: "due-tomorrow", group: g, label: "Due tomorrow", keywords: "deadline", run: () => store.update<TaskData>(task.id, { due: addDays(model.today, 1) }) });
      if (d.due) add({ id: "due-clear", group: g, label: "Remove due date", keywords: "deadline clear", run: () => store.update<TaskData>(task.id, { due: null }) });
      add({ id: "defer-tomorrow", group: g, label: "Defer until tomorrow", keywords: "later snooze start", run: () => store.update<TaskData>(task.id, { defer: addDays(model.today, 1) }) });
      add({ id: "defer-week", group: g, label: "Defer until next week", keywords: "later snooze start monday", run: () => store.update<TaskData>(task.id, { defer: nextMonday }) });
      if (d.defer) add({ id: "defer-clear", group: g, label: "Remove defer date", keywords: "available now", run: () => store.update<TaskData>(task.id, { defer: null }) });
      add({ id: "move", group: g, label: "Move to project…", keywords: "file sort organise organize", run: () => { setPage({ kind: "move", taskId: task.id }); setQuery(""); return "stay"; } });
      add({ id: "tag", group: g, label: "Add or remove tag…", keywords: "context label", run: () => { setPage({ kind: "tag", taskId: task.id }); setQuery(""); return "stay"; } });
      if (app.persp.kind === "inbox" || app.persp.kind === "project") {
        add({ id: "indent", group: g, label: "Indent", keywords: "nest", hint: "Tab", run: () => { indent(store, model, task.id); } });
        add({ id: "outdent", group: g, label: "Outdent", keywords: "unnest", hint: "⇧Tab", run: () => { outdent(store, model, task.id); } });
      }
      add({ id: "delete", group: g, label: "Delete", keywords: "remove trash", hint: "Del", run: () => app.remove(task.id) });
    } else if (project) {
      const d = project.data;
      const g = `“${d.name || "Untitled project"}”`;
      add({ id: "open", group: g, label: "Open project", hint: "Enter", run: () => app.go({ kind: "project", id: project.id }) });
      add({ id: "reviewed", group: g, label: "Mark reviewed", run: () => { markReviewed(store, project.id, model.today); app.toast(`Marked “${d.name}” reviewed`); } });
      add({ id: "hold", group: g, label: d.status === "onhold" ? "Make active" : "Put on hold", keywords: "pause resume status",
        run: () => store.update<ProjectData>(project.id, { status: d.status === "onhold" ? "active" : "onhold" }) });
      if (d.status !== "done") add({ id: "pdone", group: g, label: "Complete project", keywords: "done finish status", run: () => store.update<ProjectData>(project.id, { status: "done", completedAt: new Date().toISOString() }) });
      add({ id: "pdelete", group: g, label: "Delete project", keywords: "remove trash", run: () => app.remove(project.id) });
    }

    // Create: with text, create exactly that; without, open the right place to type.
    const where = app.persp.kind === "project" ? model.projects.get(app.persp.id)?.data.name : "Inbox";
    if (q) {
      add({ id: "new-action", group: "Create", label: `New action “${q}”`, keywords: `${q} add task todo`, run: () => {
        const e = parseEntry(q, model);
        const tagIds = [...e.tagIds, ...e.newTags.map(n => addTag(store, app.model, n))];
        const projectId = e.projectId ?? (app.persp.kind === "project" ? app.persp.id : null);
        const id = addTask(store, app.model, { title: e.title || q, tagIds, projectId, due: e.due, defer: e.defer, flagged: e.flagged, repeat: e.repeat });
        app.select(id, { open: false });
        app.toast(`Added to ${projectId ? model.projects.get(projectId)?.data.name : "Inbox"}`);
      } });
      add({ id: "new-project", group: "Create", label: `New project “${q}”`, keywords: q, run: () => app.newProject(q) });
      add({ id: "new-tag", group: "Create", label: `New tag “${q}”`, keywords: q, run: () => app.go({ kind: "tag", id: addTag(store, model, q) }) });
    } else {
      add({ id: "new-action", group: "Create", label: `New action in ${where}`, keywords: "add task todo", hint: "N", run: () => app.focusEntry() });
      add({ id: "new-project", group: "Create", label: "New project", hint: "P", run: () => app.newProject() });
      add({ id: "new-folder", group: "Create", label: "New folder", run: () => app.go({ kind: "folder", id: addFolder(store, model, "New folder") }) });
      add({ id: "new-goal", group: "Create", label: "New goal", keywords: "objective aim horizon", hint: "G", run: () => app.newGoal() });
    }

    const goKeywords: Record<string, string> = { Forecast: "today calendar due", Review: "weekly" };
    for (const v of VIEWS) add({ id: `go-${v.p.kind}`, group: "Go to", label: v.label, keywords: goKeywords[v.label], hint: v.key, run: () => app.go(v.p) });
    if (q) {
      for (const p of model.projectOrder) {
        const folder = p.data.folderId ? model.folders.get(p.data.folderId)?.data.name : null;
        add({ id: `p:${p.id}`, group: "Projects", label: p.data.name || "Untitled project", keywords: folder ?? "", run: () => app.go({ kind: "project", id: p.id }) });
      }
      for (const f of model.folders.values()) add({ id: `f:${f.id}`, group: "Folders", label: f.data.name, run: () => app.go({ kind: "folder", id: f.id }) });
      for (const t of model.tags.values()) add({ id: `t:${t.id}`, group: "Tags", label: t.data.name, keywords: `@${t.data.name}`, run: () => app.go({ kind: "tag", id: t.id }) });
      if (q.length >= 2) {
        for (const t of model.tasks.values()) {
          if (model.info.get(t.id)?.done || !t.data.title) continue;
          add({ id: `a:${t.id}`, group: "Actions", label: t.data.title, detail: t.data.projectId ? model.projects.get(t.data.projectId)?.data.name : "Inbox", run: () => {
            app.go(t.data.projectId ? { kind: "project", id: t.data.projectId } : { kind: "inbox" });
            setTimeout(() => app.select(t.id, { open: false }));
          } });
        }
      }
    }

    const view = ["Available", "Recent", "Remaining", "All"] as const;
    for (const v of view) {
      const f = v.toLowerCase() as Filter;
      if (app.filter !== f) add({ id: `show-${f}`, group: "View", label: `Show ${v.toLowerCase()} actions`, keywords: "filter", run: () => app.setFilter(f) });
    }
    add({ id: "sync", group: "App", label: "Sync now", keywords: "refresh upload", run: () => { store.sync(); } });
    for (const t of ["light", "dark", "system"] as const) {
      if (theme !== t) add({ id: `theme-${t}`, group: "App", label: t === "system" ? "Match system appearance" : `Switch to ${t} mode`, keywords: "theme appearance colour color", run: () => setTheme(t) });
    }
    add({ id: "export", group: "App", label: "Export backup", keywords: "download save json", run: () => downloadBackup(store, model.today) });
    add({ id: "password", group: "App", label: "Change password", keywords: "account security", run: () => changePassword() });
    add({ id: "signout-all", group: "App", label: "Sign out everywhere", keywords: "log out logout all devices sessions security", run: () => signOutEverywhere() });
    add({ id: "signout", group: "App", label: "Sign out", keywords: "log out logout", run: () => signOut() });
    return out;
  }, [page, query, model, store, app, theme, setTheme, signOut, signOutEverywhere, changePassword]);

  // Rank by relevance, then group, ordering groups by their best match.
  const shown = useMemo(() => {
    const q = query.trim();
    const ranked = q ? rank(q, commands, c => `${c.label} ${c.keywords ?? ""}`) : commands;
    const capped: Command[] = [];
    const perGroup = new Map<string, number>();
    for (const c of ranked) {
      const n = perGroup.get(c.group) ?? 0;
      if (n >= (c.group === "Actions" ? 6 : 12)) continue;
      perGroup.set(c.group, n + 1);
      capped.push(c);
    }
    const order: string[] = [];
    for (const c of capped) if (!order.includes(c.group)) order.push(c.group);
    // Create options keep their fixed order (action, project, tag) rather than ranking against each other.
    const fixed = (g: string, list: Command[]) => g === "Create" ? list.sort((a, b) => commands.indexOf(a) - commands.indexOf(b)) : list;
    return order.flatMap(g => fixed(g, capped.filter(c => c.group === g)));
  }, [commands, query]);

  useEffect(() => setActive(0), [query, page]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  function run(c: Command | undefined) {
    if (!c) return;
    if (c.run() !== "stay") onClose();
  }

  function onKey(e: KeyboardEvent<HTMLInputElement>) {
    e.stopPropagation();
    if (e.key === "ArrowDown" || (e.key === "n" && e.ctrlKey)) { e.preventDefault(); setActive(i => Math.min(shown.length - 1, i + 1)); }
    else if (e.key === "ArrowUp" || (e.key === "p" && e.ctrlKey)) { e.preventDefault(); setActive(i => Math.max(0, i - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); run(shown[active]); }
    else if (e.key === "Escape") { e.preventDefault(); if (page.kind !== "root" && !direct) { setPage({ kind: "root" }); setQuery(""); } else onClose(); }
    else if (e.key === "Backspace" && !query && page.kind !== "root" && !direct) { e.preventDefault(); setPage({ kind: "root" }); }
  }

  const placeholder = page.kind === "move" ? "Move to which project?" : page.kind === "tag" ? "Find or create a tag" : "Type a command, or search projects, tags and actions";
  let lastGroup = "";
  return (
    <div className="palette-scrim" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Command palette">
        <div className="palette-input">
          {page.kind !== "root" && <span className="crumb">{page.kind === "move" ? "Move" : "Tags"}</span>}
          <input ref={inputRef} role="combobox" aria-expanded="true" aria-controls="palette-list" aria-autocomplete="list"
            aria-activedescendant={shown[active] ? `pal-${active}` : undefined} aria-label="Command"
            value={query} placeholder={placeholder} onChange={e => setQuery(e.target.value)} onKeyDown={onKey} />
          <kbd>Esc</kbd>
        </div>
        <div className="palette-list" id="palette-list" role="listbox" ref={listRef} aria-label="Commands">
          {shown.length === 0 && <div className="palette-empty">No matches. Try fewer letters, or Esc to close.</div>}
          {shown.map((c, i) => {
            const header = c.group !== lastGroup ? <div key={`g:${c.group}`} className="palette-group" role="presentation">{c.group}</div> : null;
            lastGroup = c.group;
            return [header,
              <div key={c.group + c.id} id={`pal-${i}`} data-index={i} role="option" aria-selected={i === active}
                className={`palette-item ${i === active ? "active" : ""}`}
                onMouseMove={() => setActive(i)} onClick={() => run(c)}>
                <span>{c.label}</span>
                {(c.detail || c.hint) && <span className="palette-aside">{c.detail && <em>{c.detail}</em>}{c.hint && <kbd>{c.hint}</kbd>}</span>}
              </div>];
          })}
        </div>
      </div>
    </div>
  );
}
