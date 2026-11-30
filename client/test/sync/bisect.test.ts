// Splitting refused batches: when to stop, and how large a batch may be.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Store, memoryPersistence } from "../../src/store.ts";
import type { Rec } from "../../src/types.ts";
import { json } from "../support/fake-server.ts";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const newStore = () => new Store({ token: "t", baseUrl: "http://x.invalid", persistence: memoryPersistence(), autoSync: false });
const ok = () => json(200, { epoch: "e", cursor: 0, more: false, reset: false, changes: [] });

// Ported from the reviewer's bisect probe: every record is refused with the same message (e.g. a proxy's 400, or a
// rule this client can't check), so bisecting would cost ~4000 requests and set aside records that aren't at fault.
test("refusals that all give the same message stop the bisect: an error, nothing set aside", async () => {
  let requests = 0;
  globalThis.fetch = (async (_u: string, init: RequestInit) => {
    requests++;
    return JSON.parse(init.body as string).changes.length ? json(400, { error: "malformed: updatedAt" }) : ok();
  }) as typeof fetch;
  const s = newStore();
  for (let i = 0; i < 2000; i++) s.create("task", { title: `t${i}` });
  await s.sync();
  assert.equal(s.status.state, "error");
  assert.equal(s.status.message, "malformed: updatedAt");
  assert.equal(s.status.rejected, 0);
  assert.equal(s.status.pending, 2000);
  assert.ok(requests < 40, `${requests} requests`);
});

test("refusals with different messages are each set aside", async () => {
  globalThis.fetch = (async (_u: string, init: RequestInit) => {
    const bad = (JSON.parse(init.body as string).changes as Rec[]).find(c => (c.data as { title: string }).title.startsWith("bad"));
    return bad ? json(400, { error: `The change to "${bad.id}" is malformed.` }) : ok();
  }) as typeof fetch;
  const s = newStore();
  for (const t of ["a", "bad1", "b", "bad2", "c", "bad3"]) s.create("task", { title: t });
  await s.sync();
  assert.equal(s.status.state, "idle", String(s.status.message));
  assert.equal(s.status.rejected, 3);
  assert.equal(s.status.pending, 0);
});

test("a sync that hits the round cap reports an error and backs off, never idle", async () => {
  // Distinct messages, so the bisect can't stop early: 2000 bad records need ~4000 rounds.
  let requests = 0;
  globalThis.fetch = (async (_u: string, init: RequestInit) => {
    requests++;
    const changes = JSON.parse(init.body as string).changes as Rec[];
    return changes.length ? json(400, { error: `The change to "${changes[0].id}" is malformed.` }) : ok();
  }) as typeof fetch;
  const s = new Store({ token: "t", baseUrl: "http://x.invalid", persistence: memoryPersistence(), autoSync: true });
  for (let i = 0; i < 2000; i++) s.create("task", { title: `t${i}` });
  await s.sync();
  try {
    assert.equal(s.status.state, "error");
    assert.ok(s.status.message, "says what happened");
    assert.ok(requests <= 1001, `${requests} requests`);
    const before = requests;
    await new Promise(r => setTimeout(r, 1000)); // no immediate retry (the edits' own 800 ms timer was replaced)
    assert.equal(requests, before);
  } finally { s.close(); }
});

test("an outgoing batch stays under 4 MiB of JSON as well as 2000 records", async () => {
  const sizes: number[] = [];
  globalThis.fetch = (async (_u: string, init: RequestInit) => {
    const body = init.body as string;
    if (JSON.parse(body).changes.length) sizes.push(new TextEncoder().encode(body).length);
    return ok();
  }) as typeof fetch;
  const s = newStore();
  // 12 records of 900,000 UTF-8 bytes each (2-byte characters: the JSON's length in characters is half that).
  const note = "é".repeat(450_000);
  for (let i = 0; i < 12; i++) s.create("task", { title: `t${i}`, note });
  await s.sync();
  assert.equal(s.status.state, "idle", String(s.status.message));
  assert.equal(s.status.pending, 0);
  assert.ok(sizes.length >= 3, `${sizes.length} batches`);
  for (const n of sizes) assert.ok(n <= 4 * 1024 * 1024 + 1024, `a ${n}-byte batch`);
});
