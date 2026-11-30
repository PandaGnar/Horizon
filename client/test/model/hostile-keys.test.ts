// Security: record ids that collide with the model's internal container keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import path from "node:path";

const modelUrl = pathToFileURL(path.resolve(import.meta.dirname, "../../src/model.ts")).href;

/** Runs buildModel over `records` in a child process, so a hang or out-of-memory crash can't take the test runner down. */
function buildInChild(records: unknown[]) {
  const code = `import { buildModel } from ${JSON.stringify(modelUrl)};
    const m = buildModel(${JSON.stringify(records)});
    console.log(JSON.stringify({ tasks: m.tasks.size, info: m.info.size }));`;
  return spawnSync(process.execPath, ["--max-old-space-size=256", "--input-type=module", "-e", code], { timeout: 8_000, encoding: "utf8" });
}

const task = (id: string, data: Record<string, unknown> = {}) =>
  ({ id, type: "task", deleted: false, updatedAt: 1, data: { title: id, ...data } });

// SEVERITY: HIGH (persistent denial of service on every device).
// Attack: a task whose id is "inbox" (or "p:<projectId>" inside that project) arrives through Import backup, or
// syncs in from another device or a hostile server (the server accepts any id up to 64 characters). buildModel keys
// containers as "inbox", "p:<id>" or a parent task's id, all in one namespace, so the task becomes its own group:
// the outline walk pushes the inbox frame forever and the tab freezes, then dies out of memory.
// Impact: the app can't render on any signed-in device, and stays broken after reload because the record is in
// IndexedDB and on the server. The user has no in-app way to remove it.
// Intended: container keys can't collide with record ids (e.g. a separate parent-id map, or "t:<id>" keys); the
// model builds normally and the task shows as an ordinary inbox action.
test("a task with id \"inbox\" doesn't hang the outline", () => {
  const r = buildInChild([task("inbox"), task("ordinary")]);
  assert.equal(r.error, undefined, `buildModel hung or crashed: ${r.error?.message ?? ""}`);
  assert.equal(r.status, 0, `buildModel crashed: ${r.stderr.slice(0, 300)}`);
  assert.deepEqual(JSON.parse(r.stdout), { tasks: 2, info: 2 });
});

// SEVERITY: HIGH (same issue as above, through a project's key).
// Attack: a task with id "p:P" inside project P. Impact and intended behaviour as above.
test("a task with id \"p:<projectId>\" in that project doesn't hang the outline", () => {
  const r = buildInChild([
    { id: "P", type: "project", deleted: false, updatedAt: 1, data: { name: "Kitchen" } },
    task("p:P", { projectId: "P" }),
  ]);
  assert.equal(r.error, undefined, `buildModel hung or crashed: ${r.error?.message ?? ""}`);
  assert.equal(r.status, 0, `buildModel crashed: ${r.stderr.slice(0, 300)}`);
  assert.deepEqual(JSON.parse(r.stdout), { tasks: 1, info: 1 });
});
