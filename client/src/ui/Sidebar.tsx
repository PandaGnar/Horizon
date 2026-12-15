import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AppsDialog } from "./AppsDialog.tsx";
import { useApp, samePersp, usePref, type Perspective } from "./ctx.ts";
import { Icon } from "./icons.tsx";
import { useGoalDrag } from "./GoalsView.tsx";
import { addFolder, addTag, reorderProject } from "../ops.ts";
import { importData } from "../backup.ts";
import { inboxCount, remainingWithTag } from "../views.ts";
import { downloadBackup } from "./backupFile.ts";
import { paletteShortcut } from "./Palette.tsx";
import { datePart } from "../dates.ts";
import type { SyncStatus } from "../store.ts";

export type Theme = "system" | "light" | "dark";

function Nav({ p, icon, label, count, hot, dim, shortcut, onClick }: {
  p?: Perspective; icon: ReactNode; label: string; count?: number; hot?: boolean; dim?: boolean; shortcut?: string; onClick?: () => void;
}) {
  const app = useApp();
  const on = p ? samePersp(app.persp, p) : false;
  return (
    <button className={`nav ${on ? "on" : ""} ${dim ? "dim" : ""}`} aria-current={on ? "page" : undefined} onClick={onClick ?? (() => p && app.go(p))}
      aria-keyshortcuts={shortcut} title={shortcut ? `${label} (${shortcut})` : undefined}>
      {icon}<span className="label">{label}</span>{count ? <span className={`n ${hot ? "hot" : ""}`}>{count}</span> : null}
    </button>
  );
}

// One dark indicator behind the current item that slides to the newly selected one (styles: .nav-ind). It's positioned
// in the scroll container's coordinates, so it scrolls with the list; it hides when the current item isn't shown
// (e.g. inside a collapsed folder or goal) and reappears in place rather than sliding in from where it was.
function useNavIndicator() {
  const boxRef = useRef<HTMLDivElement>(null);
  const indRef = useRef<HTMLDivElement>(null);
  const place = useCallback(() => {
    const box = boxRef.current, ind = indRef.current;
    if (!box || !ind) return;
    const on = box.querySelector<HTMLElement>(".nav.on");
    const r = on?.getBoundingClientRect();
    if (!on || !r || !r.width) { ind.classList.remove("shown"); return; }
    const b = box.getBoundingClientRect();
    const appear = !ind.classList.contains("shown");
    if (appear) ind.style.transition = "none";
    ind.style.transform = `translate(${r.left - b.left + box.scrollLeft}px, ${r.top - b.top + box.scrollTop}px)`;
    ind.style.width = `${r.width}px`;
    ind.style.height = `${r.height}px`;
    if (appear) {
      void ind.offsetWidth; // commit the position before fading in
      ind.style.transition = "";
      ind.classList.add("shown");
    }
  }, []);
  // After every render: the selection, collapsed groups, or items above the current one may have changed.
  useLayoutEffect(place);
  // Layout changes that don't come from a render here (fonts loading, the window resizing).
  useEffect(() => {
    const box = boxRef.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => place());
    ro.observe(box);
    for (const el of box.children) ro.observe(el);
    return () => ro.disconnect();
  }, [place]);
  return { boxRef, indRef };
}

function syncText(s: SyncStatus, now: number) {
  if (s.state === "syncing") return "Syncing…";
  if (s.state === "offline") return s.pending ? `Offline · ${s.pending} change${s.pending === 1 ? "" : "s"} saved here` : "Offline";
  if (s.state === "error") return s.message ?? "Sync failed";
  if (s.pending) return `${s.pending} change${s.pending === 1 ? "" : "s"} waiting`;
  const note = s.message ? ` · ${s.message}` : ""; // e.g. "2 items couldn't sync"
  if (!s.lastSync) return `Not synced yet${note}`;
  const mins = Math.floor((now - s.lastSync) / 60_000);
  return (mins < 1 ? "Synced just now" : mins < 60 ? `Synced ${mins} min ago` : "Synced over an hour ago") + note;
}

