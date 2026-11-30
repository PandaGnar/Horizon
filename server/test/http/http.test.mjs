import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { startServer } from "../helpers.mjs";

const MB = 1 << 20;

/**
 * Streams up to `limitMB` of chunked body to `pathname` over a raw socket that keeps writing after any response,
 * as a careless or hostile client would. Reports the response status line's code and Connection header, MB written
 * when the response arrived, and MB written in all before the server cut the connection (`cut` is false if it never did).
 */
function flood(base, pathname, headers = {}, limitMB = 200) {
  return new Promise(resolve => {
    const { hostname, port } = new URL(base);
    const socket = net.connect(Number(port), hostname);
    let sent = 0;
    let head = "";
    let result = { status: "no response" };
    let closed = false;
    socket.on("data", d => {
      if (result.answeredMB !== undefined) return;
      head += d;
      if (!head.includes("\r\n\r\n")) return;
      result = { status: Number(head.split(" ")[1]), connection: /^connection: (.*)$/im.exec(head)?.[1].trim(), answeredMB: sent / MB };
    });
    socket.on("error", () => {});
    socket.on("close", () => { closed = true; resolve({ ...result, totalMB: sent / MB, cut: true }); });
    const lines = Object.entries({ host: `${hostname}:${port}`, ...headers, "transfer-encoding": "chunked" }).map(([k, v]) => `${k}: ${v}\r\n`);
    socket.write(`POST ${pathname} HTTP/1.1\r\n${lines.join("")}\r\n`);
    const chunk = Buffer.concat([Buffer.from(`${MB.toString(16)}\r\n`), Buffer.alloc(MB, 120), Buffer.from("\r\n")]);
    const pump = () => {
      while (!closed && sent < limitMB * MB) {
        sent += MB;
        if (!socket.write(chunk)) return socket.once("drain", pump);
      }
      setTimeout(() => { if (!closed) { resolve({ ...result, totalMB: sent / MB, cut: false }); socket.destroy(); } }, 500);
    };
    pump();
  });
}

/** Sends only the headers of a request that declares `length` bytes, then waits. */
function declare(base, pathname, length, headers = {}) {
  return new Promise(resolve => {
    const req = http.request(base + pathname, { method: "POST", headers: { ...headers, "content-length": length } }, res => {
      resolve({ status: res.statusCode, connection: res.headers.connection });
      res.resume();
      req.destroy();
    });
    req.on("error", e => resolve({ error: e.code }));
    req.write("{");
    setTimeout(() => { resolve({ status: "no response" }); req.destroy(); }, 2000);
  });
}

describe("request size limits", () => {
  let s, token;
  before(async () => { s = await startServer(); token = await s.signup(); });
  after(() => s.close());

  test("a declared length over the limit is refused before the body is read", async () => {
    const r = await declare(s.base, "/api/sync", 100 * MB, { authorization: `Bearer ${token}` });
    assert.deepEqual(r, { status: 413, connection: "close" });
  });

  test("unauthenticated routes refuse a declared length over the limit too", async () => {
    assert.deepEqual(await declare(s.base, "/api/login", 100 * MB), { status: 413, connection: "close" });
    assert.deepEqual(await declare(s.base, "/", 100 * MB), { status: 413, connection: "close" });
  });

  test("a chunked body that grows past the limit gets a 413 without being read to the end", async () => {
    const r = await flood(s.base, "/api/sync", { authorization: `Bearer ${token}` });
    assert.equal(r.status, 413, JSON.stringify(r));
    assert.equal(r.connection, "close");
    assert.ok(r.answeredMB < 16, `answered after ${r.answeredMB} MB`);
    assert.ok(r.cut && r.totalMB < 24, `server read ${r.totalMB} MB in all`);
  });

  test("a chunked body to an unauthenticated route is not read without limit", async () => {
    const login = await flood(s.base, "/api/login");
    assert.equal(login.status, 413, JSON.stringify(login));
    assert.ok(login.cut && login.totalMB < 24, `login read ${login.totalMB} MB`);
    // Sync without a session answers 401 without reading the body; the rest must not be drained forever.
    const unauth = await flood(s.base, "/api/sync");
    assert.equal(unauth.status, 401, JSON.stringify(unauth));
    assert.equal(unauth.connection, "close");
    assert.ok(unauth.cut && unauth.totalMB < 24, `sync without a session read ${unauth.totalMB} MB`);
  });

  test("a client that goes quiet after a 413, holding its end open, is disconnected shortly after", async t => {
    const quiet = await startServer();
    t.after(() => quiet.close());
    const { hostname, port } = new URL(quiet.base);
    const socket = net.connect({ port: Number(port), host: hostname, allowHalfOpen: true });
    t.after(() => socket.destroy());
    socket.write(`POST /api/login HTTP/1.1\r\nhost: x\r\ncontent-length: ${100 * MB}\r\n\r\n{`);
    const reply = await new Promise(resolve => socket.once("data", d => resolve(String(d))));
    assert.match(reply, /^HTTP\/1.1 413/);
    const connections = () => new Promise(resolve => quiet.app.server.getConnections((_, n) => resolve(n)));
    assert.equal(await connections(), 1);
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(await connections(), 0, "the server still holds the connection");
  });

  test("the server still answers normally after refusing a large request", async () => {
    await declare(s.base, "/api/sync", 100 * MB, { authorization: `Bearer ${token}` });
    assert.equal((await s.call("POST", "/api/sync", { cursor: 0, changes: [] }, token)).status, 200);
  });
});

