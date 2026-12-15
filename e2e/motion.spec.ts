import { test, expect, type Page } from "@playwright/test";
import { WEDNESDAY, addAction, nav, newProject, signUp } from "./helpers.ts";

test.beforeEach(async ({ page }) => { await page.clock.setFixedTime(WEDNESDAY); });

/** Records each view transition: which parts were named, and which pseudo-elements animated. */
async function watchTransitions(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __vt: { parts: string; anims: string[] }[] };
    w.__vt = [];
    const doc = document as Document & { startViewTransition: (cb: () => void) => { ready: Promise<void> } };
    const orig = doc.startViewTransition.bind(document);
    doc.startViewTransition = cb => {
      const parts = document.documentElement.dataset.vt ?? "";
      const t = orig(cb);
      t.ready.then(() => w.__vt.push({
        parts,
        anims: document.getAnimations().map(a => (a.effect as KeyframeEffect | null)?.pseudoElement ?? "").filter(Boolean).sort(),
      }), () => w.__vt.push({ parts, anims: ["skipped"] }));
      return t;
    };
  });
}
const transitions = (page: Page) => page.evaluate(() => (window as unknown as { __vt: unknown[] }).__vt);

test("changing screens crossfades the content and slides the details panel; selecting slides it in without blocking clicks", async ({ page }) => {
  await signUp(page);
  await newProject(page, "Kitchen");
  await addAction(page, "Fix the tap");
  await addAction(page, "Paint the wall");
  await watchTransitions(page);

  // A new screen: the content crossfades, and the details panel (the project's, then help) slides.
  await nav(page, /^Inbox/).click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await expect.poll(() => transitions(page)).toEqual([{ parts: "main insp", anims: expect.arrayContaining(["::view-transition-new(main)", "::view-transition-old(main)", "::view-transition-new(insp)", "::view-transition-old(insp)"]) }]);
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.vt ?? null)).toBeNull();

  // Clicking an action slides only the details panel to it.
  await nav(page, /^Kitchen/).click();
  await expect(page.getByRole("main").getByLabel("Project name")).toHaveValue("Kitchen");
  await page.evaluate(() => {
    const w = window as unknown as { __vt: unknown[]; __slides: number };
    w.__vt = [];
    w.__slides = 0;
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, ...args: Parameters<typeof animate>) {
      if (this.closest(".insp")) w.__slides++;
      return animate.apply(this, args);
    };
  });
  await page.getByRole("row", { name: /Fix the tap/ }).click();
  await expect(page.getByRole("complementary", { name: "Details" }).getByRole("textbox").first()).toHaveValue("Fix the tap");
  // The new content slides in by itself; no view transition, which would swallow the rest of a double-click.
  expect(await transitions(page)).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { __slides: number }).__slides)).toBeGreaterThan(0);

  // A double-click edits straight away, transition or not.
  await page.getByRole("row", { name: /Paint the wall/ }).dblclick();
  await expect(page.locator("input.edit")).toBeFocused();
  await page.keyboard.press("Escape");

  // Arrow keys move the selection straight away.
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("complementary", { name: "Details" }).getByRole("textbox").first()).toHaveValue("Paint the wall");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  await expect(page.getByRole("complementary", { name: "Details" }).getByRole("textbox").first()).toHaveValue("Fix the tap");
  expect(await transitions(page)).toEqual([]);
});

test("a screen change still happens when the browser can't run the transition", async ({ page }) => {
  await signUp(page);
  await page.keyboard.press("6");
  await expect(page.getByRole("heading", { name: "Goals" })).toBeVisible();
  // A transition whose picture is never taken, like a window that isn't drawing.
  await page.evaluate(() => {
    (document as unknown as { startViewTransition: unknown }).startViewTransition = () =>
      ({ finished: new Promise(() => {}), ready: new Promise(() => {}), skipTransition() {} });
  });
  await nav(page, /^Inbox/).click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
});

