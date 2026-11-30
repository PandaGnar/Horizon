// Decisions G, H and I: page size, record types, and what a sync answers when a change loses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer, rec } from "../helpers.mjs";

const project = (id, updatedAt, extra = {}) => ({ ...rec(id, updatedAt, { name: id }), type: "project", ...extra });

test("a change that would change a live record's type is refused naming its id, and nothing in that sync is written", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  await s.call("POST", "/api/sync", { cursor: 0, changes: [project("p1", 1)] }, token);
  const r = await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("other", 5), rec("p1", 2)] }, token);
  assert.equal(r.status, 400);
  assert.match(r.body.error, /"p1"/);
  const all = await s.call("POST", "/api/sync", { cursor: 0, changes: [] }, token);
  assert.deepEqual(all.body.changes.map(c => [c.id, c.type]), [["p1", "project"]]);
});

test("the type check sees earlier changes in the same sync", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  const r = await s.call("POST", "/api/sync", { cursor: 0, changes: [project("p1", 1), rec("p1", 2)] }, token);
  assert.equal(r.status, 400);
  assert.deepEqual((await s.call("POST", "/api/sync", { cursor: 0, changes: [] }, token)).body.changes, []);
});

test("a deleted record may come back as another type, and a same-type update is fine", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  await s.call("POST", "/api/sync", { cursor: 0, changes: [project("p1", 1), project("p2", 1)] }, token);
  assert.equal((await s.call("POST", "/api/sync", { cursor: 0, changes: [project("p2", 2, { data: { name: "renamed" } })] }, token)).status, 200);
  assert.equal((await s.call("POST", "/api/sync", { cursor: 0, changes: [project("p1", 2, { deleted: true })] }, token)).status, 200);
  const r = await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("p1", 3)] }, token);
  assert.equal(r.status, 200);
  assert.equal(r.body.changes.find(c => c.id === "p1").type, "task");
});

test("a stale change to a live record of another type isn't refused: it loses, and the winner comes back", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  const first = await s.call("POST", "/api/sync", { cursor: 0, changes: [project("p1", 5)] }, token);
  const r = await s.call("POST", "/api/sync", { epoch: first.body.epoch, cursor: first.body.cursor, changes: [rec("p1", 2)] }, token);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.changes.map(c => [c.id, c.type, c.updatedAt]), [["p1", "project", 5]]);
});

test("a change that loses gets the stored winner back, even below the client's cursor", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  const a = await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("x", 10, { title: "newer" }, { device: "A" }), rec("y", 1)] }, token);
  assert.equal(a.body.cursor, 2);
  // Device B already has everything up to cursor 2 and sends an older edit of x, and a same-time edit that loses
  // the device tiebreak.
  const b = await s.call("POST", "/api/sync", { epoch: a.body.epoch, cursor: 2,
    changes: [rec("x", 9, { title: "older" }, { device: "B" })] }, token);
  assert.equal(b.status, 200);
  assert.equal(b.body.cursor, 2, "the cursor doesn't move");
  assert.deepEqual(b.body.changes.map(c => [c.id, c.data.title, c.device]), [["x", "newer", "A"]]);
  const tie = await s.call("POST", "/api/sync", { epoch: a.body.epoch, cursor: 2,
    changes: [rec("x", 10, { title: "tie" }, { device: "0" })] }, token);
  assert.deepEqual(tie.body.changes.map(c => [c.id, c.data.title]), [["x", "newer"]]);
});

test("a retried change that is already stored isn't echoed back", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  const change = rec("x", 10, { title: "same" }, { device: "A" });
  const a = await s.call("POST", "/api/sync", { cursor: 0, changes: [change] }, token);
  const again = await s.call("POST", "/api/sync", { epoch: a.body.epoch, cursor: a.body.cursor, changes: [change] }, token);
  assert.deepEqual(again.body.changes, []);
});

test("winners and new records come back once each", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  const a = await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("x", 10)] }, token);
  // x lost (seq 1, below nothing: cursor 0 includes it anyway); y is new.
  const b = await s.call("POST", "/api/sync", { epoch: a.body.epoch, cursor: 0, changes: [rec("x", 9), rec("y", 1)] }, token);
  assert.deepEqual(b.body.changes.map(c => c.id).sort(), ["x", "y"]);
});

test("winners too large for one page lower the cursor so the next pages bring them", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  const note = "n".repeat(1000 * 1024);
  let epoch, cursor = 0;
  for (let i = 1; i <= 6; i++) {
    const r = await s.call("POST", "/api/sync", { epoch, cursor, changes: [rec(`big${i}`, 100, { title: "x", note })] }, token);
    ({ epoch, cursor } = r.body);
  }
  assert.equal(cursor, 6);
  const stale = Array.from({ length: 6 }, (_, i) => rec(`big${i + 1}`, 1));
  const seen = new Set();
  let r = await s.call("POST", "/api/sync", { epoch, cursor, changes: stale }, token);
  for (let pages = 1; ; pages++) {
    assert.equal(r.status, 200);
    assert.ok(Buffer.byteLength(JSON.stringify(r.body)) <= 4 * 1024 * 1024 + 1.1 * 1024 * 1024, "a page went far past 4 MB");
    r.body.changes.forEach(c => seen.add(c.id));
    if (!r.body.more) break;
    assert.ok(pages < 10, "paging didn't end");
    r = await s.call("POST", "/api/sync", { epoch, cursor: r.body.cursor, changes: [] }, token);
  }
  assert.equal(r.body.cursor, 6, "the last page ends at the top");
  assert.deepEqual([...seen].sort(), ["big1", "big2", "big3", "big4", "big5", "big6"]);
});

test("every sync answer carries the server's clock as `now`", async t => {
  const clock = Date.UTC(2026, 10, 2, 12, 34, 56);
  const s = await startServer({ now: () => clock });
  t.after(() => s.close());
  const token = await s.signup();
  const r = await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("a", 1)] }, token);
  assert.equal(r.body.now, clock);
  const reset = await s.call("POST", "/api/sync", { epoch: "other", cursor: 99, changes: [] }, token);
  assert.equal(reset.body.reset, true);
  assert.equal(reset.body.now, clock);
});

test("pages count UTF-8 bytes for winners too", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  const note = "一".repeat(340_000); // ~1 MB in UTF-8
  let epoch, cursor = 0;
  for (let i = 1; i <= 8; i++) ({ epoch, cursor } = (await s.call("POST", "/api/sync", { epoch, cursor, changes: [rec(`w${i}`, 100, { note })] }, token)).body);
  const res = await fetch(s.base + "/api/sync", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ epoch, cursor, changes: Array.from({ length: 8 }, (_, i) => rec(`w${i + 1}`, 1)) }),
  });
  const bytes = (await res.arrayBuffer()).byteLength;
  assert.ok(bytes <= 4 * 1024 * 1024 + 1.1 * 1024 * 1024, `one page was ${(bytes / 1048576).toFixed(1)} MB`);
});
