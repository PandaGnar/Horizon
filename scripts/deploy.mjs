// Puts the current code live: builds the app and copies it, with the server, into release/. The startup script
// (scripts/windows/horizon.ps1) runs the server from there, so nothing else in this folder is live: tests, builds
// and unfinished work here don't reach your devices until you run `npm run deploy`. The running server is then
// stopped, and the startup script starts the new one a few seconds later. `--no-restart` leaves it running.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const release = path.join(root, "release");
const next = path.join(root, "release.next");
const old = path.join(root, "release.old");

const fail = message => { console.error(message); process.exit(1); };
// Windows can hold a folder briefly (a virus scan, an indexer); a moment later it's free.
function retry(what, fn) {
  for (let n = 0; ; n++) {
    try { return fn(); } catch (e) {
      if (n >= 20 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) fail(`Couldn't ${what}: ${e.message}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
}

retry("clear release.next", () => fs.rmSync(next, { recursive: true, force: true }));
retry("clear release.old", () => fs.rmSync(old, { recursive: true, force: true }));

const vite = path.join(root, "node_modules", "vite", "bin", "vite.js");
if (!fs.existsSync(vite)) fail("Vite isn't installed. Run `npm install` first.");
const build = spawnSync(process.execPath, [vite, "build", "client", "--outDir", path.join(next, "client", "dist"), "--emptyOutDir"],
  { cwd: root, stdio: "inherit" });
if (build.status !== 0) fail("The build failed; nothing was deployed.");

const tests = path.join(root, "server", "test");
fs.cpSync(path.join(root, "server"), path.join(next, "server"),
  { recursive: true, filter: src => src !== tests && !src.startsWith(tests + path.sep) });

// What's live, for when you wonder.
const git = spawnSync("git", ["describe", "--always", "--dirty"], { cwd: root, encoding: "utf8" });
const version = git.status === 0 ? git.stdout.trim() : "unknown";
fs.writeFileSync(path.join(next, "VERSION"), `${version}\n${new Date().toISOString()}\n`);

if (fs.existsSync(release)) retry("move the old release aside", () => fs.renameSync(release, old));
retry("put the new release in place", () => fs.renameSync(next, release));
retry("remove the old release", () => fs.rmSync(old, { recursive: true, force: true }));
console.log(`Deployed ${version} to ${release}`);

if (process.argv.includes("--no-restart")) process.exit(0);

// The running server keeps the old server code until it restarts; stopping it lets the startup script restart it.
const full = path.join(release, "server", "server.mjs").toLowerCase();
const relative = path.join("release", "server", "server.mjs").toLowerCase();
const pids = [];
if (process.platform === "win32") {
  const list = spawnSync("powershell.exe", ["-NoProfile", "-Command",
    "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }"],
  { encoding: "utf8" });
  for (const line of (list.stdout || "").split(/\r?\n/)) {
    const [pid, cmd = ""] = line.split("\t");
    const c = cmd.toLowerCase().replaceAll("/", "\\");
    // horizon.ps1 starts it from the project folder with the relative path; by hand, it may be the full one.
    if (Number(pid) && Number(pid) !== process.pid && (c.includes(full) || c.includes(` ${relative}`))) pids.push(Number(pid));
  }
}
if (!pids.length) {
  console.log("No server is running from release/. Start it with the startup task (see README).");
  process.exit(0);
}
// Not process.kill: on Windows that exits it with code 1, which horizon.ps1 reads as a settings problem and stops.
spawnSync("powershell.exe", ["-NoProfile", "-Command", `Stop-Process -Force -ErrorAction SilentlyContinue -Id ${pids.join(",")}`]);
console.log("Stopped the running server; the startup script starts the new one in about 5 seconds.");
