import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startServer } from "../helpers.mjs";

const DAY = 86_400_000;

// Severity: MEDIUM.
// Attack: a bearer token leaks once (a shared or stolen device, a copied localStorage, a proxy log). Sessions store
// created_at and last_used, but nothing ever checks them, and there is no password change or "sign out everywhere".
// Impact: the token can read and rewrite the victim's tasks forever. The owner can't cut it off short of editing
// the database by hand.
// Intended: sessions expire after a period of disuse, an absolute lifetime, or both. 400 idle days is far past any
// reasonable limit. (Also needed but not tested here: a password change that revokes the other sessions.)
test("a session unused for 400 days no longer works", async t => {
  let clock = Date.now();
  const s = await startServer({ now: () => clock });
  t.after(() => s.close());
  const token = await s.signup();
  assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 200);
  clock += 400 * DAY;
  assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 401);
});

function postFrom(base, localAddress, pathname, body) {
  const { port } = new URL(base);
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port, path: pathname, method: "POST", localAddress,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) },
    }, res => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end(data);
  });
}

// Severity: MEDIUM (account lockout DoS).
// Attack: the throttle is keyed on the email alone. Anyone who knows or guesses the owner's email can send ten wrong
// passwords every 15 minutes from anywhere.
// Impact: the owner can never sign in on a new device or after signing out, because the correct password gets a 429.
// Intended: one client's failures don't lock out a different client that presents the right password, for example
// by throttling per (email, client address) with a separate, higher cap per address. Behind a reverse proxy this
// needs a trusted X-Forwarded-For setting.
test("ten failures from one address don't stop the owner signing in from another", async t => {
  const s = await startServer();
  t.after(() => s.close());
  await s.signup("owner@example.com", "correct horse");
  for (let i = 0; i < 10; i++) {
    try {
      assert.equal(await postFrom(s.base, "127.0.0.2", "/api/login", { email: "owner@example.com", password: `guess-${i}-xx` }), 401);
    } catch (e) {
      if (e.code === "EADDRNOTAVAIL") return t.skip("this OS can't send from 127.0.0.2");
      throw e;
    }
  }
  assert.equal(await postFrom(s.base, "127.0.0.1", "/api/login", { email: "owner@example.com", password: "correct horse" }), 200);
});

// Severity: LOW (user enumeration).
// Attack: time POST /api/login. For an unknown email the server answers at once. For a real account it runs scrypt
// first (about 30 ms against 1 ms here). The throttle doesn't help, because the gap shows on the first attempt.
// Impact: an attacker can confirm which email owns the server (the target for phishing or the lockout above), even
// with sign-up closed, when the 409 from /api/signup isn't available.
// Intended: an unknown email costs the same as a wrong password (verify against a dummy hash). Prefer async scrypt
// so the extra work doesn't block the event loop.
test("login takes about as long for an unknown email as for a wrong password", async t => {
  const s = await startServer();
  t.after(() => s.close());
  await s.signup("owner@example.com", "correct horse");
  const time = async email => {
    const start = performance.now();
    await s.call("POST", "/api/login", { email, password: "wrong password" });
    return performance.now() - start;
  };
  const known = [], unknown = [];
  for (let i = 0; i < 5; i++) {
    known.push(await time("owner@example.com"));
    unknown.push(await time(`nobody${i}@example.com`));
  }
  const median = a => a.sort((x, y) => x - y)[2];
  assert.ok(median(unknown) >= median(known) * 0.5,
    `unknown email ${median(unknown).toFixed(1)} ms vs wrong password ${median(known).toFixed(1)} ms`);
});

// Severity: LOW.
// Attack: /api/signup and /api/login parse the body as JSON whatever its Content-Type. That lets a "simple"
// cross-origin POST (text/plain, no CORS preflight) reach them. Say the operator visits a hostile page while a freshly
// started server has no account yet (or any time with ALLOW_SIGNUP=1). The page can create an account with the
// attacker's password. The first account becomes the owner and sign-up closes.
// Impact: someone else claims the operator's own server, and the operator can no longer sign up.
// (Authenticated routes are not exposed: the Authorization header forces a preflight, which the server never grants.)
// Intended: API writes require Content-Type: application/json (or reject a foreign Origin), so browsers preflight them.
test("a cross-origin text/plain POST cannot create the owner account", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const r = await fetch(s.base + "/api/signup", {
    method: "POST",
    headers: { "content-type": "text/plain;charset=UTF-8", origin: "https://evil.example" },
    body: JSON.stringify({ email: "attacker@evil.example", password: "attacker-pass" }),
  });
  await r.text();
  assert.notEqual(r.status, 201);
  assert.equal((await s.call("GET", "/api/config")).body.signup, true, "sign-up should still be open for the real owner");
});
