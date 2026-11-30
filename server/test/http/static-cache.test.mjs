import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer } from "../helpers.mjs";

// Intended: only files under <staticDir>/assets/ (hashed build output) are cached as immutable; index.html
// must stay "no-cache" so a new build reaches users. Was: the check was `file.includes("/assets/")` on the
// absolute path, so if the install lived anywhere under a directory named "assets" (e.g. /srv/assets/horizon),
// index.html was served with a one-year immutable cache and browsers never picked up new releases.
test("index.html is not cached as immutable when the install path contains an 'assets' directory", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "horizon-static-"));
  const dist = path.join(root, "assets", "horizon", "client", "dist");
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>Horizon</title>");
  const s = await startServer({ staticDir: dist });
  try {
    const r = await fetch(s.base + "/");
    await r.text();
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-cache");
  } finally {
    await s.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
