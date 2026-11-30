import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";

const appUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "app.mjs")).href;

/** Runs createApp in its own process, as server.mjs does: no unhandledRejection handler, default Node behaviour. */
async function spawnServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hz-sec-"));
  const script = `
    import { createApp } from ${JSON.stringify(appUrl)};
    const app = createApp({ dbPath: ${JSON.stringify(path.join(dir, "h.db"))} });
    app.server.listen(0, "127.0.0.1", () => console.log("PORT " + app.server.address().port));`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(async () => {
    // On Windows the database stays locked until the process has actually exited.
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once("exit", resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const port = await new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", d => {
      out += d;
      const m = /PORT (\d+)/.exec(out);
      if (m) resolve(Number(m[1]));
    });
    child.on("exit", code => reject(new Error(`server exited early (${code})`)));
  });
  return { child, port };
}

// Host is an IP literal: since decision A the server answers only to loopback names, IP literals and PUBLIC_HOSTS.
function rawRequest(port, requestLine) {
  return new Promise(resolve => {
    const c = net.connect(port, "127.0.0.1", () => c.write(`${requestLine}\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`));
    let data = "";
    c.on("data", d => { data += d; });
    c.on("error", () => {});
    c.on("close", () => resolve(data));
    setTimeout(() => { c.destroy(); resolve(data); }, 2000);
  });
}

// Severity: HIGH (unauthenticated, single-packet denial of service).
// Attack: anyone who can reach the port sends `GET // HTTP/1.1` (or `//a:b/`). The request handler calls
// `new URL(req.url, "http://localhost")` outside its try block. "//" parses as a scheme-relative URL with an empty
// host, so it throws. The async handler's rejection goes unhandled, and Node exits the process on unhandled rejections.
// Impact: the whole sync server dies (exit code 1) and stays down until someone restarts it, so every device stops
// syncing. It needs no account, token or body, and it works through any proxy that forwards the raw request target.
// Intended: an unparseable request target gets a 400 and the server keeps serving.
for (const target of ["//", "//a:b/"]) {
  test(`a request for "${target}" is answered with an error instead of killing the server`, async t => {
    const { child, port } = await spawnServer(t);
    const reply = await rawRequest(port, `GET ${target} HTTP/1.1`);
    assert.match(reply, /^HTTP\/1\.1 4\d\d /, `expected a 4xx reply, got ${JSON.stringify(reply.slice(0, 40))}`);
    // A later request is answered, so the process survived the first one (rather than waiting a fixed time for it to die).
    const health = await rawRequest(port, "GET /api/health HTTP/1.1").catch(e => String(e));
    assert.match(health, /^HTTP\/1\.1 200 /);
    assert.equal(child.exitCode, null, "the server process exited");
  });
}
