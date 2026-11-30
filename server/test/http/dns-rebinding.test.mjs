// Re-test: the Origin check against DNS rebinding.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startServer } from "../helpers.mjs";

function post(base, pathname, body, headers) {
  const { port } = new URL(base);
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...headers } }, res => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end(data);
  });
}

// Severity: MEDIUM for a freshly started server (LOW once it has an owner).
// Attack: DNS rebinding. The owner visits rebind.attacker.example, whose DNS then flips to 127.0.0.1. The attacker's
// page is now same-origin with the Horizon server as far as the browser is concerned: it sends JSON POSTs with
// Host: rebind.attacker.example:<port> and Origin: http://rebind.attacker.example:<port>. sameOrigin() compares
// Origin with the Host header, which the attacker chose, so it passes; the Host header itself is never checked.
// Impact: on a server with no account yet the attacker's page creates the owner account (sign-up then closes for the
// real owner); on any server it can run password guesses from the owner's own machine and read /api/config,
// even though the server only listens on 127.0.0.1.
// Intended: requests whose Host isn't one the server answers to (localhost / 127.0.0.1 / [::1] / the configured
// public host) are refused (421 or 403).
test("a rebinding page can't create the owner account on a loopback-only server", async t => {
  const s = await startServer();
  t.after(() => s.close());
  const { port } = new URL(s.base);
  const host = `rebind.attacker.example:${port}`;
  const status = await post(s.base, "/api/signup", { email: "attacker@example.com", password: "attacker-pass" },
    { host, origin: `http://${host}` });
  assert.notEqual(status, 201, "the attacker's page created the owner account");
});
