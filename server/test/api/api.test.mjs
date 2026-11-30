import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { startServer, rec } from "../helpers.mjs";

const PW = "correct horse";

describe("accounts", () => {
  test("the first account can sign up, later ones are refused by default", async t => {
    const s = await startServer();
    t.after(() => s.close());
    assert.deepEqual((await s.call("GET", "/api/config")).body, { signup: true });
    await s.signup("owner@example.com");
    assert.deepEqual((await s.call("GET", "/api/config")).body, { signup: false });
    const second = await s.call("POST", "/api/signup", { email: "other@example.com", password: "long enough" });
    assert.equal(second.status, 403);
  });

  describe("with sign-up open", () => {
    let s;
    before(async () => { s = await startServer({ allowSignup: true }); });
    after(() => s.close());

    test("login accepts the right password, whatever the email's case and spacing, and rejects the wrong one", async () => {
      await s.signup("owner@example.com");
      const ok = await s.call("POST", "/api/login", { email: " Owner@Example.com ", password: PW });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.user.email, "owner@example.com");
      assert.equal((await s.call("POST", "/api/login", { email: "owner@example.com", password: "wrong password" })).status, 401);
      assert.equal((await s.call("POST", "/api/login", { email: "nobody@example.com", password: PW })).status, 401);
    });

    test("signup and login refuse passwords under 8 or over 200 characters, and malformed emails", async () => {
      for (const path of ["/api/signup", "/api/login"]) {
        for (const [email, password] of [["v@example.com", "x".repeat(7)], ["v@example.com", "x".repeat(201)],
          ["not-an-email", "long enough"], ["a b@example.com", "long enough"], [undefined, "long enough"], ["v@example.com", 12345678]]) {
          const r = await s.call("POST", path, { email, password });
          assert.equal(r.status, 400, `${path} ${email} ${String(password).length}`);
        }
      }
      assert.equal((await s.call("POST", "/api/login", { email: "v@example.com", password: "x".repeat(8) })).status, 401, "nothing was created");
    });

    test("a password of exactly 8 or 200 characters is accepted", async () => {
      await s.signup("eight@example.com", "x".repeat(8));
      await s.signup("twohundred@example.com", "y".repeat(200));
      assert.equal((await s.call("POST", "/api/login", { email: "twohundred@example.com", password: "y".repeat(200) })).status, 200);
    });

    test("signing up with an email that already has an account is a 409, whatever its case", async () => {
      await s.signup("dup@example.com");
      const r = await s.call("POST", "/api/signup", { email: "DUP@example.com", password: "another password" });
      assert.equal(r.status, 409);
      assert.equal((await s.call("POST", "/api/login", { email: "dup@example.com", password: PW })).status, 200, "the first password still works");
    });
  });
});

describe("login throttle", () => {
  let s, clock;
  before(async () => { s = await startServer({ allowSignup: true, now: () => clock }); });
  after(() => s.close());
  const login = (email, password) => s.call("POST", "/api/login", { email, password }).then(r => r.status);
  const fail = async (email, n) => { for (let i = 0; i < n; i++) assert.equal(await login(email, "wrong password"), 401); };

  test("ten failures are answered 401; the eleventh attempt is 429 even with the right password", async () => {
    clock = 1_000_000;
    await s.signup("t1@example.com");
    await fail("t1@example.com", 10);
    assert.equal(await login("t1@example.com", PW), 429);
  });

  test("a successful login clears the count", async () => {
    clock = 1_000_000;
    await s.signup("t2@example.com");
    await fail("t2@example.com", 9);
    assert.equal(await login("t2@example.com", PW), 200);
    await fail("t2@example.com", 10);
    assert.equal(await login("t2@example.com", PW), 429);
  });

  test("the count is per email", async () => {
    clock = 1_000_000;
    await s.signup("t3@example.com");
    await s.signup("t4@example.com");
    await fail("t3@example.com", 10);
    assert.equal(await login("t3@example.com", PW), 429);
    assert.equal(await login("t4@example.com", PW), 200);
  });

  test("the throttle lifts 15 minutes after the first failure", async () => {
    clock = 1_000_000;
    await s.signup("t5@example.com");
    await fail("t5@example.com", 10);
    clock += 15 * 60_000 - 1;
    assert.equal(await login("t5@example.com", PW), 429);
    clock += 1;
    assert.equal(await login("t5@example.com", PW), 200);
  });
});

