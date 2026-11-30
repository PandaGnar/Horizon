// Security: malicious or awkward backup files, and backups of data that arrived through sync.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore -- plain JS test helper shared with the server tests
import { startServer } from "../../../server/test/helpers.mjs";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { addTask, addProject } from "../../src/ops.ts";
import { exportData, importData } from "../../src/backup.ts";

type Server = Awaited<ReturnType<typeof startServer>>;

function device(base: string, token: string) {
  const store = new Store({ token, baseUrl: base, persistence: memoryPersistence(), autoSync: false });
  return { store, model: () => buildModel(store.records.values()) };
}

const backup = (records: unknown[]) => JSON.stringify({ app: "horizon", version: 1, exportedAt: "2026-11-02T00:00:00.000Z", records });

describe("hostile backups", () => {
  let s: Server;
  before(async () => { s = await startServer({ allowSignup: true }); });
  after(() => s.close());

  // SEVERITY: MEDIUM (one crafted record in a backup file permanently stops this device syncing).
  // Attack: a backup with a record whose id is longer than 64 characters. importData accepts any non-empty string id,
  // but the server refuses the whole sync batch ("A change in this sync is malformed") when any change has a longer
  // id. The bad record stays dirty and is resent first in every batch.
  // Impact: no edit made on this device reaches the server again; the sync error never clears. Edits stay only in
  // this browser's IndexedDB, where they can be lost.
  // Intended: import validates records against the server's limits (id length, type, size) and refuses the file, or
  // sync isolates records the server rejects so the rest still go through.
  test("an over-long id in a backup doesn't wedge sync for everything else", async () => {
    const token = await s.signup("longid@example.com");
    const a = device(s.base, token);
    importData(a.store, backup([{ id: "x".repeat(65), type: "task", data: { title: "from the file" } }]));
    await a.store.sync().catch(() => {});
    addTask(a.store, a.model(), { title: "typed afterwards" });
    await a.store.sync();

    const b = device(s.base, token);
    await b.store.sync();
    assert.ok([...b.model().tasks.values()].some(t => t.data.title === "typed afterwards"),
      `a later edit never synced; device A says: ${a.store.status.message}`);
  });

  // SEVERITY: MEDIUM (same mechanism, through size instead of id).
  // Attack: a backup containing one action with a 9 MB note. The server caps request bodies at 8 MB and the client
  // always sends the oldest 2000 dirty records together, so every sync is refused with 413.
  // Impact and intended behaviour as above (import should cap record size, or sync should split/skip oversize
  // records).
  test("an oversized record in a backup doesn't wedge sync for everything else", async () => {
    const token = await s.signup("huge@example.com");
    const a = device(s.base, token);
    importData(a.store, backup([{ id: "big", type: "task", data: { title: "huge", note: "x".repeat(9 * 1024 * 1024) } }]));
    await a.store.sync().catch(() => {});
    addTask(a.store, a.model(), { title: "typed afterwards" });
    await a.store.sync();

    const b = device(s.base, token);
    await b.store.sync();
    assert.ok([...b.model().tasks.values()].some(t => t.data.title === "typed afterwards"),
      `a later edit never synced; device A says: ${a.store.status.message}`);
  });

  // SEVERITY: MEDIUM (same outcome, through nesting depth).
  // Attack: a backup whose action carries an extra field nested 100,000 arrays deep. normaliseTask keeps unknown
  // fields (`...d`), so it's imported as-is. Serialising it overflows the stack: JSON.stringify in every sync
  // request, and structured clone when IndexedDB stores it (so the record and the rest of that write batch don't
  // reach disk either).
  // Impact: every sync on this device fails from now on; later edits never leave the device.
  // Intended: import drops unknown fields (or caps depth/size) so a record that can't be serialised never gets in.
  test("a deeply nested field in a backup doesn't wedge sync for everything else", async () => {
    const token = await s.signup("deep@example.com");
    // No-op persistence: memoryPersistence's structuredClone would throw the same overflow from a microtask.
    const a = { store: new Store({ token, baseUrl: s.base, persistence: { load: async () => ({ records: [], cursor: 0, dirty: [] }), save() {} }, autoSync: false }) };
    const model = () => buildModel(a.store.records.values());
    const deep = "[".repeat(100_000) + "]".repeat(100_000);
    importData(a.store, `{"app":"horizon","version":1,"records":[{"id":"deep","type":"task","data":{"title":"deep","x":${deep}}}]}`);
    await a.store.sync().catch(() => {});
    addTask(a.store, model(), { title: "typed afterwards" });
    await a.store.sync();

    const b = device(s.base, token);
    await b.store.sync();
    assert.ok([...b.model().tasks.values()].some(t => t.data.title === "typed afterwards"),
      `a later edit never synced; device A says: ${a.store.status.message}`);
  });

  // SEVERITY: MEDIUM (backups silently become unrestorable).
  // Attack: a record without a title (e.g. data: {}) syncs in from another device, an older version, or a hostile
  // server; the server accepts any object as data. The app shows it fine ("Untitled action"), but exportData writes
  // records' raw data while importData refuses the whole file if any task lacks a string title.
  // Impact: every backup exported from now on fails to import with "Some of its records are damaged", and the user
  // only finds out when they need to restore.
  // Intended: export writes normalised records (as the model sees them), so its own output always imports.
  test("an export always imports again, even with a damaged record synced in", async () => {
    const token = await s.signup("untitled@example.com");
    const sent = await s.call("POST", "/api/sync", { cursor: 0, changes: [{ id: "odd", type: "task", data: {}, deleted: false, updatedAt: 5 }] }, token);
    assert.equal(sent.status, 200);
    const a = device(s.base, token);
    addTask(a.store, a.model(), { title: "Call Dana" });
    await a.store.sync();
    const file = exportData(a.store);

    const fresh = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
    assert.doesNotThrow(() => importData(fresh, file));
  });

  // SEVERITY: LOW (needs the user to import a crafted file; damage is to the user's own structure).
  // Attack: a backup record reuses the id of one of the user's projects (ids are visible in any export) but with
  // type "task". Import "replaces the same item", so the project silently becomes an inbox action and every action in
  // it is shown loose in the inbox; the project record (name, dates, review settings) is overwritten for good.
  // Impact: a project's identity and settings are destroyed by an import that looked harmless; there's no undo.
  // Intended: import refuses (or skips with a message) records whose type differs from the existing record's type.
  test("importing can't turn an existing project into an action", () => {
    const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
    const model = () => buildModel(store.records.values());
    const p = addProject(store, model(), { name: "Kitchen" });
    addTask(store, model(), { title: "Buy paint", projectId: p });
    try {
      importData(store, backup([{ id: p, type: "task", data: { title: "Not a project any more" } }]));
    } catch { /* refusing the file is fine too */ }
    assert.equal(store.get(p)?.type, "project");
    assert.equal(model().projects.get(p)?.data.name, "Kitchen");
  });
});
