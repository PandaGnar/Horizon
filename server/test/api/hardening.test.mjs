// Hardening decided after the security review: record validation, sessions, password change, throttles, sign-up,
// request checks, security headers and restores, beyond what the other folders pin down.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer, rec } from "../helpers.mjs";
import { backupDatabase } from "../../backup.mjs";

const DAY = 86_400_000;
const PW = "correct horse";
const sessionCount = s => s.app.db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n;

describe("record validation", () => {
  let s, token;
  before(async () => { s = await startServer(); token = await s.signup(); });
  after(() => s.close());
  const sync = changes => s.call("POST", "/api/sync", { cursor: 0, changes }, token);

  test("ids are 1 to 64 letters, digits, - or _, and never \"inbox\"; the error names the id", async () => {
    for (const id of ["", "a b", "a.b", "a/b", "é", "inbox", "x\n"]) {
      const r = await sync([rec("fine", 1), rec(id, 1)]);
      assert.equal(r.status, 400, JSON.stringify(id));
      assert.ok(r.body.error.includes(JSON.stringify(id)), `${r.body.error} should name ${JSON.stringify(id)}`);
    }
    assert.equal((await sync([rec("Az09_-", 1), rec(crypto.randomUUID(), 1), rec("Inbox", 1)])).status, 200);
  });

  test("updatedAt is a positive safe integer at most 30 days ahead of the server's clock", async () => {
    for (const updatedAt of [0, -1, 1.5, 2 ** 53, Date.now() + 31 * DAY]) {
      const r = await sync([rec("when", updatedAt)]);
      assert.equal(r.status, 400, String(updatedAt));
      assert.match(r.body.error, /"when"/);
    }
    assert.equal((await sync([rec("soon", Date.now() + 29 * DAY)])).status, 200);
  });

  test("a change's data is at most 1 MB once encoded", async () => {
    const over = await sync([rec("big", 1, { t: "x".repeat(1024 * 1024) })]);
    assert.equal(over.status, 400);
    assert.match(over.body.error, /"big"/);
    // { "t": "…" } adds 8 bytes of JSON around the string.
    assert.equal((await sync([rec("fits", 1, { t: "x".repeat(1024 * 1024 - 8) })])).status, 200);
  });

  test("nothing from a rejected sync is saved", async () => {
    await sync([rec("kept", 1), rec("inbox", 1)]);
    const all = await sync([]);
    assert.ok(!all.body.changes.some(c => c.id === "kept"));
  });
});

describe("sync paging by size", () => {
  test("a page holds about 4 MB, then says more, and the next page carries on", async t => {
    const s = await startServer();
    t.after(() => s.close());
    const token = await s.signup();
    const mb = "x".repeat(1000 * 1000);
    for (let i = 0; i < 6; i++)
      assert.equal((await s.call("POST", "/api/sync", { cursor: 0, changes: [rec(`m${i}`, 1, { t: mb })] }, token)).status, 200);
    const p1 = await s.call("POST", "/api/sync", { cursor: 0 }, token);
    assert.deepEqual([p1.body.changes.length, p1.body.more], [4, true]);
    const p2 = await s.call("POST", "/api/sync", { cursor: p1.body.cursor }, token);
    assert.deepEqual([p2.body.changes.map(c => c.id), p2.body.more], [["m4", "m5"], false]);
  });

  test("a single record larger than a page (stored before the size limit) still comes through", async t => {
    const s = await startServer();
    t.after(() => s.close());
    const token = await s.signup();
    await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("small", 1)] }, token);
    const user = s.app.db.prepare("SELECT id FROM users").get().id;
    s.app.db.prepare("INSERT INTO records (user_id, id, type, data, updated_at, seq) VALUES (?, 'huge', 'task', ?, 1, 2)")
      .run(user, JSON.stringify({ t: "y".repeat(5 * 1024 * 1024) }));
    s.app.db.prepare("UPDATE counters SET seq = 2").run();
    const p1 = await s.call("POST", "/api/sync", { cursor: 1 }, token);
    assert.deepEqual([p1.body.changes.map(c => c.id), p1.body.more, p1.body.cursor], [["huge"], false, 2]);
  });
});

