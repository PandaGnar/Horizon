import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { Store } from "../store.ts";
import { buildModel } from "../model.ts";
import { goalReviewRows } from "../views.ts";
import { newGoal as createGoal, stepGoal } from "./GoalsView.tsx";
import { outlineRows, flaggedRows, tagRows, forecastRows, reviewRows, folderRows, repeatingRows, parentRow, firstChildRow, shownAncestor, groupsUnder, type Filter, type Row } from "../views.ts";
import { toggleComplete, deleteItems, restoreItems, indent, outdent, move, addProject, addTask, markReviewed, markGoalReviewed } from "../ops.ts";
import type { TaskData } from "../types.ts";
import { fmtWhen } from "../dates.ts";
import { AppCtx, VIEWS, isOutline, samePersp, usePref, type AppApi, type Perspective } from "./ctx.ts";
import { Sidebar, type Theme } from "./Sidebar.tsx";
import { useGrowingTextBoxes } from "./motion.ts";
import { MainView } from "./MainView.tsx";
import { Inspector } from "./Inspector.tsx";
import { Icon } from "./icons.tsx";
import { Palette, type PalettePage } from "./Palette.tsx";
import { logoutEverywhere, startClaudeChat, type Session } from "../api.ts";
import { PasswordDialog } from "./PasswordDialog.tsx";
import { RejectedDialog } from "./RejectedDialog.tsx";
import type { Persistence } from "../store.ts";

function useMinuteTick() {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick(n => n + 1), 60_000);
    return () => clearInterval(t);
  }, []);
  return tick;
}

// Matches --ease in styles.css.
const EASE = "cubic-bezier(.2, .8, .2, 1)";

type VTDocument = Document & { startViewTransition?: (update: () => void) => { finished: Promise<void>; skipTransition(): void } };
const canTransition = () => typeof (document as VTDocument).startViewTransition === "function";
let vtSeq = 0;
// While a transition waits for its picture, the screen hasn't changed yet. A key pressed in that moment applies the
// change first, so typing lands on the new screen (the animation still plays). Clicks don't (re-rendering between
// the two halves of a double-click would break it); whatever a click updates applies the change first instead.
let vtFlush: (() => void) | null = null;
/** Applies a screen change that's still waiting for its transition. Call before any other state update. */
const settle = () => vtFlush?.();
if (typeof window !== "undefined") window.addEventListener("keydown", settle, true);

/**
 * Applies a state update inside a view transition, so the old screen can animate out while the new one animates in
 * (styles: `data-vt` and `::view-transition-*` in styles.css). `parts` names what animates: "main" crossfades the
 * page content, "insp" slides the details panel. The old screen is only a picture during it; the DOM holds the new
 * one. The update waits about a frame for that picture; any other update in that time (see settle) applies it first,
 * so updates always land in order.
 */
function withTransition(parts: ("main" | "insp")[], update: () => void) {
  settle();
  if (!parts.length || !canTransition() || document.hidden || window.matchMedia("(prefers-reduced-motion: reduce)").matches) { update(); return; }
  const n = ++vtSeq;
  const root = document.documentElement;
  root.dataset.vt = parts.join(" ");
  let ran = false;
  const run = () => {
    if (ran) return;
    ran = true;
    vtFlush = null;
    flushSync(update);
  };
  vtFlush = run;
  const t = (document as VTDocument).startViewTransition!(run);
  t.finished.catch(() => {}).finally(() => { if (vtSeq === n) delete root.dataset.vt; });
  // The browser takes the old picture on its next frame. A window that isn't drawing (in the background, say) may
  // never get there, so the change goes ahead without the animation rather than wait.
  setTimeout(() => { if (!ran) { run(); t.skipTransition(); } }, 100);
}

/** What the details panel shows: the selection, else the project, folder or tag being viewed (else help). */
const inspTarget = (selected: string | null, p: Perspective) =>
  selected ?? (p.kind === "project" || p.kind === "folder" || p.kind === "tag" ? p.id : null);

