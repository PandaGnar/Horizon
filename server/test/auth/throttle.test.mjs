// Decision C: the login throttle's per-email ceiling, address keying and backward clock steps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "../helpers.mjs";

const PW = "correct horse";

function loginFrom(s, address, email = "owner@example.com", password = "wrong password") {
  return fetch(s.base + "/api/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": address },
    body: JSON.stringify({ email, password }),
  }).then(async r => { await r.text(); return r.status; });
}

// Ported from the reviewer's rev3 file, adjusted to decision C (a ceiling of 50 per email; each address in its own
// /64, since addresses in one /64 now share a budget anyway).
test("one email takes at most 50 failed guesses per 15 minutes, across addresses", async t => {
  const s = await startServer({ trustProxy: true });
  t.after(() => s.close());
  await s.signup("owner@example.com", PW);
  let tried = 0, throttled = 0;
  for (let net = 1; net <= 8; net++) for (let i = 0; i < 10; i++) {
    const status = await loginFrom(s, `2001:db8:${net}::1`, "owner@example.com", `wrong-${net}-${i}`);
    if (status === 401) tried++; else if (status === 429) throttled++;
  }
  assert.equal(tried, 50, `${tried} wrong guesses accepted for one email, ${throttled} throttled`);
  assert.equal(throttled, 30);
});

test("the per-email ceiling ends 15 minutes after it began, and doesn't touch other emails", async t => {
  let clock = Date.UTC(2026, 10, 2, 12);
  const s = await startServer({ trustProxy: true, allowSignup: true, now: () => clock });
  t.after(() => s.close());
  await s.signup("owner@example.com", PW);
  await s.signup("other@example.com", PW);
  for (let net = 1; net <= 5; net++) for (let i = 0; i < 10; i++) await loginFrom(s, `198.51.100.${net}`);
  assert.equal(await loginFrom(s, "198.51.100.200", "owner@example.com", PW), 429, "the ceiling holds for a fresh address");
  assert.equal(await loginFrom(s, "198.51.100.200", "other@example.com", PW), 200, "another email is unaffected");
  clock += 15 * 60_000;
  assert.equal(await loginFrom(s, "198.51.100.200", "owner@example.com", PW), 200);
});

test("addresses in different /64s get their own per-address budgets", async t => {
  const s = await startServer({ trustProxy: true });
  t.after(() => s.close());
  await s.signup("owner@example.com", PW);
  for (let i = 1; i <= 10; i++) assert.equal(await loginFrom(s, `2001:db8:1:2::${i}`), 401);
  assert.equal(await loginFrom(s, "2001:db8:1:2:ffff:ffff:ffff:ffff"), 429, "same /64");
  assert.equal(await loginFrom(s, "2001:db8:1:3::1"), 401, "the neighbouring /64 is someone else");
});

test("ports and spellings of one address share its budget", async t => {
  const s = await startServer({ trustProxy: true });
  t.after(() => s.close());
  await s.signup("owner@example.com", PW);
  for (let i = 0; i < 10; i++) await loginFrom(s, `203.0.113.5:${5000 + i}`);
  for (const spelling of ["203.0.113.5", "::ffff:203.0.113.5", "::FFFF:cb00:7105", "[::ffff:203.0.113.5]:443"])
    assert.equal(await loginFrom(s, spelling), 429, spelling);
  for (let i = 0; i < 10; i++) await loginFrom(s, `[2001:db8:5::${i + 1}]:443`);
  assert.equal(await loginFrom(s, "2001:0db8:0005:0000::abcd"), 429, "a bracketed IPv6 address with a port");
});

test("a backward clock step keeps the count and only shortens the window", async t => {
  let clock = Date.UTC(2026, 10, 2, 12);
  const s = await startServer({ now: () => clock });
  t.after(() => s.close());
  await s.signup();
  const guess = (password = "wrong password") =>
    s.call("POST", "/api/login", { email: "a@example.com", password }).then(r => r.status);
  for (let i = 0; i < 10; i++) await guess();
  clock -= 5 * 60_000;
  assert.equal(await guess(PW), 429, "the step wiped the count");
  clock += 15 * 60_000 - 1;
  assert.equal(await guess(PW), 429, "the window runs 15 minutes from the step");
  clock += 1;
  assert.equal(await guess(PW), 200);
});