describe("sessions", () => {
  test("a session expires after 90 idle days, and is deleted when it's found expired", async t => {
    let clock = Date.now();
    const s = await startServer({ now: () => clock });
    t.after(() => s.close());
    const token = await s.signup();
    clock += 89 * DAY;
    assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 200, "89 idle days is fine");
    clock += 90 * DAY;
    assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 401);
    assert.equal(sessionCount(s), 0);
  });

  test("a session in steady use still ends a year after it was created", async t => {
    let clock = Date.now();
    const s = await startServer({ now: () => clock });
    t.after(() => s.close());
    const token = await s.signup();
    for (let d = 0; d < 360; d += 30) {
      clock += 30 * DAY;
      const status = (await s.call("GET", "/api/me", undefined, token)).status;
      assert.equal(status, d + 30 < 365 ? 200 : 401, `day ${d + 30}`);
    }
    clock += 10 * DAY; // day 370
    assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 401);
  });

  test("POST /api/logout-all ends every session of the user, the current one included, and no one else's", async t => {
    const s = await startServer({ allowSignup: true });
    t.after(() => s.close());
    const a1 = await s.signup("a@example.com");
    const a2 = await s.login("a@example.com");
    const b = await s.signup("b@example.com");
    assert.deepEqual(await s.call("POST", "/api/logout-all", {}, a1), { status: 200, body: { ok: true } });
    for (const token of [a1, a2]) assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 401);
    assert.equal((await s.call("GET", "/api/me", undefined, b)).status, 200);
  });
});

describe("password change", () => {
  test("checks the current password, ends every session, and returns a fresh one", async t => {
    const s = await startServer();
    t.after(() => s.close());
    const t1 = await s.signup("a@example.com");
    const t2 = await s.login("a@example.com");
    const r = await s.call("POST", "/api/password", { current: PW, next: "a new password" }, t1);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.user.email, "a@example.com");
    for (const token of [t1, t2]) assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 401);
    assert.equal((await s.call("GET", "/api/me", undefined, r.body.token)).status, 200);
    assert.equal((await s.call("POST", "/api/login", { email: "a@example.com", password: PW })).status, 401);
    assert.equal((await s.call("POST", "/api/login", { email: "a@example.com", password: "a new password" })).status, 200);
  });

  test("the new password follows the sign-up rules", async t => {
    const s = await startServer();
    t.after(() => s.close());
    const token = await s.signup();
    for (const next of ["short", "x".repeat(201), 12345678, undefined])
      assert.equal((await s.call("POST", "/api/password", { current: PW, next }, token)).status, 400, String(next));
    assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 200, "nothing changed");
  });

  test("a wrong current password is a 401 that counts toward the login throttle", async t => {
    const s = await startServer();
    t.after(() => s.close());
    const token = await s.signup();
    for (let i = 0; i < 10; i++)
      assert.equal((await s.call("POST", "/api/password", { current: "wrong password", next: "a new password" }, token)).status, 401);
    assert.equal((await s.call("POST", "/api/password", { current: PW, next: "a new password" }, token)).status, 429);
    assert.equal((await s.call("POST", "/api/login", { email: "a@example.com", password: PW })).status, 429);
    assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 200, "the session itself still works");
  });

  test("needs a session", async t => {
    const s = await startServer();
    t.after(() => s.close());
    await s.signup();
    assert.equal((await s.call("POST", "/api/password", { current: PW, next: "a new password" })).status, 401);
  });
});

describe("login throttle", () => {
  test("one address is cut off after 100 failures across any emails", async t => {
    const s = await startServer({ allowSignup: true });
    t.after(() => s.close());
    await s.signup("owner@example.com");
    for (let i = 0; i < 100; i++)
      assert.equal((await s.call("POST", "/api/login", { email: `guess${i}@example.com`, password: "wrong password" })).status, 401, `attempt ${i}`);
    assert.equal((await s.call("POST", "/api/login", { email: "owner@example.com", password: PW })).status, 429);
  });

  test("with trustProxy, the client address comes from the last X-Forwarded-For entry; without it, the header is ignored", async t => {
    const attempt = (s, xff, password) => fetch(s.base + "/api/login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": xff },
      body: JSON.stringify({ email: "a@example.com", password }),
    }).then(r => r.status);
    for (const trustProxy of [true, false]) {
      const s = await startServer({ trustProxy });
      t.after(() => s.close());
      await s.signup();
      // The client can write anything before the entry its proxy appends; varying it doesn't escape the throttle.
      for (let i = 0; i < 10; i++) assert.equal(await attempt(s, `9.9.9.${i}, 10.0.0.1`, "wrong password"), 401);
      assert.equal(await attempt(s, "5.5.5.5, 10.0.0.1", PW), 429, `trustProxy: ${trustProxy}`);
      assert.equal(await attempt(s, "10.0.0.2", PW), trustProxy ? 200 : 429, `trustProxy: ${trustProxy}`);
    }
  });
});

