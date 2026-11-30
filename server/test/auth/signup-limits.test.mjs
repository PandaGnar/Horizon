// Re-test: the per-address sign-up limit and the SIGNUPS_PER_HOUR knob.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startServer } from "../helpers.mjs";

const serverEntry = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server.mjs");

// Severity: LOW-MEDIUM (only with ALLOW_SIGNUP=1).
// Attack: send many sign-ups from one address at the same moment. The limiter is checked before the password is
// hashed (an await) but only counted after it, so every concurrent request passes the check before any is counted.
// (The login throttle counts first, "so concurrent guesses can't all slip in"; sign-up doesn't.)
// Impact: one address creates any number of accounts per hour, filling the disk (each account may store unlimited
// 1 MB records) and defeating SIGNUPS_PER_HOUR.
// Intended: count the sign-up before the await (undo it if the sign-up is then refused), so at most `signupsPerHour`
// succeed however they are timed.
test("concurrent sign-ups from one address can't exceed signupsPerHour", async t => {
  const s = await startServer({ allowSignup: true, signupsPerHour: 3 });
  t.after(() => s.close());
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) =>
    s.call("POST", "/api/signup", { email: `bot${i}@example.com`, password: "password123" })));
  const created = results.filter(r => r.status === 201).length;
  assert.ok(created <= 3, `${created} accounts created from one address with a limit of 3 an hour`);
});

// Severity: LOW.
// Attack: with sign-up open, POST /api/signup for candidate emails. An existing one answers 409 "already exists",
// and failed sign-ups are never counted, so it can be repeated without limit.
// Impact: unthrottled account enumeration, which the dummy-hash work on /api/login was meant to prevent.
// Intended: refused sign-ups count toward the per-address limit too (or the 409 is throttled like a failed login).
test("probing for existing accounts through sign-up is rate limited", async t => {
  const s = await startServer({ allowSignup: true, signupsPerHour: 3 });
  t.after(() => s.close());
  await s.signup("owner@example.com");
  const statuses = [];
  for (let i = 0; i < 50; i++)
    statuses.push((await s.call("POST", "/api/signup", { email: "owner@example.com", password: "password123" })).status);
  assert.ok(statuses.includes(429), `50 probes answered ${[...new Set(statuses)].join("/")}, never 429`);
});

/** Starts server.mjs with `env` and reports whether it exited within `ms` (it kills it otherwise). */
function startCli(env, ms = 2500) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sec2-"));
  const child = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", DB_PATH: path.join(dir, "h.db"), BACKUP_INTERVAL_HOURS: "0", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", c => { stderr += c; });
  return new Promise(resolve => {
    const timer = setTimeout(() => { child.kill(); }, ms);
    child.on("exit", code => {
      clearTimeout(timer);
      fs.rmSync(dir, { recursive: true, force: true });
      resolve({ code, stderr });
    });
  });
}

// Severity: LOW.
// Attack/mistake: SIGNUPS_PER_HOUR is a test knob (the e2e harness sets 100000, scripts/test.env 1000). It is passed
// through Number() unchecked: "abc", "1e9 " typos or "Infinity" give NaN/Infinity, and `count >= NaN` is never true,
// so the limit silently disappears. README promises "Invalid values stop the server with an error naming the variable".
// Impact: an operator who copies the test env (or mistypes the value) runs with no sign-up limit and no warning.
// Intended: SIGNUPS_PER_HOUR must be a positive whole number, else the server exits 1 naming it (like BACKUP_KEEP).
for (const value of ["abc", "Infinity", "-5"]) {
  test(`SIGNUPS_PER_HOUR=${value} stops the server with an error naming it`, async () => {
    const r = await startCli({ ALLOW_SIGNUP: "1", SIGNUPS_PER_HOUR: value });
    assert.equal(r.code, 1, "the server kept running with an invalid SIGNUPS_PER_HOUR");
    assert.match(r.stderr, /SIGNUPS_PER_HOUR/);
  });
}
