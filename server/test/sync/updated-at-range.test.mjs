import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer, rec } from "../helpers.mjs";

// Intended: a change the server accepts can be synced afterwards; a value it can't round-trip is rejected (400)
// and leaves the account working.
// Actual: updatedAt is only checked with Number.isFinite. 2 ** 60 is finite and exact, so it is stored as an SQLite
// INTEGER, but node:sqlite can't read an integer past Number.MAX_SAFE_INTEGER back (ERR_OUT_OF_RANGE). The write
// commits, then every later changesSince for that user throws, so every sync of every device on the account is a 500
// from then on, and the record can't be overwritten either (getRecord throws too). Nothing through the API recovers it.
test("an updatedAt past the safe-integer range does not break every later sync of the account", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  const bad = await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("x", 2 ** 60)] }, token);
  assert.ok(bad.status < 500, `the change should be accepted or rejected cleanly, got ${bad.status}`);
  const next = await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("y", 1)] }, token);
  assert.equal(next.status, 200, "the account must still sync");
});