describe("sign-up", () => {
  test("sign-ups racing for the first account, or for one email, end with one account and a clean refusal", async t => {
    const errors = t.mock.method(console, "error", () => {});
    for (const [allowSignup, emails, refusal] of [[false, ["a@example.com", "b@example.com"], 403], [true, ["c@example.com", "c@example.com"], 409]]) {
      const s = await startServer({ allowSignup });
      t.after(() => s.close());
      const statuses = await Promise.all(emails.map(email => s.call("POST", "/api/signup", { email, password: PW }).then(r => r.status)));
      assert.deepEqual(statuses.sort(), [201, refusal]);
      assert.equal(s.app.db.prepare("SELECT COUNT(*) AS n FROM users").get().n, 1);
    }
    assert.equal(errors.mock.callCount(), 0, "a refused sign-up went on after answering");
  });

  test("with sign-up open, one address can create at most 30 accounts an hour", async t => {
    let clock = Date.now();
    const s = await startServer({ allowSignup: true, now: () => clock });
    t.after(() => s.close());
    for (let i = 0; i < 30; i++) await s.signup(`u${i}@example.com`);
    const r = await s.call("POST", "/api/signup", { email: "u30@example.com", password: PW });
    assert.equal(r.status, 429);
    clock += 3600_000;
    await s.signup("u30@example.com");
  });
});

describe("request checks", () => {
  let s, token;
  before(async () => { s = await startServer(); token = await s.signup(); });
  after(() => s.close());
  const post = (pathname, headers, body = "{}") => fetch(s.base + pathname, { method: "POST", headers, body })
    .then(async r => ({ status: r.status, body: await r.json() }));

  test("POST /api/* needs Content-Type: application/json", async () => {
    const auth = { authorization: `Bearer ${token}` };
    for (const type of ["text/plain;charset=UTF-8", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
      assert.equal((await post("/api/login", { "content-type": type }, JSON.stringify({ email: "a@example.com", password: PW }))).status, 415, type);
      assert.equal((await post("/api/sync", { ...auth, "content-type": type })).status, 415, type);
      // POST /api/logout takes any Content-Type since decision B (http/logout-content-type); logout-all doesn't.
      assert.equal((await post("/api/logout-all", { ...auth, "content-type": type })).status, 415, type);
    }
    assert.equal((await post("/api/sync", { ...auth, "content-type": "Application/JSON; charset=utf-8" })).status, 200);
    assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 200, "the refused logout didn't end the session");
  });

  test("a request whose Origin isn't this server is refused; a matching Origin is fine", async () => {
    const json = { "content-type": "application/json", authorization: `Bearer ${token}` };
    const host = new URL(s.base).host;
    // The scheme isn't compared: behind an HTTPS proxy the page is https while this server sees plain HTTP.
    for (const origin of ["https://evil.example", `http://127.0.0.1.evil.example:${new URL(s.base).port}`, "null"])
      assert.equal((await post("/api/sync", { ...json, origin })).status, 403, origin);
    assert.equal((await post("/api/sync", { ...json, origin: `http://${host}` })).status, 200);
  });
});

describe("security headers", () => {
  let s, dist;
  before(async () => {
    dist = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-headers-"));
    fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html>");
    s = await startServer({ staticDir: dist });
  });
  after(async () => { await s.close(); fs.rmSync(dist, { recursive: true, force: true }); });

  test("pages get the Content-Security-Policy and the framing, sniffing and referrer headers", async () => {
    for (const pathname of ["/", "/some/route"]) {
      const r = await fetch(s.base + pathname);
      await r.text();
      assert.equal(r.headers.get("content-security-policy"),
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; " +
        "frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'", pathname);
      assert.deepEqual([r.headers.get("x-frame-options"), r.headers.get("x-content-type-options"), r.headers.get("referrer-policy")],
        ["DENY", "nosniff", "no-referrer"], pathname);
    }
  });

  test("API responses, errors included, get nosniff, DENY, no-referrer and no-store", async () => {
    for (const pathname of ["/api/health", "/api/nope"]) {
      const r = await fetch(s.base + pathname);
      await r.text();
      assert.deepEqual([r.headers.get("x-content-type-options"), r.headers.get("x-frame-options"), r.headers.get("referrer-policy"), r.headers.get("cache-control")],
        ["nosniff", "DENY", "no-referrer", "no-store"], pathname);
    }
  });
});

