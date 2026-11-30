// Loaded into every test process (see the "test" script): servers started by tests keep their outside copy of the
// restore history in a temp folder, never in the user's real application-data folder. The first process (the test
// runner) makes one folder for the whole run; the per-file processes inherit it, and the runner removes it on exit.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (!process.env.HISTORY_PATH) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-test-history-"));
  process.env.HISTORY_PATH = dir;
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
}
