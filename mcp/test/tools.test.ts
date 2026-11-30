// The MCP tools against a real sync server, with the app on a "phone" as a second device to check what they write.
import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore -- plain JS helper shared with the server tests
import { startServer } from "../../server/test/helpers.mjs";
import { Store, memoryPersistence } from "../../client/src/store.ts";
import { buildModel } from "../../client/src/model.ts";
import { addProject, addTask } from "../../client/src/ops.ts";
import type { TaskData } from "../../client/src/types.ts";
import { horizonTools } from "../tools.ts";

async function setup(t: { after: (fn: () => unknown) => void }) {
  const s = await startServer({ allowSignup: true });
  t.after(() => s.close());
  const session = await s.signup(`mcp-${Math.random().toString(36).slice(2)}@example.com`);
  const app = (await s.call("POST", "/api/apps", { name: "Claude" }, session)).body.token as string;
  const phone = new Store({ token: session, baseUrl: s.base, persistence: memoryPersistence(), autoSync: false });
  const tools = horizonTools({ token: app, baseUrl: s.base });
  t.after(() => tools.close());
  const pm = () => buildModel(phone.records.values());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await tools.call(name, args);
    return { text: r.content.map(c => c.text).join("\n"), isError: !!r.isError };
  };
  return { s, session, phone, pm, call, tools };
}
const ref = (id: string) => id.slice(0, 8);

test("lists the tools with schemas and read-only hints", async t => {
  const { tools } = await setup(t);
  const names = tools.list().map(x => x.name);
  for (const n of ["list_actions", "search_actions", "get_action", "add_action", "update_action", "complete_action",
    "reopen_action", "skip_repeat", "delete_action", "list_projects", "add_project", "update_project", "mark_reviewed", "list_tags"]) {
    assert.ok(names.includes(n), n);
  }
  for (const x of tools.list()) {
    assert.equal(x.inputSchema.type, "object", x.name);
    assert.equal(typeof x.description, "string");
  }
  assert.equal(tools.list().find(x => x.name === "list_actions")!.annotations?.readOnlyHint, true);
  assert.equal(tools.list().find(x => x.name === "delete_action")!.annotations?.destructiveHint, true);
});

test("adds an action with quick-entry syntax; it reaches other devices", async t => {
  const { phone, pm, call } = await setup(t);
  await phone.sync();
  addProject(phone, pm(), { name: "Kitchen renovation" });
  await phone.sync();

  const r = await call("add_action", { text: "Call Dana about the quote @phone !2026-12-04 * #kitchen ~weekly", note: "Ask about oak" });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /Call Dana about the quote/);
  assert.match(r.text, /Kitchen renovation/);

  await phone.sync();
  const t1 = [...pm().tasks.values()].find(x => x.data.title === "Call Dana about the quote")!;
  assert.equal(t1.data.due, "2026-12-04");
  assert.equal(t1.data.flagged, true);
  assert.equal(t1.data.note, "Ask about oak");
  assert.equal(t1.data.repeat?.unit, "week");
  assert.equal(pm().projects.get(t1.data.projectId!)!.data.name, "Kitchen renovation");
  assert.deepEqual(t1.data.tagIds.map(id => pm().tags.get(id)!.data.name), ["phone"]);
});

test("lists the inbox and a project as an outline, with short refs", async t => {
  const { phone, pm, call } = await setup(t);
  await phone.sync();
  const p = addProject(phone, pm(), { name: "Trip" });
  const book = addTask(phone, pm(), { title: "Book flights", projectId: p });
  addTask(phone, pm(), { title: "Window seat", parentId: book });
  addTask(phone, pm(), { title: "Buy milk" });
  await phone.sync();

  const inbox = await call("list_actions", { view: "inbox" });
  assert.match(inbox.text, /Buy milk/);
  assert.doesNotMatch(inbox.text, /Book flights/);
  const trip = await call("list_actions", { view: "project", project: "trip" });
  assert.match(trip.text, new RegExp(`\\[${ref(book)}\\] Book flights`));
  assert.match(trip.text, /\n\s+- \[\w+\] Window seat/, "nested actions are indented under their group");
});

test("completes an action, and reopens it", async t => {
  const { phone, pm, call } = await setup(t);
  await phone.sync();
  const id = addTask(phone, pm(), { title: "File taxes" });
  await phone.sync();
  assert.equal((await call("complete_action", { id: ref(id) })).isError, false);
  await phone.sync();
  assert.ok(pm().info.get(id)!.done);
  assert.equal((await call("reopen_action", { id: ref(id) })).isError, false);
  await phone.sync();
  assert.equal(pm().info.get(id)!.done, false);
});

