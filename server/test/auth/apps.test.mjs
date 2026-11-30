// App tokens: named, revocable sign-ins for tools like the MCP server, which can sync tasks and nothing more.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer, rec } from "../helpers.mjs";

async function withApp(t, name = "Claude") {
  const s = await startServer({ allowSignup: true });
  t.after(() => s.close());
  const session = await s.signup("owner@example.com");
  const r = await s.call("POST", "/api/apps", { name }, session);
  return { s, session, r };
}

test("creating an app token returns the token once, and lists it without it", async t => {
  const { s, session, r } = await withApp(t);
  assert.equal(r.status, 201);
  assert.match(r.body.token, /^[A-Za-z0-9_-]{40,}$/);
  assert.equal(r.body.app.name, "Claude");
  const list = await s.call("GET", "/api/apps", undefined, session);
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.apps.map(a => [a.id, a.name]), [[r.body.app.id, "Claude"]]);
  assert.ok(!JSON.stringify(list.body).includes(r.body.token));
  assert.equal(typeof list.body.apps[0].createdAt, "number");
  assert.equal(typeof list.body.apps[0].lastUsed, "number");
});

test("an app token syncs the account's tasks", async t => {
  const { s, session, r } = await withApp(t);
  await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("t1", Date.now())] }, session);
  const pulled = await s.call("POST", "/api/sync", { cursor: 0, changes: [] }, r.body.token);
  assert.equal(pulled.status, 200);
  assert.deepEqual(pulled.body.changes.map(c => c.id), ["t1"]);
  assert.equal((await s.call("GET", "/api/me", undefined, r.body.token)).body.user.email, "owner@example.com");
});

test("browser sign-ins aren't listed as apps", async t => {
  const { s, session } = await withApp(t);
  await s.login("owner@example.com");
  const list = await s.call("GET", "/api/apps", undefined, session);
  assert.equal(list.body.apps.length, 1);
});

test("revoking an app token stops it working at once", async t => {
  const { s, session, r } = await withApp(t);
  assert.equal((await s.call("POST", "/api/apps/revoke", { id: r.body.app.id }, session)).status, 200);
  assert.equal((await s.call("POST", "/api/sync", { cursor: 0, changes: [] }, r.body.token)).status, 401);
  assert.deepEqual((await s.call("GET", "/api/apps", undefined, session)).body.apps, []);
  assert.equal((await s.call("GET", "/api/me", undefined, session)).status, 200, "the browser session stays");
});

test("an app token can't manage the account", async t => {
  const { s, r } = await withApp(t);
  const app = r.body.token;
  assert.equal((await s.call("POST", "/api/apps", { name: "another" }, app)).status, 403);
  assert.equal((await s.call("GET", "/api/apps", undefined, app)).status, 403);
  assert.equal((await s.call("POST", "/api/apps/revoke", { id: r.body.app.id }, app)).status, 403);
  assert.equal((await s.call("POST", "/api/logout-all", {}, app)).status, 403);
  assert.equal((await s.call("POST", "/api/password", { current: "correct horse", next: "battery staple x" }, app)).status, 403);
  assert.equal((await s.login("owner@example.com")).length > 0, true, "the password is unchanged");
});

test("an app token can sign itself out", async t => {
  const { s, r } = await withApp(t);
  assert.equal((await s.call("POST", "/api/logout", {}, r.body.token)).status, 200);
  assert.equal((await s.call("GET", "/api/me", undefined, r.body.token)).status, 401);
});

test("one account can't see or revoke another's apps", async t => {
  const { s, r } = await withApp(t);
  const other = await s.signup("other@example.com");
  assert.deepEqual((await s.call("GET", "/api/apps", undefined, other)).body.apps, []);
  assert.equal((await s.call("POST", "/api/apps/revoke", { id: r.body.app.id }, other)).status, 404);
  assert.equal((await s.call("GET", "/api/me", undefined, r.body.token)).status, 200);
});

test("changing the password or signing out everywhere ends app tokens too", async t => {
  const { s, session, r } = await withApp(t);
  const changed = await s.call("POST", "/api/password", { current: "correct horse", next: "battery staple x" }, session);
  assert.equal(changed.status, 200);
  assert.equal((await s.call("GET", "/api/me", undefined, r.body.token)).status, 401);

  const again = await s.call("POST", "/api/apps", { name: "Claude" }, changed.body.token);
  await s.call("POST", "/api/logout-all", {}, changed.body.token);
  assert.equal((await s.call("GET", "/api/me", undefined, again.body.token)).status, 401);
});

test("names are required, trimmed and limited; so is the number of apps", async t => {
  const { s, session } = await withApp(t, "  Spaced  ");
  assert.equal((await s.call("GET", "/api/apps", undefined, session)).body.apps[0].name, "Spaced");
  for (const name of ["", "   ", "x".repeat(61), 42, null]) {
    assert.equal((await s.call("POST", "/api/apps", { name }, session)).status, 400, JSON.stringify(name));
  }
  for (let i = 1; i < 20; i++) assert.equal((await s.call("POST", "/api/apps", { name: `app ${i}` }, session)).status, 201);
  assert.equal((await s.call("POST", "/api/apps", { name: "one too many" }, session)).status, 400);
});

test("revoking an unknown or malformed id is a 404", async t => {
  const { s, session } = await withApp(t);
  for (const id of ["nope", "", 7, null]) {
    assert.equal((await s.call("POST", "/api/apps/revoke", { id }, session)).status, 404, JSON.stringify(id));
  }
});