test("checking an action off pops its circle; the add bar eases its focus ring in and out", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Water the plants");
  await page.evaluate(() => {
    const w = window as unknown as { __pops: string[] };
    w.__pops = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, frames: Keyframe[] | PropertyIndexedKeyframes | null, opts?: number | KeyframeAnimationOptions) {
      if (this.classList.contains("check")) w.__pops.push(typeof opts === "object" && opts.pseudoElement ? opts.pseudoElement : "circle");
      return animate.call(this, frames, opts);
    };
  });
  await page.getByRole("checkbox", { name: "Complete Water the plants" }).click();
  await expect(page.getByRole("checkbox", { name: "Complete Water the plants" })).toHaveAttribute("aria-checked", "true");
  expect(await page.evaluate(() => (window as unknown as { __pops: string[] }).__pops)).toEqual(["circle", "::after"]);
  // Unchecking doesn't pop.
  await page.getByRole("checkbox", { name: "Complete Water the plants" }).click();
  await expect(page.getByRole("checkbox", { name: "Complete Water the plants" })).toHaveAttribute("aria-checked", "false");
  expect(await page.evaluate(() => (window as unknown as { __pops: string[] }).__pops)).toHaveLength(2);

  const entry = page.locator(".entry");
  const style = () => entry.evaluate(e => ({ ring: getComputedStyle(e).boxShadow, dur: getComputedStyle(e).transitionDuration }));
  await page.getByLabel("New action").focus();
  await expect.poll(async () => (await style()).ring).not.toBe("none");
  expect((await style()).dur).toContain("0.18s");
  await page.getByLabel("New action").blur();
  await expect.poll(async () => (await style()).ring).toBe("none");
  expect((await style()).dur).toContain("0.3s");
});

test("the filter switch's highlight slides to the pick; Recent shows what was checked off this week", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Call the bank");
  await addAction(page, "Book the dentist");
  await page.getByRole("checkbox", { name: "Complete Call the bank" }).click();

  const show = page.getByRole("group", { name: "Show" });
  const ind = show.locator(".seg-ind");
  const box = (l: ReturnType<typeof page.locator>) => l.evaluate(e => { const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.width)]; });
  await expect.poll(() => box(ind)).toEqual(await box(show.getByRole("button", { name: "Remaining" })));

  // The slide runs to the end: nothing cuts it short and snaps the highlight across.
  const slides = page.evaluate(() => new Promise<string>(r => {
    const ind = document.querySelector(".seg-ind")!;
    ind.addEventListener("transitioncancel", e => r(`cancelled ${(e as TransitionEvent).propertyName}`));
    ind.addEventListener("transitionend", e => { if ((e as TransitionEvent).propertyName === "transform") r("finished"); });
    setTimeout(() => r("never finished"), 3_000);
  }));
  await show.getByRole("button", { name: "Recent" }).click();
  expect(await slides).toBe("finished");
  await expect.poll(() => box(ind)).toEqual(await box(show.getByRole("button", { name: "Recent" })));

  // Leave and come back, so the check-off isn't just being kept on screen for this visit.
  await page.keyboard.press("3");
  await page.keyboard.press("1");
  await expect(page.getByRole("row", { name: /Call the bank/ })).toBeVisible();      // done today: Recent shows it
  await expect(page.getByRole("row", { name: /Book the dentist/ })).toBeVisible();
  await show.getByRole("button", { name: "Available" }).click();
  await expect(page.getByRole("row", { name: /Call the bank/ })).toHaveCount(0);
});

test("checking an action off eases its row open for the done date instead of jumping taller", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Water the plants");
  const row = page.getByRole("row", { name: /Water the plants/ });
  await expect(row.locator(".meta")).toHaveCount(0);       // nothing under the title yet: a one-line row
  await page.evaluate(() => {
    const w = window as unknown as { __grows: string[] };
    w.__grows = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, frames: Keyframe[] | PropertyIndexedKeyframes | null, opts?: number | KeyframeAnimationOptions) {
      if (this.classList.contains("meta")) w.__grows.push(this.textContent + " " + JSON.stringify(frames));
      return animate.call(this, frames, opts);
    };
  });
  await page.getByRole("checkbox", { name: "Complete Water the plants" }).click();
  await expect(row.locator(".meta")).toContainText("done");
  const grows = await page.evaluate(() => (window as unknown as { __grows: string[] }).__grows);
  expect(grows).toHaveLength(1);
  expect(grows[0]).toMatch(/^done .*"height":"0px"/);     // the done line opens from nothing
});

