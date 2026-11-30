// A minimal MCP server over stdio: JSON-RPC 2.0, one message per line. Just what a tools-only server needs:
// initialize, ping, tools/list and tools/call. stdout carries protocol messages only; logs go to stderr.
import readline from "node:readline";

export interface Tools {
  list(): unknown[];
  has(name: string): boolean;
  call(name: string, args: Record<string, unknown>): Promise<unknown>;
}

/** Newest first. A client asking for one of these gets it; any other gets the newest. */
const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

type Message = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
const error = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

export function serveStdio(opts: { name: string; version: string; instructions: string; tools: Tools }) {
  const write = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + "\n");

  async function handle(msg: Message): Promise<unknown | undefined> {
    if (typeof msg !== "object" || msg === null || typeof msg.method !== "string") {
      return "id" in (msg ?? {}) ? error((msg as Message).id, -32600, "Invalid request") : undefined;
    }
    const isRequest = msg.id !== undefined && msg.id !== null;
    if (!isRequest) return undefined; // notifications: initialized, cancelled, ...
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
    const params = msg.params ?? {};
    switch (msg.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        return ok({
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: opts.name, version: opts.version },
          instructions: opts.instructions,
        });
      }
      case "ping": return ok({});
      case "tools/list": return ok({ tools: opts.tools.list() });
      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        if (!opts.tools.has(name)) return error(msg.id, -32602, `Unknown tool: ${name || "(none)"}`);
        const args = params.arguments;
        if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
          return error(msg.id, -32602, "arguments must be an object");
        }
        return ok(await opts.tools.call(name, (args ?? {}) as Record<string, unknown>));
      }
      default: return error(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  }

  readline.createInterface({ input: process.stdin }).on("line", async line => {
    if (!line.trim()) return;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { write(error(null, -32700, "Parse error")); return; }
    try {
      if (Array.isArray(parsed)) {
        const replies = (await Promise.all(parsed.map(m => handle(m as Message)))).filter(r => r !== undefined);
        if (replies.length) write(replies);
      } else {
        const reply = await handle(parsed as Message);
        if (reply !== undefined) write(reply);
      }
    } catch (e) {
      const id = (parsed as Message)?.id;
      console.error(e);
      if (id !== undefined) write(error(id, -32603, e instanceof Error ? e.message : String(e)));
    }
  });
}
