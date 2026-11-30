// Local-first record store. Every edit lands in memory and local storage immediately, is marked dirty,
// and is pushed to the sync server in the background. Conflicts resolve last-write-wins per record.
import type { Rec, RecordType } from "./types.ts";
import { isPlainObject, isValidId, normaliseRecord, tooDeep, utf8Length, withinLimits } from "./schema.ts";
import { toDateStr } from "./dates.ts";

export type SyncState = "idle" | "syncing" | "offline" | "error";
export interface SyncStatus {
  state: SyncState;
  lastSync: number | null;
  pending: number;
  /** Items the server refused. They stay on this device and aren't sent again until they're edited or retried. */
  rejected: number;
  message: string | null;
}

/** `epoch` names the server database the cursor belongs to. */
export interface SyncMeta { epoch: string | null }
/** One version of a record: enough to tell whether a stored copy has changed since. */
export interface Stamp { id: string; updatedAt: number; device?: string }
/**
 * `schemaCursor`: the stored cursor, as last confirmed by a version that knows every record type (goals included). An
 * older version drops records of types it doesn't know but still moves the cursor past them, without touching this;
 * so when it doesn't match the cursor, this device may have skipped records, and it pulls everything again once.
 */
export interface Snapshot extends Partial<SyncMeta> { records: Rec[]; cursor: number; dirty: string[]; rejected?: Stamp[]; schemaCursor?: number | null }

/** What clearLocal did. Not cleared: the deletion waits for other tabs to close, and `reason` says so. */
export type ClearResult = { cleared: true } | { cleared: false; reason: string };

/**
 * What one save changes. Several tabs share one storage, so a save says what this tab changed, and storage merges it
 * with what other tabs wrote rather than replacing it.
 */
export interface SaveChanges {
  /** Changed records. Each is stored only if newer than the stored copy, which another tab may have written. */
  records: Rec[];
  /**
   * Unsent edits given a new timestamp by the server's clock (this device's clock was far ahead), which makes them
   * older than the version they replace in storage: each is stored if the stored copy is still `was`, or older.
   */
  restamped?: { rec: Rec; was: Stamp }[];
  /** How far this tab has pulled. Every change up to it is in `records` of this save or an earlier one. */
  cursor: number;
  meta?: SyncMeta;
  /**
   * This tab has started a new history since its last save (a new epoch, or the server said to start over): its
   * cursor and epoch replace the stored ones. Otherwise the stored cursor only moves forward, within the same epoch.
   */
  newHistory?: boolean;
  /** Ids that now need sending. */
  dirty: string[];
  /** Versions the server took: their ids stop being dirty, unless the stored copy has changed since. */
  sent: Stamp[];
  /** Versions the server refused: kept, not sent again until the record changes. */
  rejected: Stamp[];
  /** Ids to send again although the server refused them (they're in `dirty` too). */
  retried?: string[];
}

export interface Persistence {
  load(): Promise<Snapshot>;
  /** Merges one tab's changes into storage, atomically. */
  save(changes: SaveChanges): void;
  /** What every tab has stored as unsent or refused, read fresh from storage. Without it, load() is used. */
  pending?(): Promise<{ dirty: string[]; rejected: Stamp[] }>;
  /**
   * Deletes everything stored (this account's local database). Later saves are dropped until the next load.
   * `blocked`: other tabs hold the database open; it's deleted when they close.
   */
  clear?(): Promise<void | { blocked?: boolean }>;
  close?(): void;
}

/** What storage holds; `records` may be limited to the records a save names. */
export interface StoredState {
  records: Map<string, Rec>;
  cursor: number;
  epoch: string | null;
  dirty: Set<string>;
  rejected: Map<string, Stamp>;
  schemaCursor: number | null;
}

const sameStamp = (a: Pick<Rec, "updatedAt" | "device">, b: Pick<Rec, "updatedAt" | "device">) =>
  a.updatedAt === b.updatedAt && (a.device ?? "") === (b.device ?? "");

/**
 * Applies one save to `state` (read and written in one transaction) and returns the records to write.
 *
 * The cursor never moves back within an epoch: taking the larger of the two is safe because each tab saves its cursor
 * together with every record it applied up to it, and a record is only ever replaced by a newer one, so whichever
 * tab's cursor is stored, storage holds those changes or newer. A tab still on an older epoch leaves cursor and epoch
 * alone; the tab that moved to a new history sets both.
 */
