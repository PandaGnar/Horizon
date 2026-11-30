// A device that synced while running an older version skipped records of types it didn't know (goals), and moved its
// cursor past them. After updating, it must fetch them, without re-pulling every time.
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore -- plain JS helper shared with the server tests
import { startServer } from "../../../server/test/helpers.mjs";
import { Store, memoryPersistence, mergeSave, type Persistence, type StoredState } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { addGoal } from "../../src/ops.ts";

/** Storage in a given state, merging saves with the real mergeSave; starts as an older version (or this one) left it. */
function storage(init: { cursor: number; epoch: string; schemaCursor: number | null }): Persistence & { state: StoredState } {
  const state: StoredState = { records: new Map(), dirty: new Set(), rejected: new Map(), ...init };
  return {
    state,
    load: async () => ({ records: [...state.records.values()], cursor: state.cursor, dirty: [...state.dirty], rejected: [...state.rejected.values()], epoch: state.epoch, schemaCursor: state.schemaCursor }),
    save: c => { mergeSave(state, structuredClone(c)); },
  };
}

async function serverWithGoal(t: { after: (fn: () => unknown) => void }) {
  const s = await startServer({ allowSignup: true });
  t.after(() => s.close());
  const token = await s.signup("upgrade@example.com");
  const laptop = new Store({ token, baseUrl: s.base, persistence: memoryPersistence(), autoSync: false });
  await laptop.sync();
  addGoal(laptop, buildModel(laptop.records.values()), { name: "Run a half marathon" });
  await laptop.sync();
  const seq = (await s.call("POST", "/api/sync", { cursor: 0, changes: [] }, token)).body.cursor as number;
  const epoch = (await s.call("POST", "/api/sync", { cursor: 0, changes: [] }, token)).body.epoch as string;
  return { s, token, seq, epoch };
}

test("storage whose cursor an older version moved is pulled again from the start, once", async t => {
  const { s, token, seq, epoch } = await serverWithGoal(t);
  // The phone ran the old version: it saw the goal, dropped it (unknown type) and saved its cursor past it.
  const persistence = storage({ cursor: seq, epoch, schemaCursor: null });
  const phone = new Store({ token, baseUrl: s.base, persistence, autoSync: false });
  await phone.open();
  await phone.sync();
  assert.deepEqual([...buildModel(phone.records.values()).goals.values()].map(g => g.data.name), ["Run a half marathon"]);

  assert.equal(persistence.state.cursor, seq);
  assert.equal(persistence.state.schemaCursor, seq, "caught up: the marker now matches the cursor");
  assert.ok(persistence.state.records.size > 0, "what it pulled is stored");
});

test("storage this version pulled up to its cursor isn't pulled again", async t => {
  const { s, token, seq, epoch } = await serverWithGoal(t);
  const persistence = storage({ cursor: seq, epoch, schemaCursor: seq });
  const phone = new Store({ token, baseUrl: s.base, persistence, autoSync: false });
  await phone.open();
  await phone.sync();
  assert.equal(buildModel(phone.records.values()).goals.size, 0, "nothing re-pulled (the goal was, by this marker, already seen)");
});

test("the marker only follows the cursor once this tab has caught up to it", () => {
  const state: StoredState = { records: new Map(), cursor: 50, epoch: "e", dirty: new Set(), rejected: new Map(), schemaCursor: null };
  const base = { records: [], dirty: [], sent: [], rejected: [], meta: { epoch: "e" } };
  mergeSave(state, { ...base, cursor: 20 });       // re-pulling, part way: the stored cursor stays at 50
  assert.deepEqual([state.cursor, state.schemaCursor], [50, null]);
  mergeSave(state, { ...base, cursor: 50 });       // caught up
  assert.deepEqual([state.cursor, state.schemaCursor], [50, 50]);
  mergeSave(state, { ...base, cursor: 60 });
  assert.deepEqual([state.cursor, state.schemaCursor], [60, 60]);
});
