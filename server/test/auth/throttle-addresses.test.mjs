// Re-test: the login throttle's notion of "one address".
import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "../helpers.mjs";

async function loginFrom(s, address, email, password = "wrong password") {
  const res = await fetch(s.base + "/api/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": address },
    body: JSON.stringify({ email, password }),
  });
  return res.status;
}

// Severity: MEDIUM (internet-facing IPv6 deployments behind a proxy, i.e. TRUST_PROXY=1; the same applies to direct
// IPv6 clients, which can't be reproduced on loopback).
// Attack: an IPv6 client normally controls a whole /64 (2^64 addresses). Each guess comes from a fresh address in it.
// The throttle keys on the exact address string, so every guess is a new (address, email) and a new address.
// Impact: unlimited online password guessing against the owner; the 10-per-(address, email) and the
// 100-per-address caps are both void.
// Intended: IPv6 addresses are throttled by /64 prefix (and IPv4-mapped IPv6 folded to plain IPv4).
test("guesses from different addresses in one IPv6 /64 share a throttle", async t => {
  const s = await startServer({ trustProxy: true });
  t.after(() => s.close());
  await s.signup("owner@example.com");
  const statuses = [];
  for (let i = 1; i <= 30; i++) statuses.push(await loginFrom(s, `2001:db8:1:2::${i.toString(16)}`, "owner@example.com"));
  assert.ok(statuses.includes(429), `30 guesses from one /64 got ${[...new Set(statuses)].join("/")}, never 429`);
});

// Severity: LOW.
// Attack: the same IPv4 client is written as "203.0.113.5" by one hop and "::ffff:203.0.113.5" by another (dual-stack
// proxies and Node's own dual-stack sockets do this); a proxy that appends the port does likewise per connection.
// Impact: each spelling gets its own budget, multiplying the per-address limits.
// Intended: addresses are canonicalised (IPv4-mapped → IPv4, port stripped) before keying the throttle.
test("one IPv4 client spelled as IPv4-mapped IPv6 doesn't get a second budget", async t => {
  const s = await startServer({ trustProxy: true });
  t.after(() => s.close());
  await s.signup("owner@example.com");
  for (let i = 0; i < 10; i++) await loginFrom(s, "203.0.113.5", "owner@example.com");
  assert.equal(await loginFrom(s, "203.0.113.5", "owner@example.com"), 429, "precondition: the plain spelling is cut off");
  assert.equal(await loginFrom(s, "::ffff:203.0.113.5", "owner@example.com"), 429, "the mapped spelling still guesses");
});
