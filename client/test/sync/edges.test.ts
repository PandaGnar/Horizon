// Re-test: client sync edge cases (timestamp boundary, bisect round cap, revoked token after close).
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import type { Rec } from "../../src/types.ts";

const DAY = 86_400_000;
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

/** A last-write-wins fake of the real server: keeps a change only if it's newer, as server/app.mjs does. */
function lwwServer(serverNow: () => number, refuse: (c: Rec) => boolean = () => false) {
  const rows = new Map<string, { seq: number; c: Rec }>();
  let seq = 0;
  let requests = 0;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    requests++;
    const body = JSON.parse(init.body as string) as { cursor: number; changes: Rec[] };
    if (body.changes.some(c => c.updatedAt > serverNow() + 30 * DAY || refuse(c))) return json(400, { error: "malformed" });
    for (const c of body.changes) {
      const old = rows.get(c.id)?.c;
      if (old && !(c.updatedAt > old.updatedAt || (c.updatedAt === old.updatedAt && (c.device ?? "") > (old.device ?? "")))) continue;
      rows.set(c.id, { seq: ++seq, c });
    }
    const changes = [...rows.values()].filter(r => r.seq > body.cursor).sort((a, b) => a.seq - b.seq).map(r => r.c);
    return json(200, { epoch: "e1", cursor: seq, more: false, reset: false, changes });
  }) as typeof fetch;
  return {
    get: (id: string) => rows.get(id)?.c,
    plant(c: Rec) { rows.set(c.id, { seq: ++seq, c }); },
    get requests() { return requests; },
  };
}

// Severity: MEDIUM (silent data loss).
// Attack: a record arrives stamped exactly at the server's limit, now + 30 days (a leaked token, or simply a device
// whose clock runs a month fast; the server accepts it). This device moves its clock only to now + 29 days, so every
// later edit of that record is stamped *older* than the copy it replaces.
// Impact: for up to 30 days, edits to that record are dropped by last-write-wins everywhere: IndexedDB (mergeSave
// skips the "older" version, so a reload undoes the edit) and the server (which skips it but answers 200, so the
// device marks it synced). No error is shown. An attacker can freeze any record this way.
// Intended: an edit is always stamped later than the version it replaces (e.g. max(tick(), r.updatedAt + 1)), and
// the client's and server's future limits agree, so a local edit always wins and is stored and synced.
test("an edit to a record stamped at the server's 30-day limit is kept and synced", async () => {
  const now = Date.UTC(2026, 10, 2);
  const server = lwwServer(() => now);
  server.plant({ id: "x", type: "task", data: { title: "frozen" }, deleted: false, updatedAt: now + 30 * DAY, device: "evil" });
  const disk = memoryPersistence();
  const a = new Store({ token: "t", baseUrl: "http://fake.invalid", persistence: disk, autoSync: false, now: () => now });
  await a.open();
  await a.sync();
  assert.equal((a.get<{ title: string }>("x")!.data).title, "frozen");

  a.update("x", { title: "my edit" });
  await a.sync();
  assert.equal(a.status.pending, 0, "the device believes the edit synced");
  assert.equal((disk.snapshot().records.find(r => r.id === "x")!.data as { title: string }).title, "my edit", "the edit isn't stored on this device");
  assert.equal((server.get("x")!.data as { title: string }).title, "my edit", "the server kept the old version");
});

// Severity: LOW.
// Attack/fault: the server refuses every record of a full batch for a reason the client can't check (its updatedAt
// is past the server's 30-day limit because this device's clock is ahead, a type an older server lacks, a proxy's
// 400). Bisecting 2000 refusals takes ~4000 requests, but runSync stops at 1000 rounds.
// Impact: each sync fires 1000 requests in a burst (every 30 s, per tab), then reports "idle" with no message:
// the records are neither synced nor set aside, and the user isn't told.
// Intended: a sync that stops at the round cap reports an error (and backs off), or the batch is bisected within the
// cap (e.g. by setting aside a whole refused part after a depth limit).
test("a sync that runs out of bisect rounds doesn't report success", async () => {
  const now = Date.UTC(2026, 10, 2);
  const server = lwwServer(() => now, c => c.id !== "probe");
  const a = new Store({ token: "t", baseUrl: "http://fake.invalid", persistence: memoryPersistence(), autoSync: false, now: () => now });
  for (let i = 0; i < 2000; i++) a.create("task", { title: `t${i}` });
  await a.sync();
  assert.ok(a.status.state !== "idle" || a.status.pending === 0,
    `state "${a.status.state}" with ${a.status.pending} records neither synced nor set aside after ${server.requests} requests`);
});

// Severity: LOW (session race on password change).
// Attack/race: the user changes the password while a sync is in flight (or a multi-page sync is mid-way). The app
// makes a new Store for the new token and closes the old one, but close() doesn't stop the old Store's sync: its next
// request carries the revoked token, gets 401, and calls onAuthLost, which (main.tsx) clears the *new* session.
// Impact: changing the password signs the user out, leaving the fresh token unused and (because onAuthLost doesn't
// run clearLocal) all data on the device; a revoked token racing ahead of the new one decides the UI state.
// Intended: once closed, a Store neither calls onAuthLost nor touches storage; its in-flight sync is abandoned.
test("a Store closed mid-sync doesn't report its revoked token as a lost session", async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  globalThis.fetch = (async () => { await gate; return json(401, { error: "Your session has ended." }); }) as typeof fetch;
  let lost = 0;
  const old = new Store({ token: "old", baseUrl: "http://fake.invalid", persistence: memoryPersistence(), autoSync: false, onAuthLost: () => { lost++; } });
  await old.open();
  old.create("task", { title: "typed just before the password change" });
  const syncing = old.sync();
  old.close(); // the password dialog swapped in the new session
  release();
  await syncing;
  assert.equal(lost, 0, "the closed Store signed the user out");
});
