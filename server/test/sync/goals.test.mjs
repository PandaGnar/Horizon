// Goal records sync like the other kinds, and a record can't switch between being a goal and something else.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer, rec } from "../helpers.mjs";

test("goal records are stored and reach other devices", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  const goal = rec("g1", Date.now(), { name: "Run a half marathon", why: "Feel strong" }, { type: "goal" });
  assert.equal((await s.call("POST", "/api/sync", { cursor: 0, changes: [goal] }, token)).status, 200);
  const pulled = await s.call("POST", "/api/sync", { cursor: 0, changes: [] }, token);
  assert.deepEqual(pulled.body.changes.map(c => [c.id, c.type, c.data.name]), [["g1", "goal", "Run a half marathon"]]);
});

test("a live record can't change between goal and another type", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("x", Date.now())] }, token);
  const r = await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("x", Date.now() + 1, { name: "x" }, { type: "goal" })] }, token);
  assert.equal(r.status, 400);
});
