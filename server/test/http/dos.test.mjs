import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import v8 from "node:v8";
import vm from "node:vm";
import { startServer } from "../helpers.mjs";

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc");

// Severity: MEDIUM (unauthenticated memory exhaustion).
// Attack: POST /api/login with a different made-up email each time. Every failure adds an entry to the in-memory
// `failures` map, and only a successful login for that email removes it, so for unknown emails it never goes away.
// Unknown emails skip scrypt, so this runs at tens of thousands of requests per second: about 400 bytes per entry,
// or about 12 MB/s from one client here.
// Impact: the heap grows until the process runs out of memory and dies. The throttle itself becomes the DoS.
// Intended: the throttle's memory is bounded (prune expired entries and cap the map size), so 60,000 junk emails
// leave no lasting growth.
test("logins with 60,000 different unknown emails don't grow the server's memory without bound", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const agent = new http.Agent({ keepAlive: true, maxSockets: 50 });
  t.after(() => agent.destroy());
  const { port } = new URL(s.base);
  const login = i => new Promise((resolve, reject) => {
    const data = JSON.stringify({ email: `${i}-${"a".repeat(220)}@example.com`, password: "wrong password" });
    const req = http.request({
      host: "127.0.0.1", port, path: "/api/login", method: "POST", agent,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) },
    }, res => {
      res.resume();
      res.on("end", resolve);
    });
    req.on("error", reject);
    req.end(data);
  });
  await Promise.all(Array.from({ length: 50 }, (_, i) => login(`warm${i}`)));
  gc();
  const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < 60_000; i += 50) await Promise.all(Array.from({ length: 50 }, (_, k) => login(i + k)));
  gc();
  const grown = (process.memoryUsage().heapUsed - before) / 1e6;
  assert.ok(grown < 5, `heap grew by ${grown.toFixed(1)} MB and stays grown`);
});

// Severity: LOW. It needs an account: on a single-user server that's the owner, and with ALLOW_SIGNUP=1 anyone.
// Attack: push one ~7 MB record per sync (each request stays under the 8 MB body limit), repeat, then pull from
// cursor 0. Pages are cut at `pageSize` rows (2000), never by size, so one response holds every record. Here three
// records make a 21 MB reply; 2000 of them would be ~14 GB, built in memory with JSON.parse and JSON.stringify.
// There is also no per-user storage quota, so the same loop fills the disk.
// Impact: one pull crashes the server with out-of-memory for everyone, and the account can't sync again because
// every retry repeats the same pull.
// Intended: a page stops once it reaches about MAX_BODY bytes (always with at least one record) and sets `more`.
// Optionally add a per-record size cap and a per-user quota.
// (Changed once the per-record cap of 1 MB landed: 20 records just under the cap, 20 MB in all, instead of three
// 7 MB records, which the cap now refuses. One unpaged reply would still be past the 16 MB bound.)
test("a sync response is cut into pages by size, not only by row count", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const token = await s.signup();
  const big = "x".repeat(1024 * 1024 - 100);
  for (let i = 0; i < 20; i += 5) {
    const changes = Array.from({ length: 5 }, (_, k) => ({ id: `r${i + k}`, type: "task", updatedAt: 1, data: { t: big } }));
    const r = await s.call("POST", "/api/sync", { cursor: 0, changes }, token);
    assert.equal(r.status, 200);
  }
  const res = await fetch(s.base + "/api/sync", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ cursor: 0 }),
  });
  const text = await res.text();
  assert.ok(text.length <= 16 * 1024 * 1024, `one sync response was ${(text.length / 1e6).toFixed(1)} MB`);
  assert.equal(JSON.parse(text).more, true);
});