test("N adds a row that eases open under the selected one; so does Enter for the next; the add bar's rows just appear", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Fix the tap");
  await addAction(page, "Paint the wall");
  await page.evaluate(() => {
    const w = window as unknown as { __opens: string[] };
    w.__opens = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, frames: Keyframe[] | PropertyIndexedKeyframes | null, opts?: number | KeyframeAnimationOptions) {
      if (this.classList.contains("row")) w.__opens.push(JSON.stringify(frames));
      return animate.call(this, frames, opts);
    };
  });
  const opens = () => page.evaluate(() => (window as unknown as { __opens: string[] }).__opens);

  await page.getByRole("row", { name: /Fix the tap/ }).click();
  await page.keyboard.press("n");
  await expect(page.locator("input.edit")).toBeFocused();
  expect(await opens()).toHaveLength(1);
  expect((await opens())[0]).toMatch(/"height":"0px".*"opacity":0/);   // the new row opens from nothing
  await page.keyboard.type("Buy a washer");
  await page.keyboard.press("Enter");                                  // saves it
  await expect(page.locator("input.edit")).toHaveCount(0);
  await page.keyboard.press("Enter");                                  // again: adds the next one the same way
  await expect(page.locator("input.edit")).toBeFocused();
  expect(await opens()).toHaveLength(2);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("row")).toHaveText([/Fix the tap/, /Buy a washer/, /Paint the wall/]);
  // Once open, the new row is as tall as its neighbours.
  const height = async (name: RegExp) => Math.round((await page.getByRole("row", { name }).boundingBox())!.height);
  await expect.poll(() => height(/Buy a washer/)).toBe(await height(/Fix the tap/));

  // Rows from the add bar, and rows already there, don't replay it.
  await addAction(page, "Sweep up");
  await page.keyboard.press("3");
  await page.keyboard.press("1");
  await expect(page.getByRole("row", { name: /Sweep up/ })).toBeVisible();
  expect(await opens()).toHaveLength(2);
});

test("un-checking an action eases its row shorter as the done date goes", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Water the plants");
  const row = page.getByRole("row", { name: /Water the plants/ });
  const box = page.getByRole("checkbox", { name: "Complete Water the plants" });
  await box.click();
  await expect(row.locator(".meta")).toContainText("done");
  await expect.poll(() => row.evaluate(e => e.getAnimations({ subtree: true }).length)).toBe(0);  // fully open
  const tall = await row.evaluate(e => e.getBoundingClientRect().height);
  await page.evaluate(() => {
    const w = window as unknown as { __shrinks: number[][] };
    w.__shrinks = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, frames: Keyframe[] | PropertyIndexedKeyframes | null, opts?: number | KeyframeAnimationOptions) {
      if (this.getAttribute("role") === "row" && Array.isArray(frames)) w.__shrinks.push(frames.map(f => parseFloat(String(f.height))));
      return animate.call(this, frames, opts);
    };
  });
  await box.click();
  await expect(row.locator(".meta")).toHaveCount(0);
  const shrinks = await page.evaluate(() => (window as unknown as { __shrinks: number[][] }).__shrinks);
  expect(shrinks).toHaveLength(1);
  const [from, to] = shrinks[0];
  expect(Math.abs(from - tall)).toBeLessThanOrEqual(1);   // from the row's height with the done line
  expect(to).toBeLessThan(from);                          // down to its one-line height
  await expect.poll(() => row.evaluate(e => e.getAnimations().length)).toBe(0);
  expect(await row.evaluate(e => e.getBoundingClientRect().height)).toBeCloseTo(to, 0);
});

test("a text box that grows with its text eases to its new height", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Plan the party");
  await page.getByRole("row", { name: /Plan the party/ }).click();
  const note = page.getByRole("complementary", { name: "Details" }).getByPlaceholder("Details, links, phone numbers…");
  await note.click();
  await page.keyboard.type("one\ntwo\nthree\nfour\nfive\nsix");
  await note.evaluate(e => e.addEventListener("input", () => {
    (window as unknown as { __grew: boolean }).__grew =
      e.getAnimations().some(a => JSON.stringify((a.effect as KeyframeEffect).getKeyframes()).includes("height"));
  }, { once: true }));
  await page.keyboard.press("Enter");                     // a seventh line: the box grows
  await expect.poll(() => page.evaluate(() => (window as unknown as { __grew?: boolean }).__grew)).toBe(true);
});