describe("restores and snapshots", () => {
  test("a snapshot holds no sessions", async t => {
    const s = await startServer();
    t.after(() => s.close());
    await s.signup();
    const { DatabaseSync } = await import("node:sqlite");
    const snap = new DatabaseSync(backupDatabase(s.app.db, path.join(s.dir, "backups")), { readOnly: true });
    try {
      assert.equal(snap.prepare("SELECT COUNT(*) AS n FROM sessions").get().n, 0);
    } finally {
      snap.close();
    }
    assert.equal(sessionCount(s), 1, "the live database keeps its sessions");
  });

  test("a plain copy restored over the database signs every device out", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-hard-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, "horizon.db");
    let s = await startServer({ dbPath });
    const token = await s.signup();
    await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("a", 1)] }, token);
    s.app.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    fs.copyFileSync(dbPath, dbPath + ".copy");
    await s.call("POST", "/api/sync", { cursor: 1, changes: [rec("b", 1)] }, token);
    await s.close();

    fs.copyFileSync(dbPath + ".copy", dbPath);
    for (const ext of ["-wal", "-shm"]) fs.rmSync(dbPath + ext, { force: true });
    s = await startServer({ dbPath });
    try {
      assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 401);
    } finally {
      await s.close();
    }
  });

  test("a restart without a restore keeps sessions, and the history file is replaced whole", async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-hard-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, "horizon.db");
    let s = await startServer({ dbPath });
    const token = await s.signup();
    await s.call("POST", "/api/sync", { cursor: 0, changes: [rec("a", 1), rec("b", 1)] }, token);
    await s.close();
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(`${dbPath}.history`, "utf8"))).sort(), ["epoch", "generation"]);
    assert.deepEqual(fs.readdirSync(dir).filter(n => n.endsWith(".tmp")), [], "no temporary history file is left behind");
    s = await startServer({ dbPath });
    try {
      assert.equal((await s.call("GET", "/api/me", undefined, token)).status, 200);
    } finally {
      await s.close();
    }
  });

  test("the data and backup directories are created owner-only",
    { skip: process.platform === "win32" && "file modes don't apply on Windows" }, async t => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-hard-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const s = await startServer({ dbPath: path.join(root, "data", "horizon.db") });
      t.after(() => s.close());
      const backups = path.join(root, "data", "backups");
      backupDatabase(s.app.db, backups);
      for (const dir of [path.join(root, "data"), backups]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700, dir);
    });
});

describe("snapshot temporary files", () => {
  test("are named with the process id, so two processes backing up at once can't collide", async t => {
    const s = await startServer();
    t.after(() => s.close());
    const statements = [];
    const db = { exec: sql => { statements.push(sql); return s.app.db.exec(sql); } };
    const file = backupDatabase(db, path.join(s.dir, "backups"));
    assert.ok(statements.some(sql => sql.includes(`${path.basename(file)}.${process.pid}.tmp`)), statements.join("\n"));
  });

  test("left over for more than an hour are deleted by the next backup; newer ones are left alone", async t => {
    const s = await startServer();
    t.after(() => s.close());
    const backups = path.join(s.dir, "backups");
    fs.mkdirSync(backups);
    const names = { old: "horizon-20261101-000000-000.db.4242.tmp", oldNoPid: "horizon-20261101-000000-001.db.tmp",
      fresh: "horizon-20261101-000000-002.db.4243.tmp", other: "notes.tmp" };
    for (const name of Object.values(names)) fs.writeFileSync(path.join(backups, name), "partial");
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
    for (const name of [names.old, names.oldNoPid, names.other]) fs.utimesSync(path.join(backups, name), twoHoursAgo, twoHoursAgo);
    backupDatabase(s.app.db, backups);
    const left = fs.readdirSync(backups);
    assert.ok(!left.includes(names.old) && !left.includes(names.oldNoPid), left.join(", "));
    assert.ok(left.includes(names.fresh) && left.includes(names.other), left.join(", "));
  });
});
