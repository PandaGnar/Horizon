// Decision E: a generation number in the database, bumped by every write that matters, recorded beside the database
// (<db>.history) and in a second copy outside the data folder (historyDir); a copy behind either one is a restore.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer, rec } from "../helpers.mjs";

function setUp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hz-sec3-gen-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, "data", "horizon.db");
  const historyDir = path.join(root, "state");
  const start = () => startServer({ dbPath, historyDir, allowSignup: true });
  const generation = s => Number(s.app.db.prepare("SELECT value FROM meta WHERE key = 'generation'").get().value);
  /** Copies the database (checkpointed) so it can be restored later; returns a function that restores it. */
  const copy = s => {
    s.app.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    fs.copyFileSync(dbPath, dbPath + ".copy");
    fs.copyFileSync(dbPath + ".history", dbPath + ".history.copy");
    return ({ withHistory = false } = {}) => {
      fs.copyFileSync(dbPath + ".copy", dbPath);
      for (const ext of ["-wal", "-shm"]) fs.rmSync(dbPath + ext, { force: true });
      if (withHistory) fs.copyFileSync(dbPath + ".history.copy", dbPath + ".history");
    };
  };
  return { root, dbPath, historyDir, start, generation, copy };
}

for (const [what, act] of [
  ["a password change", async (s, token) => assert.equal((await s.call("POST", "/api/password", { current: "correct horse", next: "battery staple" }, token)).status, 200)],
  ["a sign-out", async (s, token) => assert.equal((await s.call("POST", "/api/logout", {}, token)).status, 200)],
]) {
  test(`a copy taken before ${what} (and nothing else) is recognised as a restore`, async t => {
    const g = setUp(t);
    let s = await g.start();
    const token = await s.signup();
    const restore = g.copy(s);
    await act(s, token);
    await s.close();
    restore();
    s = await g.start();
    try {
      assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 401, "the ended session works again");
    } finally {
      await s.close();
    }
  });
}

test("a copy taken before a sign-up (and nothing else) gets a new epoch", async t => {
  const g = setUp(t);
  let s = await g.start();
  const token = await s.signup();
  const { epoch } = (await s.call("POST", "/api/sync", { cursor: 0, changes: [] }, token)).body;
  const restore = g.copy(s);
  await s.signup("b@example.com");
  await s.close();
  restore();
  s = await g.start();
  try {
    const login = await s.call("POST", "/api/login", { email: "a@example.com", password: "correct horse" });
    const probe = await s.call("POST", "/api/sync", { epoch, cursor: 0, changes: [] }, login.body.token);
    assert.notEqual(probe.body.epoch, epoch);
  } finally {
    await s.close();
  }
});

test("the generation goes up with every write that matters, and not with reads", async t => {
  let clock = Date.UTC(2026, 10, 2, 12);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hz-sec3-gen-"));
  const s = await startServer({ dbPath: path.join(root, "h.db"), historyDir: path.join(root, "state"), allowSignup: true, now: () => clock });
  t.after(async () => {
    await s.close(); // first: Windows can't delete the open database
    fs.rmSync(root, { recursive: true, force: true });
  });
  const generation = () => Number(s.app.db.prepare("SELECT value FROM meta WHERE key = 'generation'").get().value);
  const history = () => JSON.parse(fs.readFileSync(`${s.dbPath}.history`, "utf8"));
  let last = generation();
  const bumped = (what, yes = true) => {
    const now = generation();
    if (yes) assert.ok(now > last, `${what} didn't bump the generation`);
    else assert.equal(now, last, `${what} bumped the generation`);
    assert.equal(history().generation, now, `${what}: .history is behind`);
    last = now;
  };
  const token = await s.signup();
  bumped("sign-up");
  await s.call("GET", "/api/me", undefined, token);
  await s.call("POST", "/api/sync", { cursor: 0, changes: [] }, token);
  bumped("reads", false);
  await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("a", 1)] }, token);
  bumped("a record change");
  await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("a", 1)] }, token);
  bumped("a retried change", false);
  const second = await s.login();
  await s.call("POST", "/api/logout", {}, second);
  bumped("logout");
  await s.call("POST", "/api/logout-all", {}, token);
  bumped("logout-all");
  const third = await s.login();
  await s.call("POST", "/api/password", { current: "correct horse", next: "battery staple" }, third);
  bumped("a password change");
  clock += 91 * 86_400_000;
  await s.login("a@example.com", "battery staple"); // prunes the session the password change returned, now expired
  bumped("expiry pruning");
  assert.deepEqual(Object.keys(history()).sort(), ["epoch", "generation"]);
});

