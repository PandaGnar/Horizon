// Re-test: the login throttle when the clock steps backwards.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "../helpers.mjs";

// Severity: LOW (the attacker can't move the clock, but routine time sync does).
// Attack: keep guessing. Whenever the server's clock is stepped back by any amount (w32time/NTP corrections, VM
// resume, DST bugs), every throttle entry's `first` is now "in the future", and live() treats that as expired: all
// counts are wiped at once, including those of an address already cut off.
// Impact: an attacker who keeps hammering gets a fresh 10 (and 100) guesses after each small backward step.
// Intended: a backward step may shorten a window but must not erase it: clamp `first` to now() (keeping the count)
// instead of discarding the entry. That still satisfies throttle-clock-backwards (lockout ends 15 min after the fix).
test("a one-second backward clock step doesn't lift an active login throttle", async t => {
  let clock = Date.UTC(2026, 10, 2, 12);
  const s = await startServer({ now: () => clock });
  t.after(() => s.close());
  await s.signup();
  const guess = () => s.call("POST", "/api/login", { email: "a@example.com", password: "wrong password" }).then(r => r.status);
  for (let i = 0; i < 10; i++) await guess();
  assert.equal(await guess(), 429, "precondition: cut off");
  clock -= 1000;
  assert.equal(await guess(), 429, "the throttle was wiped by a 1 s clock correction");
});