export function mergeSave(state: StoredState, c: SaveChanges): Rec[] {
  const written = new Map<string, Rec>();
  const put = (r: Rec) => {
    state.records.set(r.id, r);
    written.set(r.id, r);
    const refused = state.rejected.get(r.id);
    if (refused && isNewer(r, refused)) state.rejected.delete(r.id);
  };
  for (const { rec, was } of c.restamped ?? []) {
    const old = state.records.get(rec.id);
    if (!old || sameStamp(old, was) || isNewer(rec, old)) put(rec);
  }
  for (const r of c.records) {
    const old = state.records.get(r.id);
    if (old && !isNewer(r, old)) continue;
    put(r);
  }
  for (const id of c.retried ?? []) state.rejected.delete(id);
  for (const id of c.dirty) state.dirty.add(id);
  const unchanged = (s: Stamp) => { const r = state.records.get(s.id); return !r || !isNewer(r, s); };
  for (const s of c.sent) if (unchanged(s)) state.dirty.delete(s.id);
  for (const s of c.rejected) if (unchanged(s)) { state.dirty.delete(s.id); state.rejected.set(s.id, s); }
  const epoch = c.meta ? c.meta.epoch : state.epoch;
  if (c.newHistory) { state.cursor = c.cursor; state.epoch = epoch; }
  else if (epoch === state.epoch) state.cursor = Math.max(state.cursor, c.cursor);
  // Confirmed only once this tab has pulled as far as storage says (not part way through pulling again).
  if (c.newHistory || (epoch === state.epoch && c.cursor >= state.cursor)) state.schemaCursor = state.cursor;
  return [...written.values()];
}

const emptyState = (): StoredState =>
  ({ records: new Map(), cursor: 0, epoch: null, dirty: new Set(), rejected: new Map(), schemaCursor: null });

/** Keeps everything in memory. Used by tests, and as a fallback when IndexedDB is unavailable. */
export function memoryPersistence(): Persistence & { snapshot(): Snapshot } {
  let state = emptyState();
  const snapshot = (): Snapshot => structuredClone({
    records: [...state.records.values()], cursor: state.cursor, dirty: [...state.dirty],
    rejected: [...state.rejected.values()], epoch: state.epoch, schemaCursor: state.schemaCursor,
  });
  const cloneable = (r: Rec) => { try { return [structuredClone(r)]; } catch { return []; } };
  return {
    load: async () => snapshot(),
    save(changes) {
      // A record that can't be cloned (e.g. nested too deeply) stays in memory only, like one IndexedDB can't store.
      const records = changes.records.flatMap(cloneable);
      const restamped = (changes.restamped ?? []).flatMap(x => cloneable(x.rec).map(rec => ({ rec, was: x.was })));
      mergeSave(state, { ...changes, records, restamped });
    },
    pending: async () => ({ dirty: [...state.dirty], rejected: structuredClone([...state.rejected.values()]) }),
    clear: async () => { state = emptyState(); },
    snapshot,
  };
}

/** Last write wins; equal timestamps are ordered by device id so every device picks the same winner. */
export const isNewer = (a: Pick<Rec, "updatedAt" | "device">, b: Pick<Rec, "updatedAt" | "device">) =>
  a.updatedAt > b.updatedAt || (a.updatedAt === b.updatedAt && (a.device ?? "") > (b.device ?? ""));

export interface StoreOptions {
  token: string;
  persistence: Persistence;
  baseUrl?: string;
  onAuthLost?: () => void;
  /** Sync on a timer and on focus/online events. Off in tests, which call sync() directly. */
  autoSync?: boolean;
  /** Clock override for tests. */
  now?: () => number;
}

/** One rejected record, for listing in the UI. `title` is a task's title or another record's name. */
export interface RejectedRecord { id: string; type: RecordType; title: string }

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** An outgoing batch holds at most this many records, and at most BATCH_BYTES of JSON (the server takes 8 MiB). */
const BATCH = 2000;
const BATCH_BYTES = 4 * 1024 * 1024;
/** Requests one sync may make before it gives up for now. */
const ROUNDS = 1000;
/** How far past the server's clock it accepts an updatedAt. */
const SERVER_AHEAD = 30 * DAY;
/** A timestamp from elsewhere moves this device's clock at most this far ahead of its own: 30 days is the server's limit,
 *  and a day's margin keeps the ticks that follow (and a clock a little behind the server's) inside it. */