test("completing a repeating action moves it on and says when it's next", async t => {
  const { phone, pm, call } = await setup(t);
  await phone.sync();
  const r = await call("add_action", { text: "Water plants ~+3d" });
  const id = /\[(\w+)\]/.exec(r.text)![1];
  const done = await call("complete_action", { id });
  assert.match(done.text, /Next: /);
  await phone.sync();
  const t1 = [...pm().tasks.values()].find(x => x.data.title === "Water plants")!;
  assert.equal(t1.data.completedAt, null);
  assert.ok(t1.data.defer, "deferred until it comes back");
  assert.equal(t1.data.repeat!.log.at(-1)!.kind, "done");
});

test("updates fields, tags, dates in words, project and repeat", async t => {
  const { phone, pm, call } = await setup(t);
  await phone.sync();
  const p = addProject(phone, pm(), { name: "Garden" });
  const id = addTask(phone, pm(), { title: "Mow" });
  await phone.sync();
  const r = await call("update_action", {
    id: ref(id), title: "Mow the lawn", note: "Front and back", due: "2026-12-05", defer: null, flagged: true,
    add_tags: ["weekend"], project: "Garden", repeat: "~2w",
  });
  assert.equal(r.isError, false, r.text);
  await phone.sync();
  const d = pm().tasks.get(id)!.data;
  assert.equal(d.title, "Mow the lawn");
  assert.equal(d.note, "Front and back");
  assert.equal(d.due, "2026-12-05");
  assert.equal(d.flagged, true);
  assert.equal(d.projectId, p);
  assert.equal(d.repeat!.every, 2);
  assert.equal(d.repeat!.anchor, "2026-12-05");
  assert.deepEqual(d.tagIds.map(x => pm().tags.get(x)!.data.name), ["weekend"]);

  await call("update_action", { id: ref(id), remove_tags: ["weekend"], due: null, repeat: "none", project: "inbox" });
  await phone.sync();
  const e = pm().tasks.get(id)!.data;
  assert.deepEqual([e.tagIds, e.due, e.repeat, e.projectId], [[], null, null, null]);
});

test("bad input is an error the model can read, and nothing is written", async t => {
  const { phone, pm, call } = await setup(t);
  await phone.sync();
  const id = addTask(phone, pm(), { title: "Something" });
  await phone.sync();
  const before = phone.records.get(id)!.updatedAt;
  for (const [name, args, pattern] of [
    ["update_action", { id: ref(id), due: "someday soon" }, /date/i],
    ["update_action", { id: "zzzzzzzz" }, /no action/i],
    ["complete_action", {}, /id/i],
    ["add_action", { text: "   " }, /title|text/i],
    ["list_actions", { view: "project", project: "Nope" }, /no project/i],
    ["update_action", { id: ref(id), repeat: "~often" }, /repeat/i],
  ] as const) {
    const r = await call(name, args as Record<string, unknown>);
    assert.equal(r.isError, true, `${name} ${JSON.stringify(args)}: ${r.text}`);
    assert.match(r.text, pattern);
  }
  await phone.sync();
  assert.equal(phone.records.get(id)!.updatedAt, before);
});

test("search finds actions by title and note, done ones marked", async t => {
  const { phone, pm, call } = await setup(t);
  await phone.sync();
  addTask(phone, pm(), { title: "Renew passport", note: "Photos at the pharmacy" });
  addTask(phone, pm(), { title: "Old passport photo", completedAt: "2026-11-01T10:00:00Z" });
  addTask(phone, pm(), { title: "Unrelated" });
  await phone.sync();
  const r = await call("search_actions", { query: "passport" });
  assert.match(r.text, /Renew passport/);
  assert.match(r.text, /Old passport photo.*done/);
  assert.doesNotMatch(r.text, /Unrelated/);
  assert.match((await call("search_actions", { query: "pharmacy" })).text, /Renew passport/);
});

test("projects: list, add, update status, mark reviewed", async t => {
  const { phone, pm, call } = await setup(t);
  const added = await call("add_project", { name: "Learn Spanish", kind: "sequential", note: "B1 by June" });
  assert.equal(added.isError, false, added.text);
  assert.match((await call("list_projects")).text, /Learn Spanish.*sequential/i);
  await call("update_project", { id: "learn spanish", status: "onhold" });
  await call("mark_reviewed", { project: "Learn Spanish" });
  await phone.sync();
  const p = [...pm().projects.values()].find(x => x.data.name === "Learn Spanish")!;
  assert.equal(p.data.status, "onhold");
  assert.equal(p.data.kind, "sequential");
  assert.equal(p.data.note, "B1 by June");
});