export function Sidebar({ email, theme, setTheme, onSignOut, onSignOutEverywhere, onChangePassword, onShowRejected }: {
  email: string; theme: Theme; setTheme: (t: Theme) => void;
  onSignOut: () => void; onSignOutEverywhere: () => void; onChangePassword: () => void; onShowRejected: () => void;
}) {
  const app = useApp();
  const { model, store } = app;
  const [closedFolders, setClosedFolders] = usePref<string[]>("horizon-closed-folders", []);
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  // Clicking anywhere outside the open menu (or its button, which toggles it) closes it.
  useEffect(() => {
    if (!menu) return;
    const outside = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!menuRef.current?.contains(t) && !menuBtnRef.current?.contains(t)) setMenu(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [menu]);
  const [appsOpen, setAppsOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const { boxRef, indRef } = useNavIndicator();
  const projectDrag = useProjectDrag();

  const leaf = (id: string) => { const i = model.info.get(id)!; return !i.done && i.leaf; };
  const inboxN = inboxCount(model);
  let urgent = 0, overdue = 0, flagged = 0;
  for (const [id, i] of model.info) {
    if (!leaf(id)) continue;
    if (i.effDue && datePart(i.effDue) <= model.today) urgent++;
    if (i.dueState === "od") overdue++;
    if (i.flagged && i.available) flagged++;
  }
  const reviewCount = [...model.projectInfo.values()].filter(p => p.reviewDue).length + [...model.goalInfo.values()].filter(g => g.reviewDue).length;
  const [closedGoals, setClosedGoals] = usePref<string[]>("horizon-closed-goals", []);
  const drag = useGoalDrag();
  const unlinked = model.projectsByGoal.get(null)!.filter(id => model.projects.get(id)!.data.status === "active").length;
  const goalNav = (id: string) => {
    const g = model.goals.get(id)!;
    const i = model.goalInfo.get(id)!;
    return <Nav key={id} p={{ kind: "goal", id }} icon={i.state === "stalled"
      ? <span className="gdot stalled" role="img" aria-label="Stalled" title={`Stalled: ${i.reason}`} />
      : <span className={`gdot ${i.state}`} aria-hidden="true" />}
      label={g.data.name || "Untitled goal"} dim={g.data.status === "achieved" || g.data.status === "dropped"} />;
  };
  // Repeating actions that are late: the ones that need a decision.
  const repeatingCount = [...model.info.values()].filter(i => i.repeat && !i.done && i.dueState === "od").length;
  const folders = [...model.folders.values()].sort((a, b) => a.data.order - b.data.order);
  const loose = model.projectOrder.filter(p => !p.data.folderId || !model.folders.has(p.data.folderId));
  const tags = [...model.tags.values()].sort((a, b) => a.data.order - b.data.order);

  const projectNav = (p: typeof loose[number]) => (
    <div key={p.id} className="proj-drag" {...projectDrag.project(p.id)}>
      <Nav p={{ kind: "project", id: p.id }} icon={<span className={`dot ${p.data.status}`} />} label={p.data.name || "Untitled project"}
        count={model.projectInfo.get(p.id)?.available} dim={p.data.status === "done" || p.data.status === "dropped"} />
    </div>
  );

  function newFolder() {
    const id = addFolder(store, model, "New folder");
    app.go({ kind: "folder", id });
  }
  function newTag() {
    let name = "New tag", n = 2;
    while ([...model.tags.values()].some(t => t.data.name === name)) name = `New tag ${n++}`;
    const id = addTag(store, model, name);
    app.go({ kind: "tag", id });
  }

  function download() {
    downloadBackup(store, model.today);
    setMenu(false);
  }
  async function upload(file: File) {
    setMenu(false);
    try {
      const text = await file.text();
      // Reject obvious non-backups before asking; importData validates everything again before writing.
      let looksRight = false;
      try { looksRight = JSON.parse(text)?.app === "horizon"; } catch { /* not JSON */ }
      if (!looksRight) throw new Error("That file isn't a Horizon backup.");
      if (!confirm("Import this backup? Items in it replace the same items here. Everything else stays.")) return;
      const { imported, skipped } = importData(store, text);
      app.toast(`Imported ${imported} items${skipped ? `, skipped ${skipped} that can't sync` : ""}`);
    } catch (e) {
      app.toast(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <nav className="side" aria-label="Perspectives">
      <div className="side-scroll" ref={boxRef}>
        <div className="nav-ind" ref={indRef} aria-hidden="true" />
        <button className="palette-open" onClick={() => app.openPalette()} aria-keyshortcuts="Control+K Meta+K" aria-label="Search or run a command" title="Search or run a command">
          <Icon.search /><span>Search…</span><kbd>{paletteShortcut}</kbd>
        </button>
        <div className="group">
          <Nav p={{ kind: "inbox" }} icon={<Icon.inbox />} label="Inbox" count={inboxN} shortcut="1" />
          <Nav p={{ kind: "forecast" }} icon={<Icon.forecast />} label="Forecast" count={urgent} hot={overdue > 0} shortcut="2" />
          <Nav p={{ kind: "flagged" }} icon={<Icon.flag />} label="Flagged" count={flagged} shortcut="3" />
          <Nav p={{ kind: "review" }} icon={<Icon.review />} label="Review" count={reviewCount} shortcut="4" />
          <Nav p={{ kind: "repeating" }} icon={<Icon.repeat />} label="Repeating" count={repeatingCount} shortcut="5" />
        </div>

        <div className="group" role="group" aria-label="Goals">
          <div className="gtitle">
            <button className="gtitle-link" onClick={() => app.go({ kind: "goals" })} aria-keyshortcuts="6" title="All goals (6)">Goals</button>
            <span><button onClick={() => app.newGoal()} aria-label="New goal" aria-keyshortcuts="G" title="New goal (G)"><Icon.plus /></button></span>
          </div>
          {model.goalOrder.map(id => {
            const kids = model.goalChildren.get(id)!;
            const closed = closedGoals.includes(id);
            return (
              <div key={id} className="goal-nav goal-drag" {...drag(id)}>
                {kids.length > 0 && (
                  <button className={`goal-toggle ${closed ? "closed" : ""}`} aria-label={closed ? "Show sub-goals" : "Hide sub-goals"} aria-expanded={!closed}
                    onClick={() => setClosedGoals(closed ? closedGoals.filter(x => x !== id) : [...closedGoals, id])}>
                    <svg className="chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.8}><path d="M4 6l4 4 4-4" /></svg>
                  </button>
                )}
                {goalNav(id)}
                {!closed && kids.length > 0 && <div className="nested-nav">{kids.map(k => <div key={k} className="goal-drag" {...drag(k)}>{goalNav(k)}</div>)}</div>}
              </div>
            );
          })}
          <Nav p={{ kind: "nogoal" }} icon={<span className="gdot none" />} label="No goal" count={unlinked} />
        </div>

        <div className="group">
          <div className="gtitle">Projects
            <span>
              <button onClick={newFolder} aria-label="New folder" title="New folder"><Icon.folder /></button>
              <button onClick={() => app.newProject()} aria-label="New project" aria-keyshortcuts="P" title="New project (P)"><Icon.plus /></button>
            </span>
          </div>
          {loose.map(projectNav)}
          {folders.map(f => {
            const closed = closedFolders.includes(f.id);
            const inFolder = model.projectOrder.filter(p => p.data.folderId === f.id);
            return (
              <div key={f.id}>
                <div className="folder-drop" style={{ display: "flex" }} {...projectDrag.folder(f.id)}>
                  <button className={`nav folder ${closed ? "closed" : ""} ${samePersp(app.persp, { kind: "folder", id: f.id }) ? "on" : ""}`}
                    onClick={() => app.go({ kind: "folder", id: f.id })}>
                    <span role="button" tabIndex={-1} aria-label={closed ? "Expand folder" : "Collapse folder"} style={{ display: "grid", placeItems: "center", width: 16 }}
                      onClick={e => { e.stopPropagation(); setClosedFolders(closed ? closedFolders.filter(x => x !== f.id) : [...closedFolders, f.id]); }}>
                      <svg className="chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.8}><path d="M4 6l4 4 4-4" /></svg>
                    </span>
                    <span className="label">{f.data.name || "Untitled folder"}</span>
                    {closed && inFolder.length > 0 && <span className="n">{inFolder.length}</span>}
                  </button>
                </div>
                {!closed && <div className="nested-nav">{inFolder.map(projectNav)}</div>}
              </div>
            );
          })}
          {loose.length === 0 && folders.length === 0 && <div className="gtitle" style={{ fontWeight: 400 }}>No projects yet</div>}
        </div>

        <div className="group">
          <div className="gtitle">Tags<button onClick={newTag} aria-label="New tag" title="New tag"><Icon.plus /></button></div>
          {tags.map(t => <Nav key={t.id} p={{ kind: "tag", id: t.id }} icon={<span className="dot tag" />} label={t.data.name || "Untitled tag"} count={remainingWithTag(model, t.id)} />)}
        </div>
      </div>

      <div className="side-foot">
        <button className="syncbtn" onClick={() => store.sync()} title={store.status.message ?? "Sync now"}
          aria-label={`Sync now. ${syncText(store.status, Date.now())}`} data-sync-state={store.status.state} data-pending={store.status.pending}>
          <span className={`syncdot ${store.status.state}`} />
          <span>{syncText(store.status, Date.now())}</span>
        </button>
        <button ref={menuBtnRef} className="iconbtn" aria-label="Account and settings" aria-expanded={menu} onClick={() => setMenu(m => !m)}><Icon.more /></button>
        {menu && (
          <div ref={menuRef} className="menu" role="menu" onKeyDown={e => e.key === "Escape" && setMenu(false)}>
            <div className="who">{email}</div>
            {store.status.rejected > 0 && (
              <button role="menuitem" onClick={() => { setMenu(false); onShowRejected(); }}>
                Items that couldn't sync<span className="hint">{store.status.rejected}</span>
              </button>
            )}
            <button role="menuitem" onClick={() => setTheme(theme === "system" ? "light" : theme === "light" ? "dark" : "system")}>
              Appearance <span className="hint">{theme === "system" ? "Match system" : theme === "light" ? "Light" : "Dark"}</span>
            </button>
            <hr />
            <button role="menuitem" onClick={download}>Export backup<span className="hint">.json</span></button>
            <label role="menuitem">Import backup…<input ref={fileRef} type="file" accept="application/json,.json" hidden
              onChange={e => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = ""; }} /></label>
            <hr />
            <button role="menuitem" onClick={() => { setMenu(false); setAppsOpen(true); }}>Connected apps…</button>
            <button role="menuitem" onClick={() => { setMenu(false); onChangePassword(); }}>Change password…</button>
            <button role="menuitem" onClick={() => { setMenu(false); onSignOutEverywhere(); }}>Sign out everywhere</button>
            <button role="menuitem" onClick={() => { setMenu(false); onSignOut(); }}>Sign out</button>
          </div>
        )}
      </div>
      {appsOpen && <AppsDialog onClose={() => setAppsOpen(false)} />}
    </nav>
  );
}

// The project being dragged. Kept outside React: drag events can't read dataTransfer until the drop.
let draggingProject: string | null = null;

/**
 * Drag to reorder projects in the sidebar: onto a project's top half lands before it, its bottom half after it (in
 * that project's folder, or with the loose projects); onto a folder's name, at the end of that folder.
 */
function useProjectDrag() {
  const { store, model } = useApp();
  const [over, setOver] = useState<{ id: string; at: "before" | "after" | "into" } | null>(null);
  const folderOf = (projectId: string) => {
    const f = model.projects.get(projectId)?.data.folderId ?? null;
    return f && model.folders.has(f) ? f : null;
  };
  const lower = (e: React.DragEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientY > r.top + r.height / 2;
  };
  const end = () => { draggingProject = null; setOver(null); };
  const show = (id: string, at: "before" | "after" | "into") => { if (over?.id !== id || over.at !== at) setOver({ id, at }); };
  const leave = (id: string) => (e: React.DragEvent<HTMLElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(o => (o?.id === id ? null : o));
  };
  return {
    project: (id: string) => ({
      draggable: true,
      "data-drop": over?.id === id ? over.at : undefined,
      onDragStart: (e: React.DragEvent<HTMLElement>) => {
        draggingProject = id;
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", model.projects.get(id)?.data.name ?? "");
      },
      onDragEnd: end,
      onDragOver: (e: React.DragEvent<HTMLElement>) => {
        if (!draggingProject || draggingProject === id) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        show(id, lower(e) ? "after" : "before");
      },
      onDragLeave: leave(id),
      onDrop: (e: React.DragEvent<HTMLElement>) => {
        const moving = draggingProject;
        if (!moving || moving === id) return;
        e.preventDefault();
        const folderId = folderOf(id);
        const list = model.projectOrder.filter(p => folderOf(p.id) === folderId).map(p => p.id);
        const beforeId = lower(e) ? list[list.indexOf(id) + 1] ?? null : id;
        if (beforeId !== moving) reorderProject(store, model, moving, { folderId, beforeId });
        end();
      },
    }),
    folder: (folderId: string) => ({
      "data-drop": over?.id === folderId ? over.at : undefined,
      onDragOver: (e: React.DragEvent<HTMLElement>) => {
        if (!draggingProject) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        show(folderId, "into");
      },
      onDragLeave: leave(folderId),
      onDrop: (e: React.DragEvent<HTMLElement>) => {
        const moving = draggingProject;
        if (!moving) return;
        e.preventDefault();
        reorderProject(store, model, moving, { folderId, beforeId: null });
        end();
      },
    }),
  };
}