describe("request bodies and routes", () => {
  let s, token;
  before(async () => { s = await startServer(); token = await s.signup(); });
  after(() => s.close());
  const raw = (pathname, body, tok) => fetch(s.base + pathname, {
    method: "POST",
    headers: { "content-type": "application/json", ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
    body,
  }).then(async r => ({ status: r.status, body: await r.json() }));

  test("invalid JSON is a 400", async () => {
    assert.deepEqual(await raw("/api/sync", "{not json", token), { status: 400, body: { error: "Request body is not valid JSON" } });
    assert.equal((await raw("/api/login", "{")).status, 400);
  });

  test("a JSON array body is a 400", async () => {
    assert.deepEqual(await raw("/api/sync", "[]", token), { status: 400, body: { error: "Request body must be a JSON object" } });
    assert.equal((await raw("/api/signup", "[1]")).status, 400);
  });

  test("an unknown /api route is a 404 for a signed-in user and a 401 otherwise", async () => {
    assert.deepEqual(await s.call("GET", "/api/nope", undefined, token), { status: 404, body: { error: "Not found" } });
    assert.equal((await s.call("POST", "/api/sync/extra", {}, token)).status, 404);
    assert.equal((await s.call("GET", "/api/nope")).status, 401);
  });

  test("GET /api/health and /api/config need no session", async () => {
    assert.deepEqual(await s.call("GET", "/api/health"), { status: 200, body: { ok: true } });
    assert.deepEqual(await s.call("GET", "/api/config"), { status: 200, body: { signup: false } });
  });
});

describe("static files", () => {
  let s, root, dist;
  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-static-"));
    dist = path.join(root, "dist");
    fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
    fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html>");
    fs.writeFileSync(path.join(dist, "assets", "app-1234.js"), "js");
    fs.writeFileSync(path.join(dist, "assets", "app-1234.css"), "css");
    fs.writeFileSync(path.join(dist, "assets-x.js"), "root js");
    fs.writeFileSync(path.join(root, "secret.txt"), "outside");
    s = await startServer({ staticDir: dist });
  });
  after(async () => { await s.close(); fs.rmSync(root, { recursive: true, force: true }); });

  const get = async (pathname) => {
    // fetch would normalise ../ away, so send the path exactly as written.
    return new Promise((resolve, reject) => {
      http.get(s.base + "/", { path: pathname }, res => {
        let body = "";
        res.on("data", c => body += c);
        res.on("end", () => resolve({ status: res.statusCode, type: res.headers["content-type"], cache: res.headers["cache-control"], body }));
      }).on("error", reject);
    });
  };

  test("hashed files under <staticDir>/assets/ are immutable; other files and the app shell are not", async () => {
    assert.equal((await get("/assets/app-1234.js")).cache, "public, max-age=31536000, immutable");
    const lookalike = await get("/assets-x.js");
    assert.deepEqual([lookalike.body, lookalike.cache], ["root js", "no-cache"]);
    const page = await get("/some/route");
    assert.deepEqual([page.body, page.cache], ["<!doctype html>", "no-cache"]);
  });

  test("JavaScript and CSS are served with their MIME types", async () => {
    assert.equal((await get("/assets/app-1234.js")).type, "text/javascript");
    assert.equal((await get("/assets/app-1234.css")).type, "text/css");
    assert.equal((await get("/")).type, "text/html; charset=utf-8");
  });

  test("paths that climb out of the static directory get the app shell, never the file", async () => {
    for (const p of ["/../secret.txt", "/%2e%2e/secret.txt", "/%2e%2e%2fsecret.txt", "/assets/..%2f..%2fsecret.txt", "/..%5csecret.txt", "/../server/app.mjs"]) {
      const r = await get(p);
      assert.equal(r.status, 200, p);
      assert.equal(r.body, "<!doctype html>", p);
    }
  });
});
