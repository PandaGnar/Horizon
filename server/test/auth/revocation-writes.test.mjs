// Decision D: a request whose session ends while it is in flight gets 401 and writes nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer, rec } from "../helpers.mjs";
import { openSlowPost, tick } from "../raw.mjs";

test("a sync refused because its session ended in flight writes nothing", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const owner = await s.signup();
  const stolen = await s.login();
  const finish = openSlowPost(s.base, "/api/sync", { cursor: 0, changes: [rec("planted", 2)] }, stolen);
  await tick();
  assert.equal((await s.call("POST", "/api/logout-all", {}, owner)).status, 200);
  assert.equal((await finish()).status, 401);
  const fresh = await s.login();
  const all = await s.call("POST", "/api/sync", { cursor: 0, changes: [] }, fresh);
  assert.deepEqual(all.body.changes.map(c => c.id), [], "the refused sync wrote its change");
});

test("a password change opened before 'sign out everywhere' and finished after it is refused and changes nothing", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const owner = await s.signup();
  const stolen = await s.login();
  const finish = openSlowPost(s.base, "/api/password", { current: "correct horse", next: "attacker's choice" }, stolen);
  await tick();
  assert.equal((await s.call("POST", "/api/logout-all", {}, owner)).status, 200);
  assert.equal((await finish()).status, 401);
  await s.login("a@example.com", "correct horse"); // throws if the password was changed
});

test("a password change whose session ends while its password is being checked is refused and changes nothing", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const owner = await s.signup();
  const stolen = await s.login();
  // Checking `current` and hashing `next` take scrypt time; logout-all lands in between.
  const change = s.call("POST", "/api/password", { current: "correct horse", next: "attacker's choice" }, stolen);
  await tick(5);
  assert.equal((await s.call("POST", "/api/logout-all", {}, owner)).status, 200);
  assert.equal((await change).status, 401);
  await s.login("a@example.com", "correct horse");
});

test("a 'sign out everywhere' whose own session ended in flight is refused", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const owner = await s.signup();
  const stolen = await s.login();
  const finish = openSlowPost(s.base, "/api/logout-all", {}, stolen);
  await tick();
  const changed = await s.call("POST", "/api/password", { current: "correct horse", next: "battery staple" }, owner);
  assert.equal(changed.status, 200);
  assert.equal((await finish()).status, 401);
  assert.equal((await s.call("GET", "/api/me", undefined, changed.body.token)).status, 200, "the owner's new session was ended");
});