// The security2 test covers the whole-folder restore itself; this pins down where the second copy lives.
test("the second copy lives in historyDir, outside the data folder, and is owner-only on POSIX", async t => {
  const g = setUp(t);
  const s = await g.start();
  try {
    await s.signup();
    const files = fs.readdirSync(g.historyDir).filter(n => !n.endsWith(".tmp"));
    assert.equal(files.length, 1, files.join());
    const outside = JSON.parse(fs.readFileSync(path.join(g.historyDir, files[0]), "utf8"));
    assert.deepEqual(outside, JSON.parse(fs.readFileSync(`${g.dbPath}.history`, "utf8")));
    assert.equal(outside.generation, g.generation(s));
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(g.historyDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(g.historyDir, files[0])).mode & 0o777, 0o600);
    }
  } finally {
    await s.close();
  }
});

test("restoring the whole data folder is caught by the copy outside it, and restarts alone aren't", async t => {
  const g = setUp(t);
  let s = await g.start();
  const token = await s.signup();
  const first = await s.call("POST", "/api/sync", { cursor: 0, changes: [] }, token);
  await s.close();
  s = await g.start();
  const again = await s.call("POST", "/api/sync", { epoch: first.body.epoch, cursor: 0, changes: [] }, token);
  assert.equal(again.status, 200, "a plain restart ended the session");
  assert.equal(again.body.epoch, first.body.epoch, "a plain restart started a new epoch");
  const restore = g.copy(s);
  await s.call("POST", "/api/logout-all", {}, token);
  await s.close();
  restore({ withHistory: true });
  s = await g.start();
  try {
    assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 401, "the ended session works again");
  } finally {
    await s.close();
  }
});

test("losing the copy outside the data folder (or never having one) isn't mistaken for a restore", async t => {
  const g = setUp(t);
  let s = await g.start();
  const token = await s.signup();
  await s.close();
  fs.rmSync(g.historyDir, { recursive: true, force: true });
  s = await g.start();
  try {
    assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 200);
  } finally {
    await s.close();
  }
});

test("a database and .history from before generations (epoch + writes) are still checked, then upgraded", async t => {
  const g = setUp(t);
  let s = await g.start();
  const token = await s.signup();
  await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("a", 1), rec("b", 1)] }, token);
  const epoch = s.app.db.prepare("SELECT value FROM meta WHERE key = 'epoch'").get().value;
  const restore = g.copy(s);
  await s.call("POST", "/api/sync", { cursor: 2, changes: [rec("c", 1)] }, token);
  await s.close();
  // Make it look like an older release wrote all this: no generation in the database, the old history format.
  restore();
  const { DatabaseSync } = await import("node:sqlite");
  const old = new DatabaseSync(g.dbPath);
  old.exec("DELETE FROM meta WHERE key = 'generation'");
  old.close();
  fs.writeFileSync(`${g.dbPath}.history`, JSON.stringify({ epoch, writes: 3 }));
  fs.rmSync(g.historyDir, { recursive: true, force: true });
  s = await g.start();
  try {
    const probe = await s.call("POST", "/api/sync", { epoch, cursor: 0, changes: [] }, (await s.call("POST", "/api/login",
      { email: "a@example.com", password: "correct horse" })).body.token);
    assert.notEqual(probe.body.epoch, epoch, "a copy two writes behind an old-format history wasn't recognised");
    assert.ok(Number.isInteger(JSON.parse(fs.readFileSync(`${g.dbPath}.history`, "utf8")).generation));
  } finally {
    await s.close();
  }
});
