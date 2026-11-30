import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { parseDateWord } from "../../src/dates.ts";
import { Store, memoryPersistence } from "../../src/store.ts";
import { buildModel } from "../../src/model.ts";
import { addProject, addTag } from "../../src/ops.ts";
import { parseEntry } from "../../src/entry.ts";

const TODAY = "2026-11-02"; // a Monday

describe("date words", () => {
  const cases: [string, string | null][] = [
    ["today", "2026-11-02"], ["tod", "2026-11-02"], ["tom", "2026-11-03"], ["tomorrow", "2026-11-03"],
    // A weekday means the next one on or after today, so "mon" on a Monday is today, not next week.
    ["mon", "2026-11-02"], ["fri", "2026-11-06"], ["friday", "2026-11-06"], ["sun", "2026-11-08"],
    ["3d", "2026-11-05"], ["+2w", "2026-11-16"], ["1m", "2026-12-02"],
    // A month/day that's today is today; one that has passed this year is next year.
    ["11/13", "2026-11-13"], ["11/2", "2026-11-02"], ["11/1", "2027-11-01"], ["1/5", "2027-01-05"],
    ["nov13", "2026-11-13"], ["2026-12-24", "2026-12-24"],
    ["fr", null], ["soon", null], ["13/40", null], ["13/1", null], ["11/0", null], ["0/5", null],
  ];
  for (const [word, expected] of cases) {
    test(`"${word}" → ${expected}`, () => assert.equal(parseDateWord(word, TODAY), expected));
  }
});

describe("quick entry", () => {
  const store = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
  const kitchen = addProject(store, buildModel(store.records.values()), { name: "Kitchen renovation" });
  const phone = addTag(store, buildModel(store.records.values()), "phone");
  const model = buildModel(store.records.values());

  test("pulls tags, dates, flag and project out of the title", () => {
    const e = parseEntry("Call Dana about the quote @phone @errands !fri ^wed * #kitchen", model, TODAY);
    assert.deepEqual(e, {
      title: "Call Dana about the quote",
      tagIds: [phone], newTags: ["errands"],
      due: "2026-11-06", defer: "2026-11-04", flagged: true, projectId: kitchen, repeat: null,
    });
  });

  test("tokens that don't parse stay in the title", () => {
    const e = parseEntry("Email re: !important #nosuchproject", model, TODAY);
    assert.equal(e.title, "Email re: !important #nosuchproject");
    assert.equal(e.due, null);
    assert.equal(e.projectId, null);
  });

  test("an entry made only of tokens has an empty title", () => {
    assert.equal(parseEntry("@phone !tom", model, TODAY).title, "");
  });

  test("#name ignores spaces in project names", () => {
    assert.equal(parseEntry("x #kitchenreno", model, TODAY).projectId, kitchen);
    assert.equal(parseEntry("x #KitchenRen", model, TODAY).projectId, kitchen);
  });

  test("#name prefers an active project over an earlier inactive one with the same prefix, but finds inactive ones too", () => {
    const s = new Store({ token: "", persistence: memoryPersistence(), autoSync: false });
    const old = addProject(s, buildModel(s.records.values()), { name: "Kitchen 2019", status: "dropped" });
    const held = addProject(s, buildModel(s.records.values()), { name: "Garden", status: "onhold" });
    const current = addProject(s, buildModel(s.records.values()), { name: "Kitchen now" });
    const m = buildModel(s.records.values());
    assert.deepEqual(m.projectOrder.map(p => p.id), [old, held, current]);
    assert.equal(parseEntry("x #kit", m, TODAY).projectId, current);
    assert.equal(parseEntry("x #kitchen2019", m, TODAY).projectId, old);
    assert.equal(parseEntry("x #gar", m, TODAY).projectId, held);
  });

  test("@tag matches an existing tag in any case, and a repeated new tag is created once", () => {
    const e = parseEntry("x @PHONE @new @new @Phone", model, TODAY);
    assert.deepEqual([e.tagIds, e.newTags, e.title], [[phone], ["new"], "x"]);
  });
});
