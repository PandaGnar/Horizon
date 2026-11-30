import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";
import { createApp } from "../app.mjs";

// The copy of each database's history kept outside its folder (createApp's `historyDir`). Shared, and kept between
// servers, so a test that stops a server, restores its database and starts another sees what the first one left.
// setup-env.mjs makes one per test run; without it (a file run on its own), this process makes and removes its own.
if (!process.env.HISTORY_PATH) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-test-history-"));
  process.env.HISTORY_PATH = dir;
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}
// Server processes that tests spawn inherit HISTORY_PATH too, so they stay out of app data.
const HISTORY_DIR = process.env.HISTORY_PATH;

// Servers not yet closed. A test that fails between starting a server and closing it (e.g. mid-restore) would
// otherwise leave it listening and keep the file's process alive; this closes them once the file's tests are done.
const open = new Set();
// (A test may have closed its database itself; that is not this hook's failure to report.)
after(() => Promise.all([...open].map(s => s.close().catch(() => {}))));

/** Starts a server on a random port with a throwaway database (or `opts.dbPath`, which is left in place). */
export async function startServer(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-test-"));
  const dbPath = opts.dbPath ?? path.join(dir, "horizon.db");
  const app = createApp({ historyDir: HISTORY_DIR, ...opts, dbPath });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  async function call(method, pathname, body, token) {
    const res = await fetch(base + pathname, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  async function signup(email = "a@example.com", password = "correct horse") {
    const r = await call("POST", "/api/signup", { email, password });
    if (r.status !== 201) throw new Error(`signup failed: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.token;
  }

  async function login(email = "a@example.com", password = "correct horse") {
    const r = await call("POST", "/api/login", { email, password });
    if (r.status !== 200) throw new Error(`login failed: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.token;
  }

  // Safe to call twice (a test's own close and its t.after). Drops open connections first, so a request a failed
  // test left half-sent can't keep the server, and the test run, alive.
  let closing;
  function close() {
    closing ??= (async () => {
      open.delete(handle);
      app.server.closeAllConnections();
      await new Promise(resolve => app.server.close(resolve));
      app.close();
      fs.rmSync(dir, { recursive: true, force: true });
    })();
    return closing;
  }

  const handle = { app, base, dir, dbPath, call, signup, login, close };
  open.add(handle);
  return handle;
}

export const rec = (id, updatedAt, data = { title: id }, extra = {}) =>
  ({ id, type: "task", data, deleted: false, updatedAt, ...extra });
