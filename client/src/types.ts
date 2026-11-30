export type ID = string;
export type RecordType = "task" | "project" | "folder" | "tag" | "goal";
export type Kind = "parallel" | "sequential";

export interface Rec<T = unknown> {
  id: ID;
  type: RecordType;
  data: T;
  deleted: boolean;
  updatedAt: number;
  /** Id of the app instance (one tab, one page load) that made this write; breaks ties between equal timestamps.
   *  Absent on old records. */
  device?: string;
}

/** Dates are local "YYYY-MM-DD" or "YYYY-MM-DDTHH:mm". */
export interface TaskData {
  title: string;
  note: string;
  projectId: ID | null; // null = inbox
  parentId: ID | null;  // set when nested under another action
  order: number;
  tagIds: ID[];
  defer: string | null;
  due: string | null;
  flagged: boolean;
  completedAt: string | null;
  kind: Kind;           // how children are worked through when this action has children
  createdAt: string;
  repeat: Repeat | null; // only single actions repeat; ignored on an action that has children
  chatUrl?: string | null; // the claude.ai chat started for this action (C), if any
}

/**
 * How an action comes back after it's completed. A repeating action is one record for the whole series: completing
 * it moves its dates to the next time and logs the completion, instead of marking it done.
 *
 * - "schedule": falls on fixed dates counted from `anchor` (every 2 weeks on Mon and Thu; the 31st, or the last
 *   day of shorter months). Finishing early or late doesn't move the series. Its first date is the action's due
 *   date (or defer date, if it has no due date).
 * - "completion": comes back `every` `unit`s after the day it was completed. `anchor` is null.
 *
 * `days` (0 = Sunday … 6 = Saturday) means, for a weekly schedule, the days of the week it falls on (none = the
 * anchor's day). Otherwise it limits which days a date may land on, moving it forward to the next allowed day
 * (monthly on the 15th, but never on a weekend). Empty = any day.
 */
export interface Repeat {
  from: "schedule" | "completion";
  every: number;              // 1–999
  unit: RepeatUnit;
  days: number[];             // sorted, distinct, 0–6
  monthBy: "date" | "weekday"; // monthly schedules: the same date, or the same weekday of the month (2nd Tue, last Fri)
  anchor: string | null;      // YYYY-MM-DD; schedules only
  log: RepeatEvent[];         // oldest first, at most REPEAT_LOG_MAX
}
/** A rule as the user picks it, before it's tied to the action's dates. */
export type RepeatRule = Omit<Repeat, "anchor" | "log">;
export type RepeatUnit = "day" | "week" | "month" | "year";

/** One past date of the series: completed, skipped, or passed over while it was late. */
export interface RepeatEvent {
  on: string | null; // the date it was for (YYYY-MM-DD); null if the action had no date
  at: string;        // the day it was recorded (YYYY-MM-DD)
  kind: "done" | "skipped" | "missed";
}
export const REPEAT_LOG_MAX = 30;

export type ProjectStatus = "active" | "onhold" | "done" | "dropped";

export interface ProjectData {
  name: string;
  note: string;
  folderId: ID | null;
  order: number;
  kind: Kind | "single";
  status: ProjectStatus;
  defer: string | null;
  due: string | null;
  flagged: boolean;
  reviewEvery: number;  // days
  lastReviewed: string; // YYYY-MM-DD
  completedAt: string | null;
  goalId: ID | null;    // the goal this project serves, if any
}

export type GoalStatus = "active" | "someday" | "achieved" | "dropped";

/** Something the user wants to get to, served by projects. Goals nest two levels at most: a goal and its sub-goals. */
export interface GoalData {
  name: string;
  why: string;
  parentId: ID | null;  // set on a sub-goal: the top-level goal it's under
  order: number;
  status: GoalStatus;
  reviewEvery: number;  // days
  lastReviewed: string; // YYYY-MM-DD
  createdAt: string;
  completedAt: string | null;
}

export interface FolderData {
  name: string;
  order: number;
}

export interface TagData {
  name: string;
  order: number;
}
