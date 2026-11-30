// Decision B: POST /api/logout takes any Content-Type, or none; every other POST still needs JSON.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "../helpers.mjs";
import { raw } from "../raw.mjs";

// Ported from the reviewer's rev3 file: an old cached client (or sendBeacon) signs out without a Content-Type.
test("logout without a Content-Type ends the session", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  const r = await raw(s.base, "POST", "/api/logout", { authorization: `Bearer ${token}` });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 401, "the token still works");
});

test("logout with a non-JSON Content-Type and body ends the session", async t => {
  const s = await startServer();
  t.after(() => s.close());
  for (const type of ["text/plain;charset=UTF-8", "application/x-www-form-urlencoded"]) {
    const token = await s.login().catch(() => s.signup());
    const r = await raw(s.base, "POST", "/api/logout", { authorization: `Bearer ${token}`, "content-type": type }, "not json at all");
    assert.equal(r.status, 200, type);
    assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 401, type);
  }
});

test("logout still refuses an oversized body", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  const r = await raw(s.base, "POST", "/api/logout", { authorization: `Bearer ${token}` }, "x".repeat(9 * 1024 * 1024));
  assert.equal(r.status, 413);
});

test("every other POST keeps the JSON requirement", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  const auth = { authorization: `Bearer ${token}` };
  for (const pathname of ["/api/logout-all", "/api/password", "/api/sync", "/api/login", "/api/signup"]) {
    assert.equal((await raw(s.base, "POST", pathname, auth, "{}")).status, 415, `${pathname} without a type`);
    assert.equal((await raw(s.base, "POST", pathname, { ...auth, "content-type": "text/plain" }, "{}")).status, 415, `${pathname} as text`);
  }
  assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 200, "a refused logout-all ended the session");
});
