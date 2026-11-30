// Re-test: session revocation vs requests already in flight.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startServer, rec } from "../helpers.mjs";

/**
 * Opens POST `pathname` with `token`, sends the headers and all but the last byte of the body, and returns a
 * function that sends the last byte and resolves with { status, body }.
 */
function openSlowPost(base, pathname, body, token) {
  const { port } = new URL(base);
  const data = Buffer.from(JSON.stringify(body));
  let req;
  const done = new Promise((resolve, reject) => {
    req = http.request({
      host: "127.0.0.1", port, path: pathname, method: "POST",
      headers: { "content-type": "application/json", "content-length": data.length, authorization: `Bearer ${token}` },
    }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString() || "null") }));
    });
    req.on("error", reject);
    req.write(data.subarray(0, data.length - 1));
  });
  return async () => { req.end(data.subarray(data.length - 1)); return done; };
}
const tick = (ms = 150) => new Promise(r => setTimeout(r, ms));

// Severity: MEDIUM.
// Attack: someone holding a leaked token keeps one POST /api/sync open at all times: headers and all but the last
// byte of the body sent, re-opened every few minutes (Node only times a request out after 5 minutes). The session is
// checked when the headers arrive, before the body is read. When the owner notices and presses "Sign out everywhere"
// (or changes the password), the attacker sends the last byte.
// Impact: the revoked token still writes its changes and reads back the whole account (cursor 0) after revocation,
// so "sign out everywhere" and a password change don't cut a token off at once; it gets up to ~5 minutes more.
// Intended: a request whose session ended while it was in flight is refused (401): re-check the session after the
// body has been read, right before acting on it.
test("a sync opened before 'sign out everywhere' and finished after it is refused", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const owner = await s.signup();
  await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("secret", 1, { title: "private plans" })] }, owner);
  const stolen = await s.login();

  const finish = openSlowPost(s.base, "/api/sync", { cursor: 0, changes: [rec("planted", 2, { title: "attacker" })] }, stolen);
  await tick();
  assert.equal((await s.call("POST", "/api/logout-all", {}, owner)).status, 200);
  assert.equal((await s.call("GET", "/api/me", undefined, stolen)).status, 401, "the token is revoked");

  const late = await finish();
  assert.equal(late.status, 401, `revoked token still synced: read back ${JSON.stringify(late.body?.changes?.map(c => c.id))}`);
});

// Severity: MEDIUM (same flaw, via a password change).
// Attack: as above, but the owner reacts by changing the password, which is documented to "end every session".
// Impact: the leaked token's in-flight request still writes and reads the whole account after the change.
// Intended: 401 for any request whose session no longer exists when it is acted on.
test("a sync opened before a password change and finished after it is refused", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const owner = await s.signup();
  const stolen = await s.login();

  const finish = openSlowPost(s.base, "/api/sync", { cursor: 0, changes: [rec("planted", 2)] }, stolen);
  await tick();
  const changed = await s.call("POST", "/api/password", { current: "correct horse", next: "battery staple" }, owner);
  assert.equal(changed.status, 200);

  const late = await finish();
  assert.equal(late.status, 401, "a token revoked by the password change still synced");
});
