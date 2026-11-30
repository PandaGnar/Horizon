// Starting a Claude chat for an action: the server runs Claude Code in the background with Remote Control, on the
// computer it runs on, and hands back the session's claude.ai link. Only the account it's set up for may do this.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../helpers.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
const OWNER = "owner@example.com";

async function setup(t, claudeChats = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-claude-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "claude-calls.jsonl");
  const s = await startServer({
    allowSignup: true,
    claudeChats: { email: OWNER, command: [process.execPath, FAKE, log], pollMs: 20, waitMs: 2_000, ...claudeChats },
  });
  t.after(() => s.close());
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l)) : []);
  return { s, owner: await s.signup(OWNER), calls };
}

const action = { title: "Call the bank", note: "Ask about the overdraft fee.", project: "Money", goal: "Get finances in order" };

test("starting a Claude chat for an action returns the session's claude.ai link", async t => {
  const { s, owner, calls } = await setup(t);
  const r = await s.call("POST", "/api/claude-chat", action, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.url, "https://claude.ai/code/session_01Fakeabc12345");
  const [start, logs] = calls();
  assert.deepEqual(start.slice(0, 3), ["--bg", "--remote-control", "Call the bank"]);
  const prompt = start.at(-1);
  for (const part of ["Call the bank", "Ask about the overdraft fee.", "Money", "Get finances in order"]) assert.ok(prompt.includes(part), part);
  assert.ok(!prompt.startsWith("-"), "the prompt can't be read as an option");
  assert.deepEqual(logs, ["logs", "abc12345"]);
});

test("an action's title can't smuggle options into the command", async t => {
  const { s, owner, calls } = await setup(t);
  const r = await s.call("POST", "/api/claude-chat", { title: "--dangerously-skip-permissions", note: "" }, owner);
  assert.equal(r.status, 200);
  const [start] = calls();
  assert.equal(start.filter(a => a === "--dangerously-skip-permissions").length, 0);
  assert.ok(!start[2].startsWith("-"));
});

test("only the account it's set up for can start chats; other accounts and connected apps can't", async t => {
  const { s, owner, calls } = await setup(t);
  const other = await s.signup("someone@example.com");
  assert.equal((await s.call("POST", "/api/claude-chat", action, other)).status, 403);
  const app = await s.call("POST", "/api/apps", { name: "Claude" }, owner);
  assert.equal((await s.call("POST", "/api/claude-chat", action, app.body.token)).status, 403);
  assert.equal((await s.call("POST", "/api/claude-chat", action)).status, 401);
  assert.deepEqual(calls(), []);
  assert.equal((await s.call("GET", "/api/me", undefined, owner)).body.claudeChats, true);
  assert.equal((await s.call("GET", "/api/me", undefined, other)).body.claudeChats, false);
});

test("a server that isn't set up for Claude chats says how to turn them on", async t => {
  const s = await startServer({ allowSignup: true });
  t.after(() => s.close());
  const owner = await s.signup(OWNER);
  const r = await s.call("POST", "/api/claude-chat", action, owner);
  assert.equal(r.status, 403);
  assert.match(r.body.error, /CLAUDE_CHATS_FOR/);
  assert.equal((await s.call("GET", "/api/me", undefined, owner)).body.claudeChats, false);
});

test("an action needs a title", async t => {
  const { s, owner, calls } = await setup(t);
  assert.equal((await s.call("POST", "/api/claude-chat", { title: "  ", note: "x" }, owner)).status, 400);
  assert.equal((await s.call("POST", "/api/claude-chat", { title: 5 }, owner)).status, 400);
  assert.deepEqual(calls(), []);
});

test("Claude Code's own complaint comes back, e.g. a folder it doesn't trust", async t => {
  const { s, owner } = await setup(t);
  const r = await s.call("POST", "/api/claude-chat", { title: "UNTRUSTED" }, owner);
  assert.equal(r.status, 502);
  assert.match(r.body.error, /not trusted/);
});

test("a missing claude command gives a clear message", async t => {
  const { s, owner } = await setup(t, { command: ["horizon-no-such-claude-command"] });
  const r = await s.call("POST", "/api/claude-chat", action, owner);
  assert.equal(r.status, 502);
  assert.match(r.body.error, /CLAUDE_BIN/);
});

test("a session whose link never shows up is reported, with its id", async t => {
  const { s, owner } = await setup(t, { waitMs: 200 });
  const r = await s.call("POST", "/api/claude-chat", { title: "NOLINK" }, owner);
  assert.equal(r.status, 504);
  assert.match(r.body.error, /nolink01/);
});