describe("sessions", () => {
  let s, clock = 1_000;
  before(async () => { s = await startServer({ allowSignup: true, now: () => clock }); });
  after(() => s.close());
  const lastUsed = token => s.app.db.prepare("SELECT last_used FROM sessions WHERE token_hash = ?")
    .get(crypto.createHash("sha256").update(token).digest("hex"))?.last_used;

  test("sync requires a valid session, and logout ends it", async () => {
    assert.equal((await s.call("POST", "/api/sync", {})).status, 401);
    assert.equal((await s.call("POST", "/api/sync", {}, "made-up-token")).status, 401);
    const token = await s.signup("logout@example.com");
    assert.equal((await s.call("POST", "/api/sync", {}, token)).status, 200);
    assert.equal((await s.call("POST", "/api/logout", {}, token)).status, 200);
    assert.equal((await s.call("POST", "/api/sync", {}, token)).status, 401);
    assert.equal(lastUsed(token), undefined);
  });

  test("GET /api/me names the signed-in user", async () => {
    const token = await s.signup("me@example.com");
    const r = await s.call("GET", "/api/me", undefined, token);
    assert.deepEqual([r.status, r.body.user.email, typeof r.body.user.id], [200, "me@example.com", "string"]);
    assert.equal((await s.call("GET", "/api/me")).status, 401);
  });

  test("each authenticated request records when the session was last used", async () => {
    clock = 5_000;
    const token = await s.signup("used@example.com");
    assert.equal(lastUsed(token), 5_000);
    clock = 9_000;
    await s.call("GET", "/api/me", undefined, token);
    assert.equal(lastUsed(token), 9_000);
  });
});

