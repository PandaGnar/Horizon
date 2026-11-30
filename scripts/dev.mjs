// Runs the sync server (with --watch) and the Vite dev server together, from the project root wherever it's launched.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
// This machine's settings (PUBLIC_HOSTS, say), for both processes; the environment wins over the file.
const localEnv = path.join(root, ".env.local");
if (fs.existsSync(localEnv)) process.loadEnvFile(localEnv);
// PORT belongs to Vite here (tools that launch dev servers often set it); the API always listens where Vite proxies.
const apiEnv = { ...process.env, PORT: process.env.API_PORT || "4320" };
const procs = [
  spawn(process.execPath, ["--watch", "server/server.mjs"], { stdio: "inherit", env: apiEnv, cwd: root }),
  spawn(process.execPath, ["node_modules/vite/bin/vite.js", "client"], { stdio: "inherit", cwd: root, env: process.env }),
];
const stop = () => { procs.forEach(p => p.kill()); process.exit(); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
procs.forEach(p => p.on("exit", code => { if (code) stop(); }));