const MAX_AHEAD = 29 * DAY;
/** A change of the server-clock offset larger than this means this device's stamps were made by a wrong clock. */
const CLOCK_JUMP = 60_000;
/** Longest device id the server accepts. */
const MAX_DEVICE = 64;

/** A random v4 UUID. crypto.randomUUID only exists in secure contexts, so plain HTTP on a LAN address lacks it. */
function newId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map(x => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * A device id the server accepts that sorts after `d`, for a write that has to tie with `d`'s timestamp: `mine` if it
 * already does, else `d` extended (or, at full length, its last raisable character raised). Null if there's none.
 */
function deviceAfter(d: string, mine: string): string | null {
  if (mine > d) return mine;
  if (d.length < MAX_DEVICE) return `${d}~${mine}`.slice(0, MAX_DEVICE);
  for (let i = MAX_DEVICE - 1; i >= 0; i--) {
    const c = d.charCodeAt(i);
    if (c < 0x7e) return d.slice(0, i) + String.fromCharCode(Math.max(c + 1, 0x21));
  }
  return null;
}

const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;
const stampOf = (r: Rec): Stamp => (r.device === undefined ? { id: r.id, updatedAt: r.updatedAt } : { id: r.id, updatedAt: r.updatedAt, device: r.device });
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * A change from the server as a well-formed record, or null if it's malformed: the server may be buggy, old or
 * hostile, and a bad timestamp would poison this device's clock.
 */
function acceptChange(c: unknown, today: string): Rec | null {
  if (!isPlainObject(c) || !isValidId(c.id) || !Number.isSafeInteger(c.updatedAt) || (c.updatedAt as number) <= 0) return null;
  if (c.device !== undefined && typeof c.device !== "string") return null;
  if (tooDeep(c.data)) return null;
  const r = normaliseRecord(c, today);
  if (!r) return null;
  const rec: Rec = { id: r.id, type: r.type, data: r.data, deleted: r.deleted, updatedAt: r.updatedAt };
  if (typeof c.device === "string") rec.device = c.device;
  return rec;
}

type Reply = { epoch?: unknown; reset?: unknown; cursor?: unknown; more?: unknown; changes?: unknown; now?: unknown };
type Exchange =
  | { kind: "ok"; body: Reply }
  | { kind: "refused"; error: string }
  | { kind: "auth" };

export class Store {
  records = new Map<string, Rec>();
  version = 0;
  status: SyncStatus = { state: "idle", lastSync: null, pending: 0, rejected: 0, message: null };

  private opts: StoreOptions;
  private dirty = new Set<string>();
  /** Versions the server refused, by id. Never in `dirty`; a later edit makes the record dirty again. */
  private rejected = new Map<string, Stamp>();
  private cursor = 0;
  private epoch: string | null = null;
  /**
   * Stamped on this store's writes to break timestamp ties. Fresh for every Store, never persisted: two tabs share
   * one IndexedDB, and with a shared id their equal-timestamp edits would look like the same write.
   */
  private device = newId();
  private listeners = new Set<() => void>();
  private lastTick = 0;
  /** The server's clock minus this device's, once a reply has said (servers from before that don't). */
  private offset = 0;
  private clockKnown = false;
  /** The offset moved by more than CLOCK_JUMP since a sync last looked: unsent stamps may need correcting. */
  private clockJumped = false;
  /** For each unsent edit, the version it replaced (null: new), which a corrected timestamp must still be newer than. */
  private replaced = new Map<string, Stamp | null>();
  private syncTimer: ReturnType<typeof setTimeout> | undefined;
  private syncing: Promise<void> | null = null;
  private syncAgain = false;
  private emitQueued = false;
  private flushQueued = false;
  /** Set by close() and clearLocal(): no syncing, no saving, no onAuthLost, until open() is called again. */
  private closed = false;
  /** Bumped on every close, so a sync that started before it knows to stop even if the store is opened again. */
  private life = 0;
  private abort = new AbortController();
  // What changed since the last save; see SaveChanges.
  private pendingWrites = new Map<string, Rec>();
  private restamps = new Map<string, { rec: Rec; was: Stamp }>();
  private dirtied = new Set<string>();
  private sentStamps = new Map<string, Stamp>();
  private rejectedStamps = new Map<string, Stamp>();
  private retried = new Set<string>();
  private newHistory = false;
  /** Malformed changes from the server ignored in the last sync. */
  private dropped = 0;
  /** Records already checked against the server's limits (records are replaced, never mutated, on every edit). */
  private sendable = new WeakMap<Rec, boolean>();
  /** Records' JSON size in UTF-8 bytes, as sent. */
  private sizes = new WeakMap<Rec, number>();
  private cleanup: (() => void)[] = [];

  constructor(opts: StoreOptions) {
    this.opts = { autoSync: true, baseUrl: "", ...opts };
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  getVersion = () => this.version;

  /** Ids of the items the server refused; they stay on this device. */
  get rejectedIds(): string[] { return [...this.rejected.keys()]; }

  /** The items the server refused, for listing. */
  rejectedRecords(): RejectedRecord[] {
    return [...this.rejected.keys()].flatMap(id => {
      const r = this.records.get(id);
      if (!r) return [];
      const d = (isPlainObject(r.data) ? r.data : {}) as { title?: unknown; name?: unknown };
      const label = r.type === "task" ? d.title : d.name;
      return [{ id, type: r.type, title: typeof label === "string" ? label : "" }];
    });
  }

  /** Sends refused items again (all of them, or those named), as if they'd just been edited, and syncs. */
  retryRejected(ids?: string[]): Promise<void> {
    const which = ids ? ids.filter(id => this.rejected.has(id)) : [...this.rejected.keys()];
    for (const id of which) this.unreject(id);
    if (which.length) this.setStatus({ message: this.status.state === "error" ? this.status.message : this.note() });
    return this.sync();
  }

  /** Loads what this device already has, then starts syncing. */
  async open() {
    this.closed = false;
    this.abort = new AbortController();
    const snap = await this.opts.persistence.load();
    for (const r of snap.records) {
      this.records.set(r.id, r);
      this.seeTimestamp(r.updatedAt);
    }
    // An older version may have moved the cursor past records it couldn't read: pull everything again, once.
    this.cursor = snap.cursor > 0 && (snap.schemaCursor ?? null) !== snap.cursor ? 0 : snap.cursor;
    this.epoch = snap.epoch ?? null;
    snap.dirty.forEach(id => this.dirty.add(id));
    for (const s of snap.rejected ?? []) {
      const r = this.records.get(s.id);
      // Edited since it was refused: then it's dirty again and goes out with the next sync.
      if (r && !isNewer(r, s)) { this.rejected.set(s.id, s); this.dirty.delete(s.id); }
    }
    this.setStatus({ message: this.note() });

    if (this.opts.autoSync && typeof window !== "undefined") {
      const kick = () => { this.sync(); };
      const onVisible = () => { if (document.visibilityState === "visible") this.sync(); };
      const onOffline = () => this.setStatus({ state: "offline", message: null });
      window.addEventListener("online", kick);
      window.addEventListener("focus", kick);
      window.addEventListener("offline", onOffline);
      document.addEventListener("visibilitychange", onVisible);
      const interval = setInterval(kick, 30_000);
      this.cleanup.push(() => {
        window.removeEventListener("online", kick);
        window.removeEventListener("focus", kick);
        window.removeEventListener("offline", onOffline);
        document.removeEventListener("visibilitychange", onVisible);
        clearInterval(interval);
      });
      this.sync();
    }
  }

  /**
   * Stops syncing and closes storage, first writing anything still queued for it. A sync in flight is abandoned: its
   * request is aborted, and whatever it gets back (a 401 for a token a password change just revoked, say) is ignored.
   */
  close() {
    this.flush();
    this.stop();
    this.opts.persistence.close?.();
  }

  private stop() {
    this.cleanup.forEach(f => f());
    this.cleanup = [];
    clearTimeout(this.syncTimer);
    this.closed = true;
    this.life++;
    this.flushQueued = false;
    this.abort.abort();
  }

  /**
   * Stops syncing and deletes this account's local database. Refuses (throws, changing nothing) while storage holds
   * edits that haven't reached the server or items the server refused, from this tab or any other, unless `force`.
   * If other tabs hold the database open, it's deleted once they close, and the result says so. The in-memory records
   * stay until the Store is dropped.
   */
  async clearLocal(opts: { force?: boolean } = {}): Promise<ClearResult> {
    const { persistence } = this.opts;
    if (!persistence.clear) throw new Error("This storage can't be cleared.");
    if (!opts.force) {
      this.flush();
      const stored = await (persistence.pending ? persistence.pending() : persistence.load());
      const dirty = new Set([...stored.dirty, ...this.dirty]);
      const rejected = new Set([...(stored.rejected ?? []).map(s => s.id), ...this.rejected.keys()]);
      for (const id of rejected) dirty.delete(id);
      if (dirty.size || rejected.size) {
        const parts: string[] = [];
        if (dirty.size) parts.push(`${plural(dirty.size, "change", "changes")} on this device ${dirty.size === 1 ? "hasn't" : "haven't"} synced`);
        if (rejected.size) parts.push(`${plural(rejected.size, "item", "items")} couldn't sync`);
        throw new Error(`This device's data wasn't deleted: ${parts.join(" and ")}, and deleting would lose ${dirty.size + rejected.size === 1 ? "it" : "them"}.`);
      }
    }
    this.stop();
    const result = await persistence.clear();
    if (result && result.blocked)
      return { cleared: false, reason: "Other tabs of this app are still open, so this device's data will be deleted when they're closed." };
    return { cleared: true };
  }

  get<T>(id: string | null | undefined): Rec<T> | undefined {
    const r = id ? this.records.get(id) : undefined;
    return r && !r.deleted ? (r as Rec<T>) : undefined;
  }

  create<T extends object>(type: RecordType, data: T, id: string = newId()): string {
    this.write({ id, type, data, deleted: false });
    return id;
  }

  update<T extends object>(id: string, patch: Partial<T>) {
    const r = this.records.get(id);
    if (!r) return;
    this.write({ id, type: r.type, data: { ...(r.data as T), ...patch }, deleted: r.deleted });
  }

  setDeleted(ids: string[], deleted: boolean) {
    for (const id of ids) {
      const r = this.records.get(id);
      if (r && r.deleted !== deleted) this.write({ id, type: r.type, data: r.data, deleted });
    }
  }

  /** Writes a whole record as a new edit (used by import). */
  put(rec: Omit<Rec, "updatedAt">) {
    this.write({ id: rec.id, type: rec.type, data: rec.data, deleted: rec.deleted });
  }

  private now() { return (this.opts.now ?? Date.now)(); }
  /** This device's clock, corrected by the server's once a reply has carried it. */
  private clock() { return this.now() + this.offset; }
  /** The latest updatedAt the server takes now, as far as this device can tell. */
  private serverLimit() { return this.clock() + SERVER_AHEAD; }

  /** Strictly increasing, and (until the server's clock is known) ahead of anything this device has seen. */
  private tick() {
    this.lastTick = Math.max(this.clock(), this.lastTick + 1);
    return this.lastTick;
  }

  /**
   * Moves the clock past a timestamp seen elsewhere, but never more than MAX_AHEAD past this device's clock: a
   * far-future one would otherwise stop tick() increasing (1e300 + 1 === 1e300), or push it past safe integers. Once
   * the server's clock is known, edits are kept newer than what they replace by stampAfter instead.
   */
  private seeTimestamp(t: unknown) {
    if (this.clockKnown) return;
    if (typeof t === "number" && Number.isSafeInteger(t)) this.lastTick = Math.max(this.lastTick, Math.min(t, this.clock() + MAX_AHEAD));
  }

  /**
   * The stamp for an edit replacing `prev`: the clock's tick, but always newer than `prev`, so an edit is never lost to
   * the version it replaces (e.g. one stamped by a device whose clock is ahead). If `prev` sits exactly at the server's
   * future limit, the edit ties with it and wins on device id instead of being refused. One stamped past the limit can
   * only be replaced by an edit the server refuses for now; that edit is set aside, visibly, rather than lost.
   */
  private stampAfter(prev: Pick<Rec, "updatedAt" | "device"> | null | undefined): { updatedAt: number; device: string } {
    const t = this.tick();
    if (!prev || t > prev.updatedAt) return { updatedAt: t, device: this.device };
    const limit = this.serverLimit();
    if (prev.updatedAt === limit) {
      const device = deviceAfter(prev.device ?? "", this.device);
      if (device) return { updatedAt: prev.updatedAt, device };
    }
    return { updatedAt: prev.updatedAt + 1, device: this.device };
  }

  /** Takes in the server's clock from a reply: `sentAt`/`receivedAt` bracket the request on this device's clock. */
  private learnClock(serverNow: unknown, sentAt: number, receivedAt: number) {
    if (!Number.isSafeInteger(serverNow) || (serverNow as number) <= 0) return;
    const offset = Math.round((serverNow as number) - (sentAt + receivedAt) / 2);
    const was = this.offset;
    this.offset = offset;
    this.clockKnown = true;
    if (Math.abs(offset - was) > CLOCK_JUMP) {
      this.clockJumped = true;
      // Ticks from a clock that ran ahead would keep every later stamp that far ahead.
      if (offset < was) this.lastTick = Math.min(this.lastTick, this.clock());
    }
  }

  private write(edit: Omit<Rec, "updatedAt" | "device">) {
    const prev = this.records.get(edit.id);
    const rec: Rec = { ...edit, ...this.stampAfter(prev) };
    if (!this.dirty.has(rec.id) && !this.replaced.has(rec.id)) this.replaced.set(rec.id, prev ? stampOf(prev) : null);
    this.records.set(rec.id, rec);
    this.dirty.add(rec.id);
    this.dirtied.add(rec.id);
    this.rejected.delete(rec.id);
    this.retried.delete(rec.id);
    this.persist(rec);
    this.setStatus({ message: this.status.state === "error" ? this.status.message : this.note() });
    if (this.opts.autoSync) this.scheduleSync(800);
  }

  private persist(rec?: Rec) {
    if (rec) this.pendingWrites.set(rec.id, rec);
    if (this.flushQueued || this.closed) return;
    this.flushQueued = true;
    queueMicrotask(() => this.flush());
  }

  /** Writes what persist() queued, now rather than at the end of this task. */
  private flush() {
    if (!this.flushQueued || this.closed) return;
    this.flushQueued = false;
    const changes: SaveChanges = {
      records: [...this.pendingWrites.values()],
      restamped: [...this.restamps.values()],
      cursor: this.cursor,
      meta: { epoch: this.epoch },
      newHistory: this.newHistory,
      dirty: [...this.dirtied],
      sent: [...this.sentStamps.values()],
      rejected: [...this.rejectedStamps.values()],
      retried: [...this.retried],
    };
    this.pendingWrites.clear();
    this.restamps.clear();
    this.dirtied.clear();
    this.sentStamps.clear();
    this.rejectedStamps.clear();
    this.retried.clear();
    this.newHistory = false;
    this.opts.persistence.save(changes);
  }

  private emit() {
    if (this.emitQueued) return;
    this.emitQueued = true;
    queueMicrotask(() => {
      this.emitQueued = false;
      this.version++;
      this.listeners.forEach(f => f());
    });
  }

  private setStatus(patch: Partial<SyncStatus>) {
    this.status = { ...this.status, ...patch, pending: this.dirty.size, rejected: this.rejected.size };
    this.emit();
  }

  /** The status line for a sync that went through: what didn't, and whether this device's clock is off. */
  private note(): string | null {
    const parts: string[] = [];
    if (this.rejected.size) parts.push(`${plural(this.rejected.size, "item", "items")} couldn't sync`);
    if (this.dropped) parts.push(`${plural(this.dropped, "damaged change", "damaged changes")} from the server ignored`);
    const lines: string[] = [];
    const skew = Math.abs(this.offset);
    if (this.clockKnown && skew > HOUR) {
      const amount = skew >= 2 * DAY ? plural(Math.round(skew / DAY), "day", "days") : plural(Math.round(skew / HOUR), "hour", "hours");
      lines.push(`This device's clock is ${amount} ${this.offset < 0 ? "ahead" : "behind"}; times are corrected using the server's clock.`);
    }
    if (parts.length) lines.push(`${parts.join("; ")}.`);
    return lines.length ? lines.join(" ") : null;
  }

  scheduleSync(ms: number) {
    clearTimeout(this.syncTimer);
    if (this.closed) return;
    this.syncTimer = setTimeout(() => this.sync(), ms);
  }

  /** Pushes local changes and pulls remote ones. Resolves when this device is caught up (or failed). */
  sync(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.syncing) {
      this.syncAgain = true;
      return this.syncing;
    }
    this.syncing = this.runSync().finally(() => {
      this.syncing = null;
      if (this.syncAgain) { this.syncAgain = false; if (!this.closed) this.sync(); }
    });
    return this.syncing;
  }

  /** Sets a record aside: the server can't take this version, so it isn't sent again until it's edited. */
  private reject(r: Rec) {
    this.dirty.delete(r.id);
    this.rejected.set(r.id, stampOf(r));
    this.rejectedStamps.set(r.id, stampOf(r));
    this.sentStamps.delete(r.id);
    this.persist();
  }

  /** Undoes reject(): the record is sent again. */
  private unreject(id: string) {
    this.rejected.delete(id);
    this.rejectedStamps.delete(id);
    this.retried.add(id);
    this.dirty.add(id);
    this.dirtied.add(id);
    this.persist();
  }

  /**
   * Gives an unsent edit stamped past the server's limit by a clock now known to be ahead a stamp by the server's
   * clock, still newer than the version it replaced. The record object is replaced, so a batch holding the old one
   * is stale.
   */
  private restamp(r: Rec): Rec {
    const limit = this.serverLimit();
    if (!this.clockKnown || r.updatedAt <= limit) return r;
    const s = this.stampAfter(this.replaced.get(r.id));
    if (s.updatedAt > limit) return r;
    const rec = { ...r, ...s };
    this.records.set(rec.id, rec);
    const queued = this.restamps.get(rec.id);
    this.restamps.set(rec.id, { rec, was: queued ? queued.was : stampOf(r) });
    this.pendingWrites.delete(rec.id);
    this.persist();
    this.emit();
    return rec;
  }

  /** The next dirty records to send. Ones the server would refuse anyway are set aside here, without asking it. */
  private nextBatch(): { batch: Rec[]; full: boolean } {
    const batch: Rec[] = [];
    let bytes = 64; // the request around the changes
    for (const id of this.dirty) {
      let r = this.records.get(id);
      if (!r) continue;
      r = this.restamp(r);
      let ok = this.sendable.get(r);
      if (ok === undefined) this.sendable.set(r, ok = withinLimits(r));
      if (!ok) { this.reject(r); continue; }
      let size = this.sizes.get(r);
      if (size === undefined) this.sizes.set(r, size = utf8Length(JSON.stringify(r)) + 1);
      if (batch.length && bytes + size > BATCH_BYTES) return { batch, full: true };
      batch.push(r);
      bytes += size;
      if (batch.length === BATCH) return { batch, full: true };
    }
    return { batch, full: false };
  }

  /** One request: sends `changes`, and the reply carries the next page of remote changes. */
  private async exchange(changes: Rec[]): Promise<Exchange> {
    let res: Response;
    const sentAt = this.now();
    try {
      res = await fetch(`${this.opts.baseUrl}/api/sync`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.opts.token}` },
        body: JSON.stringify({ epoch: this.epoch, cursor: this.cursor, changes }),
        signal: this.abort.signal,
      });
    } catch {
      throw new Error("Can't reach the sync server. Changes are saved on this device.");
    }
    if (res.status === 401) return { kind: "auth" };
    const body = await res.json().catch(() => ({}));
    if (isPlainObject(body)) this.learnClock(body.now, sentAt, this.now());
    const error = typeof body?.error === "string" && body.error ? body.error : `Sync failed with status ${res.status}.`;
    // 400 and 413 refuse what was sent; anything else is the server's own trouble.
    if (res.status === 400 || res.status === 413) return { kind: "refused", error };
    if (!res.ok) throw new Error(error);
    if (!isPlainObject(body)) throw new Error("The sync server sent a reply this app can't read.");
    return { kind: "ok", body };
  }

  /** Takes in one accepted reply. Returns whether to start over (reset) and whether the server has more. */
  private receive(sent: Rec[], body: Reply) {
    // A server without epochs sends none; keep whatever we had so its sync still works.
    if (typeof body.epoch === "string" && body.epoch !== this.epoch) { this.epoch = body.epoch; this.newHistory = true; }
    if (body.reset) {
      // The server's data was restored or replaced. Re-upload everything this device has (except what it refused).
      this.cursor = 0;
      this.newHistory = true;
      for (const id of this.records.keys()) if (!this.rejected.has(id)) { this.dirty.add(id); this.dirtied.add(id); }
      this.persist();
      return { reset: true, more: true };
    }
    if (!Array.isArray(body.changes) || !Number.isSafeInteger(body.cursor) || (body.cursor as number) < 0)
      throw new Error("The sync server sent a reply this app can't read.");
    // The server took these, or skipped them as older than what it has; then its version is among the changes (it
    // echoes it, or this device hasn't pulled it yet) and replaces this one below.
    for (const r of sent) {
      if (this.records.get(r.id) !== r) continue;
      this.dirty.delete(r.id);
      this.replaced.delete(r.id);
      this.sentStamps.set(r.id, stampOf(r));
    }
    const today = toDateStr(new Date(this.now()));
    for (const raw of body.changes) {
      const c = acceptChange(raw, today);
      if (!c) { this.dropped++; continue; }
      this.seeTimestamp(c.updatedAt);
      const local = this.records.get(c.id);
      if (!local || isNewer(c, local)) {
        this.records.set(c.id, c);
        this.pendingWrites.set(c.id, c);
        this.restamps.delete(c.id);
        // The refused version is gone; this one came from the server, so there's nothing to send, here or in storage
        // (unless another tab stored a newer edit).
        this.rejected.delete(c.id);
        this.dirty.delete(c.id);
        this.replaced.delete(c.id);
        this.sentStamps.set(c.id, stampOf(c));
      }
    }
    this.cursor = body.cursor as number;
    this.persist();
    return { reset: false, more: !!body.more };
  }

  private async runSync() {
    if (this.closed) return;
    if (isOffline()) { this.setStatus({ state: "offline", message: null }); return; }
    const life = this.life;
    const gone = () => this.closed || this.life !== life;
    this.setStatus({ state: "syncing" });
    this.dropped = 0;
    try {
      // Parts of a refused batch still to send. The server refuses a whole batch for one bad record, so a refused
      // batch is split in halves until each bad record is alone, and those are set aside: the rest still syncs.
      const parts: Rec[][] = [];
      let serverWorks = false;
      // Whether the batch being sent (whole or in parts) was full, so more dirty records may wait behind it.
      let wasFull = false;
      // Records refused alone this sync. If they're all refused with the same message, the trouble isn't in them.
      const alone: Rec[] = [];
      let sameError: string | null | false = null;
      let done = false;
      for (let round = 0; round < ROUNDS; round++) {
        if (!parts.length) {
          const next = this.nextBatch();
          wasFull = next.full;
          parts.push(next.batch);
        }
        const sent = parts.shift()!;
        const reply = await this.exchange(sent);
        if (gone()) return;
        if (reply.kind === "auth") { this.opts.onAuthLost?.(); return; }
        // This device's clock turned out to be off: correct unsent stamps before sending (or blaming) them.
        const jumped = this.clockJumped;
        this.clockJumped = false;
        if (reply.kind === "refused") {
          if (jumped) { parts.length = 0; continue; }
          // Only blame the records if the server takes a request without them; otherwise the trouble is elsewhere.
          // Its reply also carries its clock, which may show that this device's stamps are what it refuses.
          if (!serverWorks && sent.length) {
            const probe = await this.exchange([]);
            if (gone()) return;
            if (probe.kind === "auth") { this.opts.onAuthLost?.(); return; }
            if (probe.kind === "ok") {
              serverWorks = true;
              const probeJumped = this.clockJumped;
              this.clockJumped = false;
              if (this.receive([], probe.body).reset || probeJumped) { parts.length = 0; continue; }
            }
          }
          if (!serverWorks || sent.length === 0) throw new Error(reply.error);
          if (sent.length > 1) {
            const half = Math.ceil(sent.length / 2);
            parts.unshift(sent.slice(0, half), sent.slice(half));
            continue;
          }
          alone.push(sent[0]);
          sameError = sameError === null ? reply.error : sameError === reply.error ? sameError : false;
          if (alone.length > 1 && sameError) {
            for (const r of alone) if (this.rejected.get(r.id)?.updatedAt === r.updatedAt) this.unreject(r.id);
            throw new Error(reply.error);
          }
          this.reject(sent[0]);
          continue;
        }
        serverWorks = true;
        const { reset, more } = this.receive(sent, reply.body);
        if (reset || jumped) { parts.length = 0; continue; }
        // Edits typed while this request was out go with the next sync, as before.
        if (!more && parts.length === 0 && !wasFull) { done = true; break; }
      }
      if (!done) throw new Error("Sync couldn't finish; it will try again shortly.");
      this.setStatus({ state: "idle", lastSync: Date.now(), message: this.note() });
    } catch (e) {
      if (gone()) return;
      this.setStatus({ state: isOffline() ? "offline" : "error", message: e instanceof Error ? e.message : String(e) });
      if (this.opts.autoSync) {
        // Back off: a sync asked for meanwhile waits for this retry rather than hammering the server now.
        this.syncAgain = false;
        this.scheduleSync(15_000);
      }
    }
  }
}