// A calm entrance the first time the app appears, then a short fade-in of the main pane whenever the perspective
// changes. Only the new screen is in the DOM (no old copy kept around to crossfade); nothing runs with reduced motion.
function useScreenMotion(shell: React.RefObject<HTMLDivElement | null>, key: string) {
  const shown = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (shown.current === key) return;
    const first = shown.current === null;
    shown.current = key;
    const el = shell.current;
    if (!el || typeof el.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const fade = (sel: string, frames: Keyframe[], duration: number, delay = 0) =>
      el.querySelector(sel)?.animate(frames, { duration, delay, easing: EASE, fill: "backwards" });
    if (first) {
      const rise: Keyframe[] = [{ opacity: 0, translate: "0 6px" }, { opacity: 1, translate: "0 0" }];
      fade(".side", [{ opacity: 0 }, { opacity: 1 }], 260);
      fade(".main", rise, 300, 60);
      fade(".insp", [{ opacity: 0 }, { opacity: 1 }], 300, 120);
    } else if (!canTransition()) {
      // Browsers with view transitions crossfade in withTransition instead.
      fade(".main", [{ opacity: 0 }, { opacity: 1 }], 180);
    }
  }, [shell, key]);
}

const typing = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));

export function App({ session, persistence, onSignOut, onAuthLost, onSessionChange }: {
  session: Session; persistence: Persistence; onSignOut: () => void; onAuthLost: () => void; onSessionChange: (s: Session) => void;
}) {
  // Signed out from elsewhere ("sign out everywhere", a password change): remove this device's copy too, unless
  // something here never reached the server, in which case it stays for the next sign-in.
  const storeRef = useRef<Store | null>(null);
  const store = useMemo(() => {
    const s = new Store({
      token: session.token, persistence,
      onAuthLost: () => { s.clearLocal().catch(() => {}).finally(onAuthLost); },
    });
    return s;
  }, [session.token, persistence]);
  storeRef.current = store;
  useEffect(() => { store.open(); return () => store.close(); }, [store]);
  const version = useSyncExternalStore(store.subscribe, store.getVersion);
  const minute = useMinuteTick();
  const model = useMemo(() => buildModel(store.records.values()), [store, version, minute]);

  const [persp, setPersp] = usePref<Perspective>("horizon-persp", { kind: "inbox" });
  const [filter, setFilter] = usePref<Filter>("horizon-filter", "remaining");
  const [collapsedList, setCollapsedList] = usePref<string[]>("horizon-collapsed", []);
  const [theme, setTheme] = usePref<Theme>("horizon-theme", "system");
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [keep, setKeep] = useState(() => new Set<string>());
  const [toastState, setToast] = useState<{ message: string; undo?: () => void; id: number } | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const [inspOpen, setInspOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteStart, setPaletteStart] = useState<PalettePage | undefined>(undefined);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [rejectedOpen, setRejectedOpen] = useState(false);
  const fresh = useRef(new Set<string>()).current;
  const addNext = useRef<{ id: string | null }>({ id: null }).current;
  const entryRef = useRef<HTMLInputElement>(null);
  const collapsed = useMemo(() => new Set(collapsedList), [collapsedList]);
  const shellRef = useRef<HTMLDivElement>(null);
  useScreenMotion(shellRef, persp.kind + ("id" in persp ? `:${persp.id}` : ""));
  useGrowingTextBoxes();

  useEffect(() => {
    if (theme === "system") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.dataset.theme = theme;
  }, [theme]);

  // A perspective whose project/tag/folder was deleted (here or on another device) falls back to the inbox.
  useEffect(() => {
    if (store.version === 0) return;
    const gone = (persp.kind === "project" && !model.projects.has(persp.id)) || (persp.kind === "folder" && !model.folders.has(persp.id)) || (persp.kind === "tag" && !model.tags.has(persp.id));
    if (gone && model.tasks.size + model.projects.size > 0) setPersp({ kind: "inbox" });
    // A deleted goal falls back to the Goals page.
    else if (persp.kind === "goal" && !model.goals.has(persp.id)) setPersp({ kind: "goals" });
  }, [model, persp, setPersp, store]);

  const rows: Row[] = useMemo(() => {
    switch (persp.kind) {
      case "inbox": return outlineRows(model, "inbox", filter, collapsed, keep);
      case "project": return outlineRows(model, `p:${persp.id}`, filter, collapsed, keep);
      case "flagged": return flaggedRows(model, filter, keep);
      case "tag": return tagRows(model, persp.id, filter, keep);
      case "forecast": return forecastRows(model, persp.day ?? model.today, keep);
      case "review": {
        // Goals due for review first, then projects.
        const goals = goalReviewRows(model), projects = reviewRows(model);
        if (!goals.length) return projects;
        return [{ kind: "header", key: "goals", label: "Goals" }, ...goals, ...(projects.length ? [{ kind: "header" as const, key: "projects", label: "Projects" }, ...projects] : [])];
      }
      case "goals": case "goal": case "nogoal": return [];
      case "repeating": return repeatingRows(model);
      case "folder": return folderRows(model, persp.id);
    }
  }, [model, persp, filter, collapsed, keep]);
  const selectable = useMemo(() => rows.filter(r => r.kind !== "header").map(r => (r as { id: string }).id), [rows]);

  const toast = useCallback((message: string, undo?: () => void) => setToast({ message, undo, id: Date.now() }), []);
  useEffect(() => {
    if (!toastState) return;
    const t = setTimeout(() => setToast(null), toastState.undo ? 7000 : 3500);
    return () => clearTimeout(t);
  }, [toastState]);

  const api: AppApi = {
    store, model, persp, filter, setFilter, selected, editing, fresh, addNext, keep, collapsed,
    // After any pending selection, as with a double-click: the first click's selection lands, then editing starts.
    setEditing: id => { settle(); setEditing(id); },
    go: p => {
      if (!samePersp(p, persp) || ("day" in p && p.day !== (persp as { day?: string }).day)) {
        // A new screen crossfades; a new day in the Forecast just updates.
        const parts: ("main" | "insp")[] = samePersp(p, persp) ? [] : ["main"];
        if (parts.length && inspTarget(selected, persp) !== inspTarget(null, p)) parts.push("insp");
        withTransition(parts, () => {
          setPersp(p);
          setSelected(null);
          setEditing(null);
          setKeep(new Set());
        });
      }
      setNavOpen(false);
    },
    select: (id, opts) => {
      // Straight away, never in a view transition: while one waits for its first frame the browser sends clicks to
      // the page rather than the row, which would swallow the second half of a double-click. The details panel
      // slides its new content in by itself (Inspector).
      settle();
      if (id !== addNext.id) addNext.id = null;
      setSelected(id);
      if (id && opts?.open !== false && window.matchMedia("(max-width: 900px)").matches) setInspOpen(true); },
    complete: id => {
      const before = model.info.get(id);
      const t = model.tasks.get(id);
      if (t && before?.repeat && !before.done) {
        const prev = { defer: t.data.defer, due: t.data.due, repeat: t.data.repeat };
        toggleComplete(store, model, id);
        const now = store.records.get(id)?.data as TaskData | undefined;
        const next = now?.due ?? now?.defer;
        toast(`Done. Next: ${next ? fmtWhen(next, model.today) : "soon"}`, () => store.update<TaskData>(id, prev));
        return;
      }
      const wasDone = model.info.get(id)?.done;
      toggleComplete(store, model, id);
      if (!wasDone) setKeep(k => new Set(k).add(id));
    },
    reviewed: id => {
      const goal = model.goals.get(id);
      const name = (goal ?? model.projects.get(id))?.data.name;
      if (name === undefined) return;
      if (goal) markGoalReviewed(store, id, model.today); else markReviewed(store, id, model.today);
      toast(name ? `Marked “${name}” reviewed` : "Marked reviewed");
      if (persp.kind === "review") {
        // The row leaves the list; the one that takes its place (or, from the last row, the one before) is next.
        const i = selectable.indexOf(id);
        const next = i < 0 ? undefined : selectable[i + 1] ?? selectable[i - 1];
        if (next) api.select(next, { open: false });
        else if (selected === id) api.select(null);
      } else if (persp.kind === "project" && persp.id === id) {
        const next = reviewRows(model).find(r => r.id !== id);
        if (next) api.go({ kind: "project", id: next.id });
      }
    },
    askClaude: id => {
      const d = model.tasks.get(id)?.data;
      if (!d) return;
      const title = d.title.trim();
      if (!title) { toast("Give the action a title first"); return; }
      const project = d.projectId ? model.projects.get(d.projectId)?.data : undefined;
      const goal = project?.goalId ? model.goals.get(project.goalId)?.data.name : undefined;
      const short = title.length > 40 ? title.slice(0, 39) + "…" : title;
      toast(`Starting a Claude chat for “${short}”…`);
      startClaudeChat(session.token, { title, note: d.note, project: project?.name, goal }).then(
        ({ url }) => { storeRef.current?.update<TaskData>(id, { chatUrl: url }); toast(`Claude chat started for “${short}”. Its link is in the details.`); },
        (e: Error) => toast(e.message),
      );
    },
    toggleCollapsed: id => setCollapsedList(list => list.includes(id) ? list.filter(x => x !== id) : [...list, id]),
    toast,
    remove: id => {
      const name = model.tasks.get(id)?.data.title || model.projects.get(id)?.data.name || model.folders.get(id)?.data.name || model.tags.get(id)?.data.name || model.goals.get(id)?.data.name || "item";
      if (model.folders.has(id) && model.projectOrder.some(p => p.data.folderId === id) && !confirm(`Delete “${name}” and every project in it?`)) return;
      if ((model.goalChildren.get(id)?.length ?? 0) > 0 && !confirm(`Delete “${name}” and its sub-goals? Their projects stay.`)) return;
      const ids = deleteItems(store, model, id);
      const at = selectable.indexOf(id);
      setSelected(selectable[at + 1] ?? selectable[at - 1] ?? null);
      setInspOpen(false);
      toast(`Deleted “${name}”${ids.length > 1 ? ` and ${ids.length - 1} inside it` : ""}`, () => restoreItems(store, ids));
    },
    focusEntry: () => entryRef.current?.focus(),
    // Inside the folder being viewed, like the sidebar's + button.
    newProject: (name = "New project") => {
      const folderId = persp.kind === "folder" ? persp.id : null;
      api.go({ kind: "project", id: addProject(store, model, { name, folderId }) });
    },
    newGoal: (parentId = null) => api.go({ kind: "goal", id: createGoal(store, model, parentId) }),
    closeInspector: () => setInspOpen(false),
    openPalette: start => { setNavOpen(false); setPaletteStart(start); setPaletteOpen(true); },
  };

  // Keyboard: outliner-style navigation and editing when focus isn't in a text field.
  const apiRef = useRef(api);
  apiRef.current = api;
  useEffect(() => {
    // Capture phase, so Ctrl/⌘K works even inside fields that stop their own key events.
    function onPaletteKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        e.stopPropagation();
        setPaletteOpen(open => !open);
      }
    }
    function onKey(e: KeyboardEvent) {
      const a = apiRef.current;
      if (paletteOpenRef.current) return;
      // The focused field, not just where the key started: a screen change applied by this key (see withTransition)
      // may have just focused one, and the key belongs to it.
      const inField = typing(e.target) || typing(document.activeElement);
      if (inField || e.metaKey || e.ctrlKey) {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !inField && toastRef.current?.undo) {
          e.preventDefault(); toastRef.current.undo(); setToast(null);
        }
        // Esc leaves a field in the details panel, so the list's keys work again (D and R put the focus there).
        const at = document.activeElement;
        if (e.key === "Escape" && at instanceof HTMLElement && at.closest(".insp")) { e.preventDefault(); at.blur(); }
        return;
      }
      const sel = a.selected;
      const isTask = !!sel && a.model.tasks.has(sel);
      // Enter straight after Enter saved this action's title adds the next one; any other key ends that.
      const addsNext = e.key === "Enter" && isTask && a.addNext.id === sel && isOutline(a.persp);
      a.addNext.id = null;
      const list = selectableRef.current;
      const step = (d: number) => {
        const i = sel ? list.indexOf(sel) : -1;
        const next = list[i < 0 ? (d > 0 ? 0 : list.length - 1) : Math.max(0, Math.min(list.length - 1, i + d))];
        if (next) a.select(next, { open: false });
      };
      const outlineTask = isTask && isOutline(a.persp);
      // Indent and move act on what the screen shows, skipping actions the filter hides (see ops.ts).
      const onScreen = new Set(list);
      const shown = (id: string) => onScreen.has(id);
      const setOpen = (ids: string[], open: boolean) =>
        setCollapsedList(c => open ? c.filter(x => !ids.includes(x)) : [...new Set([...c, ...ids])]);
      // Alt (Option on a Mac) reorders within the group. Letters are matched by e.code, since Option changes e.key on
      // a Mac (Option+J types "∆"). Alt with any other key is left to the browser (Alt+← is Back).
      if (e.altKey) {
        const dir = e.key === "ArrowUp" || e.code === "KeyK" ? -1 : e.key === "ArrowDown" || e.code === "KeyJ" ? 1 : 0;
        if (dir && !e.shiftKey && outlineTask) { e.preventDefault(); move(a.store, a.model, sel!, dir, shown); }
        else if (dir && !e.shiftKey && a.persp.kind === "goal") { e.preventDefault(); stepGoal(a.store, a.model, a.persp.id, dir); }
        return;
      }
      // Tree-view keys: ← collapses an open group, else goes to the parent; → expands a collapsed group, else goes to
      // its first child. With Shift, every group in the outline collapses or expands.
      const tree = (dir: -1 | 1) => {
        if (!isOutline(a.persp)) return;
        e.preventDefault();
        if (e.shiftKey) {
          const groups = groupsUnder(a.model, a.persp.kind === "project" ? `p:${a.persp.id}` : "inbox");
          setOpen(groups, dir > 0);
          if (dir < 0 && isTask) a.select(shownAncestor(a.model, sel!, new Set(groups)), { open: false });
          return;
        }
        if (!isTask) return;
        const group = !!a.model.info.get(sel!)?.isGroup;
        const closed = a.collapsed.has(sel!);
        const to = dir < 0
          ? (group && !closed ? (setOpen([sel!], false), null) : parentRow(rowsRef.current, sel!))
          : (group && closed ? (setOpen([sel!], true), null) : firstChildRow(rowsRef.current, sel!));
        if (to) a.select(to, { open: false });
      };
      // Puts the focus on one of the selected action's fields in the details panel (opening it on a narrow screen,
      // where it's hidden and can't take focus). `missing` says why when the action has no such field.
      const field = (selector: string, missing: string) => {
        e.preventDefault();
        const el = document.querySelector<HTMLElement>(`.insp ${selector}`);
        if (!el) { a.toast(missing); return; }
        flushSync(() => setInspOpen(true));
        el.focus();
      };
      switch (e.key) {
        case "ArrowDown": case "j": e.preventDefault(); step(1); break;
        case "ArrowUp": case "k": e.preventDefault(); step(-1); break;
        case "ArrowLeft": case "h": case "H": tree(-1); break;
        case "ArrowRight": case "l": case "L": tree(1); break;
        case "n": case "N":
          if (isTask && isOutline(a.persp)) {
            // Right after the selected action, at its level, edited in place like Enter-to-add-next.
            e.preventDefault();
            const id = addTask(a.store, a.model, { title: "" }, sel);
            a.fresh.add(id);
            a.select(id, { open: false });
            a.setEditing(id);
          } else if (!["review", "folder", "repeating", "goals", "goal", "nogoal"].includes(a.persp.kind)) { e.preventDefault(); a.focusEntry(); }
          break;
        // With an action selected, a searchable list of projects to move it to; otherwise a new project.
        case "p": case "P": e.preventDefault(); if (isTask) a.openPalette({ kind: "move", taskId: sel! }); else a.newProject(); break;
        case "g": case "G": {
          // On a top-level goal's page, a sub-goal of it; anywhere else, a top-level goal.
          e.preventDefault();
          const here = a.persp.kind === "goal" && a.model.goalInfo.get(a.persp.id)?.depth === 0 ? a.persp.id : null;
          a.newGoal(here);
          break;
        }
        case "1": case "2": case "3": case "4": case "5": case "6": e.preventDefault(); a.go(VIEWS.find(v => v.key === e.key)!.p); break;
        case "Escape": a.select(null); setInspOpen(false); break;
        case " ": if (isTask) { e.preventDefault(); a.complete(sel!); } break;
        case "t": case "T": if (isTask) { e.preventDefault(); a.openPalette({ kind: "tag", taskId: sel! }); } break;
        case "d": case "D": if (isTask) field("#insp-due", "This action has no due date field"); break;
        case "r": case "R":
          if (isTask) field("#insp-repeat", a.model.info.get(sel!)?.done ? "A completed action doesn't repeat" : "An action with actions inside doesn't repeat");
          break;
        case "Enter": case "F2": case "e": case "E":
          if (addsNext) {
            e.preventDefault();
            const id = addTask(a.store, a.model, { title: "" }, sel);
            a.fresh.add(id);
            a.select(id, { open: false });
            a.setEditing(id);
          } else if (isTask) { e.preventDefault(); a.setEditing(sel); }
          else if (sel && a.model.projects.has(sel)) { e.preventDefault(); a.go({ kind: "project", id: sel }); }
          else if (sel && a.model.goals.has(sel)) { e.preventDefault(); a.go({ kind: "goal", id: sel }); }
          break;
        case "c": case "C": if (isTask) { e.preventDefault(); a.askClaude(sel!); } break;
        case "f": case "F":
          if (isTask) { const t = a.model.tasks.get(sel!)!; a.store.update<TaskData>(sel!, { flagged: !t.data.flagged }); }
          break;
        case "Tab":
          if (outlineTask) {
            e.preventDefault();
            if (e.shiftKey) outdent(a.store, a.model, sel!);
            else if (indent(a.store, a.model, sel!, shown)) {
              // Nesting into a collapsed group opens it, so the action stays on screen and selected.
              const parent = (a.store.records.get(sel!)?.data as TaskData | undefined)?.parentId;
              if (parent && a.collapsed.has(parent)) setOpen([parent], true);
            }
          }
          break;
        case "Delete": case "Backspace": if (sel) { e.preventDefault(); a.remove(sel); } break;
      }
    }
    window.addEventListener("keydown", onPaletteKey, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onPaletteKey, true);
      window.removeEventListener("keydown", onKey);
    };
  }, []);
  const paletteOpenRef = useRef(paletteOpen);
  paletteOpenRef.current = paletteOpen;
  const toastRef = useRef(toastState);
  toastRef.current = toastState;
  const selectableRef = useRef(selectable);
  selectableRef.current = selectable;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  // Push anything unsent first; edits left on this device would be invisible to every other device.
  // When everything is safely on the server, this device's copy is deleted so the next person can't read it.
  async function signOut(opts: { everywhere?: boolean } = {}) {
    await store.sync();
    const n = store.status.pending;
    const r = store.status.rejected;
    if (n > 0 && !confirm(`${n} change${n === 1 ? " hasn't" : "s haven't"} reached the server yet (${store.status.message ?? "it can't be reached"}). ` +
      "They stay on this device and sync the next time you sign in here. Sign out anyway?")) return;
    if (n === 0 && r > 0 && !confirm(`${r} item${r === 1 ? "" : "s"} couldn't sync and exist${r === 1 ? "s" : ""} only on this device. Signing out deletes ${r === 1 ? "it" : "them"}. Sign out anyway?`)) return;
    if (opts.everywhere) {
      try { await logoutEverywhere(session.token); }
      catch (e) { toast(e instanceof Error ? e.message : String(e)); return; }
    }
    if (n === 0) {
      try {
        const result = await store.clearLocal({ force: r > 0 }); // rejected items were confirmed above
        if (!result.cleared) alert(result.reason);
      } catch (e) {
        // Another tab still has edits that haven't synced: keep them unless the user says otherwise.
        const why = e instanceof Error ? e.message : String(e);
        if (confirm(`${why}\n\nDelete this device's copy anyway? Choose Cancel to keep it and still sign out.`)) {
          try { const result = await store.clearLocal({ force: true }); if (!result.cleared) alert(result.reason); } catch { /* keep the data */ }
        }
      }
    }
    onSignOut();
  }

  const title = persp.kind === "project" ? model.projects.get(persp.id)?.data.name
    : persp.kind === "folder" ? model.folders.get(persp.id)?.data.name
    : persp.kind === "tag" ? model.tags.get(persp.id)?.data.name
    : persp.kind === "goal" ? model.goals.get(persp.id)?.data.name
    : persp.kind === "nogoal" ? "No goal"
    : VIEWS.find(v => v.p.kind === persp.kind)?.label;

  return (
    <AppCtx.Provider value={api}>
      <div ref={shellRef} className={`app ${navOpen ? "nav-open" : ""} ${inspOpen ? "insp-open" : ""}`}>
        <header className="topbar">
          <button className="iconbtn" aria-label="Open navigation" onClick={() => setNavOpen(true)}><Icon.menu /></button>
          <strong>{title}</strong>
          {selected && <button className="iconbtn" aria-label="Show details" onClick={() => setInspOpen(true)}><Icon.info /></button>}
        </header>
        {navOpen && <div className="scrim" onClick={() => setNavOpen(false)} />}
        <Sidebar email={session.user.email} theme={theme} setTheme={setTheme} onSignOut={() => signOut()}
          onSignOutEverywhere={() => { if (confirm("Sign out on every device, including this one?")) signOut({ everywhere: true }); }}
          onChangePassword={() => setPasswordOpen(true)} onShowRejected={() => setRejectedOpen(true)} />
        <MainView rows={rows} entryRef={entryRef} />
        <Inspector />
      </div>
      {paletteOpen && <Palette start={paletteStart} onClose={() => { setPaletteOpen(false); setPaletteStart(undefined); }} theme={theme} setTheme={setTheme} signOut={() => signOut()}
        signOutEverywhere={() => { if (confirm("Sign out on every device, including this one?")) signOut({ everywhere: true }); }}
        changePassword={() => setPasswordOpen(true)} />}
      {rejectedOpen && <RejectedDialog onClose={() => setRejectedOpen(false)} />}
      {passwordOpen && <PasswordDialog token={session.token} onClose={() => setPasswordOpen(false)}
        onChanged={s => { setPasswordOpen(false); toast("Password changed. Other devices are signed out."); onSessionChange(s); }} />}
      {toastState && (
        <div className="toast" role="status" key={toastState.id}>
          {toastState.message}
          {toastState.undo && <button onClick={() => { toastState.undo!(); setToast(null); }}>Undo</button>}
        </div>
      )}
    </AppCtx.Provider>
  );
}
