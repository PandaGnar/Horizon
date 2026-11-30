// Stands in for the `claude` CLI in tests. Its first argument is a file it appends each call's arguments to (as a
// JSON line); the rest are what Horizon passed. It prints what the real CLI printed when this was tried for real.
import fs from "node:fs";
const [log, ...args] = process.argv.slice(2);
fs.appendFileSync(log, JSON.stringify(args) + "\n");
if (args[0] === "logs") {
  if (args[1] === "nolink01") process.stdout.write("· Bootstrapping…\n");
  else process.stdout.write(`\x1b[K❯ hello\n  /remote-control is active · Continue here, on your phone, or at https://claude.ai/code/session_01Fake${args[1]}\n`);
} else {
  const prompt = args.at(-1);
  if (prompt.includes("UNTRUSTED")) {
    process.stdout.write("Workspace not trusted. Run `claude` in C:\somewhere once and accept the trust prompt, then retry.\n");
    process.exit(1);
  }
  const id = prompt.includes("NOLINK") ? "nolink01" : "abc12345";
  process.stdout.write(`Starting background service…\nbackgrounded · ${id}\n  claude agents             list sessions\n`);
}
