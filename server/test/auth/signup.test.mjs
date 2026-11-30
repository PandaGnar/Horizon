// Decision F: what counts toward the per-address sign-up limit, and SIGNUPS_PER_HOUR validation.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startServer } from "../helpers.mjs";

const serverEntry = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server.mjs");
const signupStatus = (s, email, password = "password123") => s.call("POST", "/api/signup", { email, password }).then(r => r.status);

test("refusals because sign-up is closed count toward the per-address limit", async t => {
  const s = await startServer({ signupsPerHour: 3 });
  t.after(() => s.close());
  assert.equal(await signupStatus(s, "owner@example.com"), 201);
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push(await signupStatus(s, `x${i}@example.com`));
  assert.deepEqual(statuses, [403, 403, 429, 429]);
});

test("invalid sign-ups (a bad email or password) aren't counted", async t => {
  const s = await startServer({ allowSignup: true, signupsPerHour: 2 });
  t.after(() => s.close());
  for (let i = 0; i < 10; i++) {
    assert.equal(await signupStatus(s, "not an email"), 400);
    assert.equal(await signupStatus(s, `ok${i}@example.com`, "short"), 400);
  }
  assert.equal(await signupStatus(s, "a@example.com"), 201);
  assert.equal(await signupStatus(s, "b@example.com"), 201);
  assert.equal(await signupStatus(s, "c@example.com"), 429);
});

test("a sign-up that loses a race for its email after hashing is still counted", async t => {
  const s = await startServer({ allowSignup: true, signupsPerHour: 3 });
  t.after(() => s.close());
  const statuses = await Promise.all(Array.from({ length: 6 }, () => signupStatus(s, "same@example.com")));
  assert.deepEqual(statuses.sort(), [201, 409, 409, 429, 429, 429]);
});

test("the sign-up limit is per /64 for IPv6 clients behind a trusted proxy", async t => {
  const s = await startServer({ allowSignup: true, signupsPerHour: 2, trustProxy: true });
  t.after(() => s.close());
  const from = (address, email) => fetch(s.base + "/api/signup", {
    method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": address },
    body: JSON.stringify({ email, password: "password123" }),
  }).then(async r => { await r.text(); return r.status; });
  assert.equal(await from("2001:db8:7:7::1", "a@example.com"), 201);
  assert.equal(await from("2001:db8:7:7::2", "b@example.com"), 201);
  assert.equal(await from("2001:db8:7:7::3", "c@example.com"), 429);
  assert.equal(await from("2001:db8:7:8::1", "d@example.com"), 201);
});

function startCli(env, ms = 10_000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hz-sec3-cli-"));
  const child = spawn(process.execPath, [serverEntry], {
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1", DB_PATH: path.join(dir, "h.db"), HISTORY_PATH: path.join(dir, "state"),
      BACKUP_INTERVAL_HOURS: "0", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stderr.on("data", c => { stderr += c; });
  return new Promise(resolve => {
    const timer = setTimeout(() => child.kill(), ms);
    child.stdout.on("data", c => { stdout += c; if (stdout.includes("Horizon server on")) child.kill(); });
    child.on("exit", code => {
      clearTimeout(timer);
      fs.rmSync(dir, { recursive: true, force: true });
      resolve({ code, stdout, stderr });
    });
  });
}

for (const value of ["0", "1.5", "1e3x", " 7"]) {
  test(`SIGNUPS_PER_HOUR=${JSON.stringify(value)} stops the server with an error naming it`, async () => {
    const r = await startCli({ SIGNUPS_PER_HOUR: value });
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stderr, /SIGNUPS_PER_HOUR/);
  });
}

test("a valid SIGNUPS_PER_HOUR, or an empty one, starts the server", async () => {
  for (const value of ["5", "100000", ""]) {
    const r = await startCli({ SIGNUPS_PER_HOUR: value });
    assert.match(r.stdout, /Horizon server on/, `${JSON.stringify(value)}: ${r.stderr}`);
  }
});
