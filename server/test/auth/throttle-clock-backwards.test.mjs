import { test } from "node:test";
import assert from "node:assert/strict";
import { startServer } from "../helpers.mjs";

// Intended: the failed-login throttle locks an email out for at most 15 minutes ("Try again in 15 minutes").
// Actual: it compares wall-clock timestamps, and `now() - first < 15 min` is also true when `first` is in the future.
// If the clock was ahead when the failures were recorded and is then corrected backwards (NTP; the same scenario as
// the backup-rotation test in backup/rotation-and-cli), the owner is locked out until the clock passes the old,
// future time: here a full day, instead of 15 minutes.
test("a clock corrected backwards does not extend the login lockout past 15 minutes", async t => {
  let clock = Date.UTC(2026, 10, 3, 12); // a day ahead
  const s = await startServer({ now: () => clock });
  t.after(() => s.close());
  await s.signup();
  for (let i = 0; i < 10; i++)
    assert.equal((await s.call("POST", "/api/login", { email: "a@example.com", password: "wrong password" })).status, 401);
  clock -= 24 * 3600_000; // NTP corrects the clock
  clock += 16 * 60_000; // 16 real minutes later
  const r = await s.call("POST", "/api/login", { email: "a@example.com", password: "correct horse" });
  assert.equal(r.status, 200, `still locked out: ${JSON.stringify(r.body)}`);
});
