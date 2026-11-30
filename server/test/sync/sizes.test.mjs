// Re-test: sync page size and record type rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer, rec } from "../helpers.mjs";

// Severity: LOW.
// Attack: store records whose data is ~1 MB of 3-byte UTF-8 characters (CJK), each within the 1 MiB-per-record
// limit. The page cap adds up `r.data.length`, which counts UTF-16 units, not bytes, so each such record counts as a
// third of its real size.
// Impact: one sync reply is ~3x the intended 4 MB (~12 MB here; ~20 MB+ with more rows), which a phone has to hold and
// parse at once: the cap meant to bound the reply doesn't.
// Intended: the page is measured in UTF-8 bytes (Buffer.byteLength), so a reply stays near 4 MB plus one record.
test("a sync page is capped by bytes, not UTF-16 units", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  const note = "一".repeat(340_000); // ~1.02 MB in UTF-8, ~340k UTF-16 units
  let n = 0;
  for (let batch = 0; batch < 4; batch++) {
    const changes = Array.from({ length: 3 }, () => { n++; return rec(`big${n}`, n, { title: "x", note }); });
    assert.equal((await s.call("POST", "/api/sync", { cursor: 0, changes }, token)).status, 200);
  }
  const res = await fetch(s.base + "/api/sync", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ cursor: 0, changes: [] }),
  });
  const bytes = (await res.arrayBuffer()).byteLength;
  assert.ok(bytes <= 4 * 1024 * 1024 + 1.1 * 1024 * 1024, `one page was ${(bytes / 1048576).toFixed(1)} MB`);
});

// Severity: LOW.
// Attack/mistake: import refuses a backup that would change an existing item's type, but only checks records this
// device already has. Importing before the first sync finishes (a fresh sign-in, or a device that's been offline), or
// any client that doesn't run that check, sends a task with a project's id; the server overwrites type and data.
// Impact: the project (and its outline position, review settings) is replaced by a task on every device; its actions
// lose their project. The defence exists only where it can't see the server's state.
// Intended: the server refuses a change that would change a live record's type (400 naming the id), so the client's
// bisect-and-set-aside handles it.
test("the server refuses a change that turns an existing project into a task", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  await s.call("POST", "/api/sync", { cursor: 0, changes: [{ ...rec("p1", 1, { name: "Kitchen" }), type: "project" }] }, token);
  const r = await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("p1", 2, { title: "imported" })] }, token);
  assert.equal(r.status, 400, `type change accepted; the server now has ${JSON.stringify(r.body?.changes?.find(c => c.id === "p1")?.type)}`);
});
