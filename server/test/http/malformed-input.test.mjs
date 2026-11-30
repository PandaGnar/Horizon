import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { startServer } from "../helpers.mjs";

describe("malformed input gets a 4xx, not a 500", () => {
  let s, token;
  before(async () => {
    s = await startServer();
    token = await s.signup();
  });
  after(() => s.close());

  const raw = (method, pathname, body, tok) => fetch(s.base + pathname, {
    method,
    headers: { "content-type": "application/json", ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
    body,
  });

  // Intended: a JSON body that is valid JSON but not an object is a client error (400).
  // Was: `const { email, password } = null` threw a TypeError, which the catch-all turned into a 500.
  test("login with a JSON `null` body is a 400", async () => {
    const r = await raw("POST", "/api/login", "null");
    assert.equal(r.status, 400);
  });

  // Intended: same as above for sync. Was: `body.changes` on null threw, giving a 500.
  test("sync with a JSON `null` body is a 400", async () => {
    const r = await raw("POST", "/api/sync", "null", token);
    assert.equal(r.status, 400);
  });

  // Intended: an oversized body gets the 413 the code builds ("Request is too large").
  // Was: readJson destroyed the request socket before the response was written, so the client
  // saw a connection reset (or no response) instead of a 413 it could show the user.
  test("an oversized sync body gets a 413 response", async () => {
    const big = JSON.stringify({ cursor: 0, changes: [], pad: "x".repeat(9 * 1024 * 1024) });
    const status = await new Promise(resolve => {
      const req = http.request(s.base + "/api/sync", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(big) },
      }, res => { res.resume(); resolve(res.statusCode); });
      req.on("error", e => resolve(`error: ${e.code}`));
      req.end(big);
    });
    assert.equal(status, 413);
  });
});

describe("static serving", () => {
  let s, dist;
  before(async () => {
    dist = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-static-"));
    fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>Horizon</title>");
    s = await startServer({ staticDir: dist });
  });
  after(async () => { await s.close(); fs.rmSync(dist, { recursive: true, force: true }); });

  // Intended: a URL with a malformed percent-escape is a bad request (4xx) or falls back to the app.
  // Was: decodeURIComponent threw URIError, and the catch-all reported a 500 and logged a stack trace.
  test("a malformed percent-escape in a page URL is not a 500", async () => {
    const r = await fetch(s.base + "/%E0%A4%A");
    assert.ok(r.status < 500, `got ${r.status}`);
  });
});
