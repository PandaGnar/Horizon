import { createContext, useContext, useEffect, useState } from "react";
import type { Store } from "../store.ts";
import type { Model } from "../model.ts";
import type { Filter } from "../views.ts";
import type { PalettePage } from "./Palette.tsx";

export type Perspective =
  | { kind: "inbox" }
  | { kind: "forecast"; day?: string }
  | { kind: "flagged" }
  | { kind: "review" }
  | { kind: "repeating" }
  | { kind: "goals" }
  | { kind: "goal"; id: string }
  | { kind: "nogoal" } // the active projects that serve no goal
  | { kind: "project"; id: string }
  | { kind: "folder"; id: string }
  | { kind: "tag"; id: string };

/** Apple keyboards: shortcut labels read ⌘ and ⌥ there, Ctrl and Alt elsewhere. */
export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
export const altLabel = isMac ? "⌥" : "Alt";

export const isOutline = (p: Perspective) => p.kind === "inbox" || p.kind === "project";
/** The fixed perspectives, in sidebar order; the number keys jump to them. */
export const VIEWS = [
  { key: "1", label: "Inbox", p: { kind: "inbox" } },
  { key: "2", label: "Forecast", p: { kind: "forecast" } },
  { key: "3", label: "Flagged", p: { kind: "flagged" } },
  { key: "4", label: "Review", p: { kind: "review" } },
  { key: "5", label: "Repeating", p: { kind: "repeating" } },
  { key: "6", label: "Goals", p: { kind: "goals" } },
] as const satisfies readonly { key: string; label: string; p: Perspective }[];

export const samePersp = (a: Perspective, b: Perspective) =>
  a.kind === b.kind && ("id" in a ? a.id : "") === ("id" in b ? b.id : "");

export interface AppApi {
  store: Store;
  model: Model;
  persp: Perspective;
  go: (p: Perspective) => void;
  filter: Filter;
  setFilter: (f: Filter) => void;
  selected: string | null;
  select: (id: string | null, opts?: { open?: boolean }) => void;
  editing: string | null;
  setEditing: (id: string | null) => void;
  fresh: Set<string>;           // rows created empty by Enter-to-add, removed again if left empty
  /** The action whose title Enter just saved: Enter again, straight after, adds the next action below it. */
  addNext: { id: string | null };
  keep: Set<string>;            // actions completed during this visit
  complete: (id: string) => void;
  /** Starts a Claude chat that tries to handle the action, and saves its link on the action. */
  askClaude: (id: string) => void;
  collapsed: Set<string>;
  toggleCollapsed: (id: string) => void;
  toast: (message: string, undo?: () => void) => void;
  remove: (id: string) => void;
  /**
   * Marks a project or goal reviewed and, while others are still due, moves on: in Review the next row is selected;
   * on the project's own page the next project due opens.
   */
  reviewed: (id: string) => void;
  focusEntry: () => void;
  newProject: (name?: string) => void;
  /** A new goal, under `parentId` if given (a top-level goal); opens it. */
  newGoal: (parentId?: string | null) => void;
  closeInspector: () => void;
  /** Opens the command palette, optionally straight on one of its pages. */
  openPalette: (start?: PalettePage) => void;
}

export const AppCtx = createContext<AppApi>(null!);
export const useApp = () => useContext(AppCtx);

/** State mirrored to localStorage. Storage failures fall back to in-memory state. */
export function usePref<T>(key: string, initial: T) {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch { return initial; }
  });
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
  }, [key, value]);
  return [value, setValue] as const;
}