describe("sync", () => {
  let s, n = 0;
  before(async () => { s = await startServer({ allowSignup: true, pageSize: 3 }); });
  after(() => s.close());
  const account = () => s.signup(`user${++n}@example.com`);
  const sync = (t, body) => s.call("POST", "/api/sync", body, t);

  test("pushed records come back on pull, in the order the server accepted them", async () => {
    const t = await account();
    const r = await sync(t, { cursor: 0, changes: [rec("b", 100), rec("a", 100)] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.changes.map(c => c.id), ["b", "a"]);
    assert.deepEqual([r.body.cursor, r.body.more, r.body.reset], [2, false, false]);
    assert.deepEqual(r.body.changes[0], { id: "b", type: "task", data: { title: "b" }, deleted: false, updatedAt: 100, device: "" });
  });

  test("a newer write replaces the record; an older one is ignored", async () => {
    const t = await account();
    await sync(t, { cursor: 0, changes: [rec("a", 100)] });
    await sync(t, { cursor: 1, changes: [rec("a", 200, { title: "newer" })] });
    const stale = await sync(t, { cursor: 2, changes: [rec("a", 150, { title: "stale" })] });
    // The stored winner comes back (decision I) though its seq isn't past the cursor, so the sender converges.
    assert.deepEqual([stale.body.changes.map(c => [c.id, c.data.title, c.updatedAt]), stale.body.cursor], [[["a", "newer", 200]], 2]);
    const all = await sync(t, { cursor: 0, changes: [] });
    assert.deepEqual(all.body.changes.map(c => [c.id, c.data.title, c.updatedAt]), [["a", "newer", 200]]);
  });

  test("re-sending the same change returns nothing new and leaves the cursor where it was", async () => {
    const t = await account();
    const first = await sync(t, { cursor: 0, changes: [rec("c", 300, { title: "once" })] });
    assert.equal(first.body.cursor, 1);
    const again = await sync(t, { cursor: 1, changes: [rec("c", 300, { title: "once" })] });
    assert.deepEqual([again.status, again.body.changes, again.body.cursor], [200, [], 1]);
  });

  test("deletes travel as tombstones", async () => {
    const t = await account();
    await sync(t, { cursor: 0, changes: [rec("a", 1), rec("b", 1)] });
    await sync(t, { cursor: 2, changes: [rec("b", 400, { title: "b" }, { deleted: true })] });
    const r = await sync(t, { cursor: 2, changes: [] });
    assert.deepEqual(r.body.changes.map(c => [c.id, c.deleted]), [["b", true]]);
  });

  test("large pulls are paged with `more`", async () => {
    const t = await account();
    await sync(t, { cursor: 0, changes: ["p1", "p2", "p3", "p4", "p5"].map(id => rec(id, 1)) });
    const p1 = await sync(t, { cursor: 0, changes: [] });
    assert.deepEqual([p1.body.changes.map(c => c.id), p1.body.more, p1.body.cursor], [["p1", "p2", "p3"], true, 3]);
    const p2 = await sync(t, { cursor: p1.body.cursor, changes: [] });
    assert.deepEqual([p2.body.changes.map(c => c.id), p2.body.more], [["p4", "p5"], false]);
  });

  test("accounts never see or overwrite each other's records, even with the same ids", async () => {
    const a = await account();
    const b = await account();
    await sync(a, { cursor: 0, changes: [rec("shared", 1, { title: "A's" }), rec("secret", 1)] });
    const rb = await sync(b, { cursor: 0, changes: [rec("shared", 2, { title: "B's" })] });
    assert.deepEqual(rb.body.changes.map(c => [c.id, c.data.title]), [["shared", "B's"]]);
    assert.equal(rb.body.cursor, 1, "B's seq is its own");
    const ra = await sync(a, { cursor: 0, changes: [] });
    assert.deepEqual(ra.body.changes.map(c => [c.id, c.data.title]), [["shared", "A's"], ["secret", "secret"]]);
  });

  test("a cursor ahead of the server asks the client to re-upload, and the pull restarts from 0", async () => {
    const t = await account();
    await sync(t, { cursor: 0, changes: [rec("x", 1), rec("y", 1)] });
    const r = await sync(t, { cursor: 999, changes: [] });
    assert.equal(r.body.reset, true);
    assert.deepEqual([r.body.changes.map(c => c.id), r.body.cursor], [["x", "y"], 2]);
  });

  test("a different epoch is reset even when the request also pushes changes, which are still saved", async () => {
    const t = await account();
    await sync(t, { cursor: 0, changes: [rec("x0", 1)] });
    const r = await sync(t, { epoch: "some-other-database", cursor: 999, changes: [rec("x1", 1)] });
    assert.equal(r.body.reset, true);
    assert.deepEqual(r.body.changes.map(c => c.id), ["x0", "x1"]);
  });

  test("every sync names the database's epoch, and a matching epoch is not reset", async () => {
    const t = await account();
    const first = await sync(t, { cursor: 0, changes: [rec("e1", 1)] });
    assert.equal(typeof first.body.epoch, "string");
    const next = await sync(t, { epoch: first.body.epoch, cursor: first.body.cursor, changes: [rec("e2", 2)] });
    assert.deepEqual([next.body.reset, next.body.epoch], [false, first.body.epoch]);
    assert.deepEqual(next.body.changes.map(c => c.id), ["e2"]);
  });

  test("a client from before epochs keeps its cursor on a database that was never restored", async () => {
    const t = await account();
    const first = await sync(t, { cursor: 0, changes: [rec("u1", 1), rec("u2", 1)] });
    const r = await sync(t, { cursor: first.body.cursor, changes: [rec("u3", 2)] });
    assert.equal(r.body.reset, false);
    assert.deepEqual(r.body.changes.map(c => c.id), ["u3"]);
  });

  test("equal timestamps are won by the higher device id in either arrival order; a retry is skipped", async () => {
    const t = await account();
    await sync(t, { cursor: 0, changes: [rec("t1", 5, { title: "B" }, { device: "b" }), rec("t2", 5, { title: "A" }, { device: "a" })] });
    await sync(t, { cursor: 0, changes: [rec("t1", 5, { title: "A" }, { device: "a" }), rec("t2", 5, { title: "B" }, { device: "b" })] });
    const before = await sync(t, { cursor: 0, changes: [] });
    assert.deepEqual(before.body.changes.map(c => [c.id, c.data.title, c.device]).sort(), [["t1", "B", "b"], ["t2", "B", "b"]]);
    const retry = await sync(t, { cursor: before.body.cursor, changes: [rec("t1", 5, { title: "B" }, { device: "b" })] });
    assert.deepEqual([retry.body.changes, retry.body.cursor], [[], before.body.cursor]);
  });

  test("malformed changes are rejected without saving anything", async () => {
    const t = await account();
    const ok = rec("ok", 1);
    const bad = [
      { ...ok, id: 7 }, { ...ok, id: "x".repeat(65) }, { ...ok, type: "virus" }, { ...ok, updatedAt: "1" },
      { ...ok, updatedAt: Infinity }, { ...ok, updatedAt: undefined }, { ...ok, data: null }, { ...ok, data: "text" },
      { ...ok, device: 3 }, { ...ok, device: "d".repeat(65) }, null, "change",
    ];
    for (const change of bad) {
      // JSON turns Infinity into null, which is just as invalid.
      const r = await sync(t, { cursor: 0, changes: [ok, change] });
      assert.equal(r.status, 400, JSON.stringify(change));
    }
    assert.deepEqual((await sync(t, { cursor: 0, changes: [] })).body.changes, []);
    const edge = await sync(t, { cursor: 0, changes: [{ ...ok, id: "x".repeat(64), device: "d".repeat(64), data: [] }] });
    assert.equal(edge.status, 200, "64-character ids and devices are allowed, and an array is an object");
  });

  test("at most 5000 changes are accepted in one sync", async () => {
    const t = await account();
    const many = n => Array.from({ length: n }, (_, i) => rec(`m${i}`, 1));
    assert.equal((await sync(t, { cursor: 0, changes: many(5001) })).status, 400);
    assert.equal((await sync(t, { cursor: 0, changes: [] })).body.cursor, 0);
    const r = await sync(t, { cursor: 0, changes: many(5000) });
    assert.deepEqual([r.status, r.body.cursor], [200, 3]);
  });

  test("a sync that fails part-way saves none of its changes", async ctx => {
    ctx.mock.method(console, "error", () => {});
    const t = await account();
    await sync(t, { cursor: 0, changes: [rec("before", 1)] });
    s.app.db.exec("CREATE TRIGGER boom BEFORE INSERT ON records WHEN NEW.id = 'boom' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    try {
      const r = await sync(t, { cursor: 1, changes: [rec("first", 2), rec("boom", 2)] });
      assert.equal(r.status, 500);
    } finally {
      s.app.db.exec("DROP TRIGGER boom");
    }
    const after = await sync(t, { cursor: 0, changes: [] });
    assert.deepEqual([after.body.changes.map(c => c.id), after.body.cursor], [["before"], 1]);
    const next = await sync(t, { cursor: 1, changes: [rec("first", 2)] });
    assert.deepEqual([next.body.changes.map(c => c.id), next.body.cursor], [["first"], 2]);
  });
});
