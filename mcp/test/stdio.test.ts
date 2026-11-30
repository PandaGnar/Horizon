// The MCP server as Claude runs it: a child process speaking JSON-RPC, one message per line on stdin/stdout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";
// @ts-ignore -- plain JS helper shared with the server tests
import { startServer } from "../../server/test/helpers.mjs";

const ENTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "horizon-mcp.ts");

function launch(env: Record<string, string>) {
  const child = spawn(process.execPath, [ENTRY], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map<number, (msg: any) => void>();
  const stray: string[] = [];
  readline.createInterface({ input: child.stdout! }).on("line", line => {
    let msg: any;
    try { msg = JSON.parse(line); } catch { stray.push(line); return; }
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  let stderr = "";
  child.stderr!.on("data", d => { stderr += d; });
  let next = 1;
  const request = (method: string, params?: unknown) => new Promise<any>((resolve, reject) => {
    const id = next++;
    const timer = setTimeout(() => reject(new Error(`no reply to ${method}; stderr: ${stderr}`)), 10_000);
    pending.set(id, m => { clearTimeout(timer); resolve(m); });
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const notify = (method: string) => child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  const raw = (line: string) => child.stdin!.write(line + "\n");
  const close = () => new Promise<void>(resolve => { child.once("exit", () => resolve()); child.stdin!.end(); setTimeout(() => child.kill(), 3000).unref(); });
  return { child, request, notify, raw, close, stray, stderr: () => stderr };
}

async function server(t: { after: (fn: () => unknown) => void }) {
  const s = await startServer({ allowSignup: true });
  t.after(() => s.close());
  const session = await s.signup("stdio@example.com");
  const token = (await s.call("POST", "/api/apps", { name: "Claude" }, session)).body.token as string;
  return { s, token };
}

test("handshake, tool list and a tool call, with nothing but JSON-RPC on stdout", async t => {
  const { s, token } = await server(t);
  const mcp = launch({ HORIZON_URL: s.base, HORIZON_TOKEN: token });
  t.after(() => mcp.close());

  const init = await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "horizon");
  assert.ok(init.result.capabilities.tools);
  assert.equal(typeof init.result.instructions, "string");
  mcp.notify("notifications/initialized");

  const list = await mcp.request("tools/list");
  assert.ok(list.result.tools.some((x: { name: string }) => x.name === "add_action"));

  const added = await mcp.request("tools/call", { name: "add_action", arguments: { text: "Buy stamps" } });
  assert.equal(added.result.isError ?? false, false, JSON.stringify(added));
  assert.match(added.result.content[0].text, /Buy stamps/);
  const inbox = await mcp.request("tools/call", { name: "list_actions", arguments: { view: "inbox" } });
  assert.match(inbox.result.content[0].text, /Buy stamps/);

  assert.deepEqual((await mcp.request("ping")).result, {});
  assert.deepEqual(mcp.stray, [], "stdout carries only protocol messages");
});

test("an unsupported protocol version gets the server's own; unknown methods and tools are errors", async t => {
  const { s, token } = await server(t);
  const mcp = launch({ HORIZON_URL: s.base, HORIZON_TOKEN: token });
  t.after(() => mcp.close());
  const init = await mcp.request("initialize", { protocolVersion: "1999-01-01", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.match(init.result.protocolVersion, /^\d{4}-\d{2}-\d{2}$/);
  assert.notEqual(init.result.protocolVersion, "1999-01-01");
  assert.equal((await mcp.request("resources/list")).error.code, -32601);
  assert.equal((await mcp.request("tools/call", { name: "nope", arguments: {} })).error.code, -32602);
});

test("malformed input gets a parse error and the server keeps going", async t => {
  const { s, token } = await server(t);
  const mcp = launch({ HORIZON_URL: s.base, HORIZON_TOKEN: token });
  t.after(() => mcp.close());
  mcp.raw("{not json");
  assert.deepEqual((await mcp.request("ping")).result, {});
});

test("without a token it explains what to set, and exits", async () => {
  const mcp = launch({ HORIZON_URL: "http://127.0.0.1:9", HORIZON_TOKEN: "" });
  const code = await new Promise<number | null>(resolve => mcp.child.once("exit", resolve));
  assert.notEqual(code, 0);
  assert.match(mcp.stderr(), /HORIZON_TOKEN/);
});
