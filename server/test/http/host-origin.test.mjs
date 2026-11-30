// Decision A: which Host names the server answers to (DNS rebinding), and the Origin check on POST /api/*.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startServer } from "../helpers.mjs";
import { raw, JSON_TYPE } from "../raw.mjs";

const SIGNUP = { email: "a@example.com", password: "password1" };

test("a Host that isn't loopback, an IP literal or in PUBLIC_HOSTS gets 421 naming PUBLIC_HOSTS, on every route", async t => {
  const dist = fs.mkdtempSync(path.join((await import("node:os")).tmpdir(), "hz-sec3-dist-"));
  t.after(() => fs.rmSync(dist, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html>");
  const s = await startServer({ staticDir: dist });
  t.after(() => s.close());
  const { port } = new URL(s.base);
  for (const host of [`rebind.attacker.example:${port}`, "tasks.example.com", "localhost.attacker.example", "evil@127.0.0.1", "0x7f.1"]) {
    for (const [method, pathname, body] of [["GET", "/api/config"], ["GET", "/"], ["POST", "/api/signup", SIGNUP]]) {
      const r = await raw(s.base, method, pathname, { ...JSON_TYPE, host, "sec-fetch-site": "same-origin", origin: `http://${host}` }, body);
      assert.equal(r.status, 421, `${host} ${method} ${pathname}`);
      assert.match(r.body.error, /PUBLIC_HOSTS/);
    }
  }
  assert.equal(s.app.db.prepare("SELECT COUNT(*) AS n FROM users").get().n, 0, "a refused host created an account");
});

test("loopback names, *.localhost and IP literals are answered", async t => {
  const s = await startServer();
  t.after(() => s.close());
  for (const host of ["localhost", "LOCALHOST:4320", "app.localhost:5173", "127.0.0.1", "127.0.0.1:4320", "[::1]:4320", "[2001:db8::1]",
    "192.168.1.20:8080", "localhost."]) {
    assert.equal((await raw(s.base, "GET", "/api/health", { host })).status, 200, host);
  }
});

test("hosts listed in publicHosts are answered whatever their case or port", async t => {
  const s = await startServer({ publicHosts: ["Tasks.Example.com", "other.example"] });
  t.after(() => s.close());
  for (const host of ["tasks.example.com", "TASKS.example.COM:443", "other.example:8443"])
    assert.equal((await raw(s.base, "GET", "/api/health", { host })).status, 200, host);
  assert.equal((await raw(s.base, "GET", "/api/health", { host: "sub.tasks.example.com" })).status, 421);
});

test("with trustProxy, X-Forwarded-Host must be allowed too; without it, X-Forwarded-Host doesn't decide the 421", async t => {
  const proxied = await startServer({ trustProxy: true, publicHosts: ["tasks.example.com"] });
  t.after(() => proxied.close());
  assert.equal((await raw(proxied.base, "GET", "/api/health", { host: "127.0.0.1", "x-forwarded-host": "tasks.example.com" })).status, 200);
  assert.equal((await raw(proxied.base, "GET", "/api/health", { host: "127.0.0.1", "x-forwarded-host": "evil.example" })).status, 421);
  const direct = await startServer();
  t.after(() => direct.close());
  assert.equal((await raw(direct.base, "GET", "/api/health", { host: "127.0.0.1", "x-forwarded-host": "evil.example" })).status, 200);
});

// Ported from the reviewer's rev3 file: nginx's default `proxy_pass http://127.0.0.1:4320;` rewrites Host to the
// upstream and sends no X-Forwarded-Host. The browser's Origin then names the public host. Every current browser also
// sends Sec-Fetch-Site: same-origin, which is what lets it through.
test("nginx default proxy (Host rewritten to the upstream) works when the browser sends Sec-Fetch-Site: same-origin", async t => {
  const s = await startServer({ allowSignup: true, trustProxy: true });
  t.after(() => s.close());
  const { port } = new URL(s.base);
  const headers = { ...JSON_TYPE, host: `127.0.0.1:${port}`, origin: "https://tasks.example.com", "x-forwarded-for": "203.0.113.5" };
  const refused = await raw(s.base, "POST", "/api/signup", headers, SIGNUP);
  assert.equal(refused.status, 403, "without Sec-Fetch-Site the Origin must match");
  assert.match(refused.body.error, /proxy/i, "the 403 points at the proxy configuration");
  const r = await raw(s.base, "POST", "/api/signup", { ...headers, "sec-fetch-site": "same-origin" }, SIGNUP);
  assert.equal(r.status, 201, JSON.stringify(r.body));
});

// Ported from rev3, adjusted to decision A: "null" passes only with Sec-Fetch-Site: same-origin.
test("Origin: null is accepted only with Sec-Fetch-Site: same-origin", async t => {
  const s = await startServer({ allowSignup: true });
  t.after(() => s.close());
  const { port } = new URL(s.base);
  const headers = { ...JSON_TYPE, host: `127.0.0.1:${port}`, origin: "null" };
  for (const site of [undefined, "none", "same-site", "cross-site"]) {
    const r = await raw(s.base, "POST", "/api/signup", site ? { ...headers, "sec-fetch-site": site } : headers, SIGNUP);
    assert.equal(r.status, 403, `Sec-Fetch-Site: ${site}`);
  }
  const r = await raw(s.base, "POST", "/api/signup", { ...headers, "sec-fetch-site": "same-origin" }, SIGNUP);
  assert.equal(r.status, 201, JSON.stringify(r.body));
});

test("a cross-site Origin is refused even when it names an allowed host other than this one", async t => {
  const s = await startServer({ allowSignup: true, publicHosts: ["tasks.example.com"] });
  t.after(() => s.close());
  const { port } = new URL(s.base);
  for (const site of [undefined, "cross-site", "same-site"]) {
    const r = await raw(s.base, "POST", "/api/signup",
      { ...JSON_TYPE, host: `127.0.0.1:${port}`, origin: "https://tasks.example.com", ...(site ? { "sec-fetch-site": site } : {}) }, SIGNUP);
    assert.equal(r.status, 403, `Sec-Fetch-Site: ${site}`);
  }
});

test("an Origin matching X-Forwarded-Host is accepted without trustProxy, but only for an allowed host", async t => {
  const s = await startServer({ allowSignup: true, publicHosts: ["tasks.example.com"] });
  t.after(() => s.close());
  const { port } = new URL(s.base);
  const base = { ...JSON_TYPE, host: `127.0.0.1:${port}` };
  const bad = await raw(s.base, "POST", "/api/signup", { ...base, "x-forwarded-host": "evil.example", origin: "https://evil.example" }, SIGNUP);
  assert.equal(bad.status, 403);
  const ok = await raw(s.base, "POST", "/api/signup", { ...base, "x-forwarded-host": "tasks.example.com", origin: "https://tasks.example.com" }, SIGNUP);
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
});

test("a rebinding page is refused even though its browser calls the request same-origin", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const { port } = new URL(s.base);
  const host = `rebind.attacker.example:${port}`;
  const r = await raw(s.base, "POST", "/api/signup", { ...JSON_TYPE, host, origin: `http://${host}`, "sec-fetch-site": "same-origin" }, SIGNUP);
  assert.equal(r.status, 421);
});