test("delete removes the action and what's inside it", async t => {
  const { phone, pm, call } = await setup(t);
  await phone.sync();
  const g = addTask(phone, pm(), { title: "Group" });
  addTask(phone, pm(), { title: "Inside", parentId: g });
  await phone.sync();
  const r = await call("delete_action", { id: ref(g) });
  assert.match(r.text, /1 inside it/);
  await phone.sync();
  assert.equal(pm().tasks.size, 0);
});

test("a revoked token is an error that says how to reconnect", async t => {
  const { s, session, call } = await setup(t);
  assert.equal((await call("list_actions", { view: "inbox" })).isError, false);
  const [app] = (await s.call("GET", "/api/apps", undefined, session)).body.apps;
  await s.call("POST", "/api/apps/revoke", { id: app.id }, session);
  const r = await call("list_actions", { view: "inbox" });
  assert.equal(r.isError, true);
  assert.match(r.text, /Connected apps/);
});

test("goals: add with a why, nest one level, link a project, and see where each stands", async t => {
  const { phone, pm, call } = await setup(t);
  const top = await call("add_goal", { name: "Get healthier", why: "Energy for the kids" });
  assert.equal(top.isError, false, top.text);
  const sub = await call("add_goal", { name: "Run a half marathon", parent: "Get healthier" });
  assert.equal(sub.isError, false, sub.text);
  assert.equal((await call("add_goal", { name: "Too deep", parent: "Run a half" })).isError, true, "only two levels");

  await call("add_project", { name: "Training plan" });
  const linked = await call("set_project_goal", { project: "Training plan", goal: "Run a half marathon" });
  assert.equal(linked.isError, false, linked.text);
  await call("add_action", { text: "Run 5k #training" });

  const list = await call("list_goals");
  assert.match(list.text, /Get healthier.*moving/i);
  assert.match(list.text, /\n\s+- \[\w+\] Run a half marathon/, "sub-goals indented under their goal");
  assert.match(list.text, /No goal/);
  const one = await call("get_goal", { id: "run a half" });
  assert.match(one.text, /Training plan/);
  assert.match(one.text, /Next: Run 5k/);
  assert.match((await call("get_goal", { id: "get healthier" })).text, /Why: Energy for the kids/);

  await phone.sync();
  const plan = [...pm().projects.values()].find(p => p.data.name === "Training plan")!;
  assert.equal(pm().goals.get(plan.data.goalId!)!.data.name, "Run a half marathon");

  await call("set_project_goal", { project: "Training plan", goal: null });
  await phone.sync();
  assert.equal(pm().projects.get(plan.id)!.data.goalId, null);
});

test("goals: rename, edit the why, change status, move, reorder, mark reviewed, delete; projects show their goal", async t => {
  const { phone, pm, call } = await setup(t);
  for (const name of ["Health", "Career", "Learn Spanish"]) await call("add_goal", { name });
  await call("add_project", { name: "Duolingo" });
  await call("set_project_goal", { project: "Duolingo", goal: "Learn Spanish" });
  assert.match((await call("list_projects")).text, /Duolingo.*goal Learn Spanish/);

  const upd = await call("update_goal", { id: "Learn Spanish", name: "Speak Spanish", why: "Talk to my in-laws", parent: "Career" });
  assert.equal(upd.isError, false, upd.text);
  assert.equal((await call("update_goal", { id: "Speak Spanish", parent: null, before: "Health" })).isError, false);
  assert.equal((await call("update_goal", { id: "Career", status: "achieved" })).isError, false);
  assert.equal((await call("update_goal", { id: "Career", status: "won" })).isError, true);
  assert.equal((await call("update_goal", { id: "Health", parent: "Speak Spanish", before: "nope" })).isError, true, "nothing written on a bad argument");
  assert.equal((await call("mark_goal_reviewed", { goal: "Health" })).isError, false);

  await phone.sync();
  const m = pm();
  const byName = (n: string) => [...m.goals.values()].find(g => g.data.name === n)!;
  assert.equal(byName("Speak Spanish").data.why, "Talk to my in-laws");
  assert.equal(byName("Speak Spanish").data.parentId, null);
  assert.deepEqual(m.goalOrder.map(id => m.goals.get(id)!.data.name), ["Speak Spanish", "Health", "Career"]);
  assert.equal(byName("Career").data.status, "achieved");
  assert.equal(byName("Health").data.parentId, null);

  const del = await call("delete_goal", { id: "Speak Spanish" });
  assert.match(del.text, /Duolingo/);
  await phone.sync();
  assert.equal([...pm().goals.values()].some(g => g.data.name === "Speak Spanish"), false);
  assert.equal([...pm().projects.values()].find(p => p.data.name === "Duolingo")!.data.goalId, null);
});
