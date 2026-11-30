// IndexedDB persistence: one "records" store keyed by id, one "meta" key-value store.
// Several tabs share the database, so a save reads what's stored and merges its changes in, all in one transaction.
import type { Rec } from "./types.ts";
import { mergeSave, type Persistence, type Snapshot, type Stamp } from "./store.ts";

/** How long clear() waits for other tabs to let go of the database before saying it's still pending. */
const BLOCKED_WAIT = 2000;

function openDb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("records", { keyPath: "id" });
      req.result.createObjectStore("meta");
    };
    req.onsuccess = () => {
      const db = req.result;
      // Another tab deleting the database (signing out) waits for every connection; this one lets go at once.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

function request<T>(req: IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result as T);
    req.onerror = () => reject(req.error);
  });
}

export function idbPersistence(name: string): Persistence {
  let db: IDBDatabase | null = null;
  const adopt = (d: IDBDatabase) => {
    db = d;
    // Closed for another tab's deletion: later saves are dropped, as after clear().
    d.onversionchange = () => { d.close(); if (db === d) db = null; };
  };
  return {
    async load(): Promise<Snapshot> {
      // Loading again (clearLocal checking what's unsynced) replaces the connection rather than leaking one, which
      // would hold up a deletion.
      db?.close();
      db = null;
      adopt(await openDb(name));
      const tx = db!.transaction(["records", "meta"]);
      const meta = tx.objectStore("meta");
      const [records, cursor, dirty, epoch, rejected, schemaCursor] = await Promise.all([
        request<Rec[]>(tx.objectStore("records").getAll()),
        request<number | undefined>(meta.get("cursor")),
        request<string[] | undefined>(meta.get("dirty")),
        request<string | null | undefined>(meta.get("epoch")),
        request<Stamp[] | undefined>(meta.get("rejected")),
        request<number | null | undefined>(meta.get("schemaCursor")),
      ]);
      return { records, cursor: cursor ?? 0, dirty: dirty ?? [], epoch: epoch ?? null, rejected: rejected ?? [], schemaCursor: schemaCursor ?? null };
    },
    async pending() {
      // A fresh read, after any save this tab queued (transactions on one database run in order), and other tabs'.
      const own = db === null;
      const d = db ?? await openDb(name);
      try {
        const meta = d.transaction("meta").objectStore("meta");
        const [dirty, rejected] = await Promise.all([
          request<string[] | undefined>(meta.get("dirty")),
          request<Stamp[] | undefined>(meta.get("rejected")),
        ]);
        return { dirty: dirty ?? [], rejected: rejected ?? [] };
      } finally {
        if (own) d.close();
      }
    },
    save(changes) {
      if (!db) return;
      const tx = db.transaction(["records", "meta"], "readwrite");
      const store = tx.objectStore("records");
      const meta = tx.objectStore("meta");
      // Read what this save depends on, then write from the last read's callback, inside the same transaction:
      // another tab's save lands wholly before or after this one.
      const ids = new Set([...changes.records, ...(changes.restamped ?? []).map(x => x.rec), ...changes.sent, ...changes.rejected].map(r => r.id));
      const state = { records: new Map<string, Rec>(), cursor: 0, epoch: null as string | null, dirty: new Set<string>(), rejected: new Map<string, Stamp>(), schemaCursor: null as number | null };
      let waiting = ids.size + 5;
      const read = <T>(req: IDBRequest, use: (v: T) => void) => {
        req.onsuccess = () => {
          use(req.result as T);
          if (--waiting === 0) write();
        };
      };
      for (const id of ids) read<Rec | undefined>(store.get(id), r => { if (r) state.records.set(id, r); });
      read<number | undefined>(meta.get("cursor"), c => { state.cursor = c ?? 0; });
      read<string | null | undefined>(meta.get("epoch"), e => { state.epoch = e ?? null; });
      read<string[] | undefined>(meta.get("dirty"), d => { state.dirty = new Set(d ?? []); });
      read<Stamp[] | undefined>(meta.get("rejected"), r => { state.rejected = new Map((r ?? []).map(s => [s.id, s])); });
      read<number | null | undefined>(meta.get("schemaCursor"), v => { state.schemaCursor = v ?? null; });

      function write() {
        for (const r of mergeSave(state, changes)) {
          // One that can't be stored (e.g. nested too deeply to clone) stays in memory only; the rest still land.
          try { store.put(r); } catch { /* skipped */ }
        }
        meta.put(state.cursor, "cursor");
        meta.put(state.epoch, "epoch");
        meta.put([...state.dirty], "dirty");
        meta.put([...state.rejected.values()], "rejected");
        meta.put(state.schemaCursor, "schemaCursor");
      }
    },
    /**
     * Closes this tab's connection, then deletes the database. Other tabs close theirs when asked (onversionchange);
     * one that doesn't (an old version of the app still open) holds the deletion up until it closes. Rather than
     * wait for that, this resolves `{ blocked: true }` after BLOCKED_WAIT, and the deletion finishes later by itself.
     */
    async clear() {
      db?.close();
      db = null;
      return new Promise<{ blocked?: boolean }>((resolve, reject) => {
        const req = indexedDB.deleteDatabase(name);
        let timer: ReturnType<typeof setTimeout> | undefined;
        req.onsuccess = () => { clearTimeout(timer); resolve({}); };
        req.onerror = () => { clearTimeout(timer); reject(req.error); };
        req.onblocked = () => { timer ??= setTimeout(() => resolve({ blocked: true }), BLOCKED_WAIT); };
      });
    },
    // Writes still arriving after close (a sync finishing late) are dropped; the next open loads from here.
    close() { db?.close(); db = null; },
  };
}
