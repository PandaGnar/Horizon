import { test, expect, type Page } from "@playwright/test";
import { addAction, blurFields, check, nav, outline, row, signUp } from "./helpers.ts";

/** Trip > (Flights, Hotel), then Pack, built from the keyboard. Leaves Pack selected and no field focused. */
async function trip(page: Page) {
  await signUp(page);
  await addAction(page, "Trip");
  await blurFields(page);
  await page.keyboard.press("Enter");                     // edit Trip
  await page.keyboard.press("Enter");                     // save
  await page.keyboard.press("Enter");                     // next action below
  await page.keyboard.type("Flights");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Hotel");
  await page.keyboard.press("Enter");
  await addAction(page, "Pack");
  await blurFields(page);
  await expect(outline(page)).toHaveText([/^Trip/, /^Flights/, /^Hotel/, /^Pack/]);
  await expect(selected(page)).toHaveText(/^Pack/);
}

const selected = (page: Page) => outline(page).and(page.locator('[aria-selected="true"]'));

test("← and → work like a tree view: collapse, go to the parent, expand, go to the first child", async ({ page }) => {
  await trip(page);
  await row(page, "Hotel").click();

  await page.keyboard.press("ArrowLeft");                      // a child goes to its parent
  await expect(selected(page)).toHaveText(/^Trip/);
  await expect(row(page, "Trip")).toHaveAttribute("aria-expanded", "true");

  await page.keyboard.press("ArrowLeft");                      // an open group collapses
  await expect(row(page, "Trip")).toHaveAttribute("aria-expanded", "false");
  await expect(outline(page)).toHaveText([/^Trip/, /^Pack/]);
  await expect(selected(page)).toHaveText(/^Trip/);

  await page.keyboard.press("ArrowLeft");                      // a collapsed top-level group stays put
  await expect(selected(page)).toHaveText(/^Trip/);
  await expect(outline(page)).toHaveText([/^Trip/, /^Pack/]);

  await page.keyboard.press("ArrowRight");                     // a collapsed group expands
  await expect(row(page, "Trip")).toHaveAttribute("aria-expanded", "true");
  await expect(outline(page)).toHaveText([/^Trip/, /^Flights/, /^Hotel/, /^Pack/]);
  await expect(selected(page)).toHaveText(/^Trip/);

  await page.keyboard.press("ArrowRight");                     // an open group goes to its first child
  await expect(selected(page)).toHaveText(/^Flights/);
  await expect(row(page, "Flights")).toHaveAttribute("aria-level", "2");

  await page.keyboard.press("ArrowRight");                     // an action without children stays put
  await expect(selected(page)).toHaveText(/^Flights/);
});

test("h and l do what ← and → do", async ({ page }) => {
  await trip(page);
  await row(page, "Flights").click();
  await page.keyboard.press("h");
  await expect(selected(page)).toHaveText(/^Trip/);
  await page.keyboard.press("h");
  await expect(row(page, "Trip")).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("l");
  await expect(row(page, "Trip")).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("l");
  await expect(selected(page)).toHaveText(/^Flights/);
});

test("Shift+← collapses every group and keeps the selection on a shown row; Shift+→ expands them all", async ({ page }) => {
  await trip(page);
  await row(page, "Hotel").click();
  await page.keyboard.press("Tab");                            // Hotel nests under Flights: two levels of groups
  await expect(row(page, "Hotel")).toHaveAttribute("aria-level", "3");

  await page.keyboard.press("Shift+ArrowLeft");
  await expect(outline(page)).toHaveText([/^Trip/, /^Pack/]);
  await expect(selected(page)).toHaveText(/^Trip/);           // Hotel is hidden, so its outermost group takes over

  await page.keyboard.press("Shift+ArrowRight");
  await expect(outline(page)).toHaveText([/^Trip/, /^Flights/, /^Hotel/, /^Pack/]);
  await expect(row(page, "Trip")).toHaveAttribute("aria-expanded", "true");
  await expect(row(page, "Flights")).toHaveAttribute("aria-expanded", "true");
});

test("collapsing with the chevron moves the selection out of the hidden rows", async ({ page }) => {
  await trip(page);
  await row(page, "Hotel").click();
  await row(page, "Trip").getByRole("button", { name: "Collapse" }).click();
  await expect(selected(page)).toHaveText(/^Trip/);
  await page.keyboard.press("ArrowDown");
  await expect(selected(page)).toHaveText(/^Pack/);
});

test("Tab into a collapsed group opens it, so the action stays on screen and selected", async ({ page }) => {
  await trip(page);
  await row(page, "Trip").click();
  await page.keyboard.press("ArrowLeft");                      // collapse Trip
  await expect(outline(page)).toHaveText([/^Trip/, /^Pack/]);
  await row(page, "Pack").click();
  await page.keyboard.press("Tab");
  await expect(outline(page)).toHaveText([/^Trip/, /^Flights/, /^Hotel/, /^Pack/]);
  await expect(row(page, "Pack")).toHaveAttribute("aria-level", "2");
  await expect(selected(page)).toHaveText(/^Pack/);
  await page.keyboard.press("Shift+Tab");
  await expect(row(page, "Pack")).toHaveAttribute("aria-level", "1");
  await expect(selected(page)).toHaveText(/^Pack/);
});

test("Alt+↑/↓ stay inside the group at its first and last action", async ({ page }) => {
  await trip(page);
  await row(page, "Flights").click();
  await page.keyboard.press("Alt+ArrowUp");
  await page.keyboard.press("Alt+ArrowDown");
  await page.keyboard.press("Alt+ArrowDown");
  await expect(outline(page)).toHaveText([/^Trip/, /^Hotel/, /^Flights/, /^Pack/]);
  await expect(row(page, "Flights")).toHaveAttribute("aria-level", "2");
  await expect(selected(page)).toHaveText(/^Flights/);
});

test("Alt+↑ moves past a completed action the Remaining filter hides", async ({ page }) => {
  await trip(page);
  await addAction(page, "Done already");
  await addAction(page, "Last");
  await check(page, "Done already").click();
  await page.keyboard.press("2");                              // leaving the Inbox stops showing what was just completed
  await page.keyboard.press("1");
  await expect(outline(page)).toHaveText([/^Trip/, /^Flights/, /^Hotel/, /^Pack/, /^Last/]);
  await row(page, "Last").click();
  await page.keyboard.press("Alt+ArrowUp");
  await expect(outline(page)).toHaveText([/^Trip/, /^Flights/, /^Hotel/, /^Last/, /^Pack/]);
});

test("Tab skips a completed action the Remaining filter hides", async ({ page }) => {
  await trip(page);
  await addAction(page, "Done already");
  await addAction(page, "Last");
  await check(page, "Done already").click();
  await page.keyboard.press("2");
  await page.keyboard.press("1");
  await row(page, "Last").click();
  await page.keyboard.press("Tab");
  await expect(outline(page)).toHaveText([/^Trip/, /^Flights/, /^Hotel/, /^Pack/, /^Last/]);
  await expect(row(page, "Last")).toHaveAttribute("aria-level", "2");
  await expect(row(page, "Pack")).toHaveAttribute("aria-expanded", "true");
});

test("Alt+J / Alt+K reorder like Alt+↓ / Alt+↑", async ({ page }) => {
  await trip(page);
  await row(page, "Flights").click();
  await page.keyboard.press("Alt+j");
  await expect(outline(page)).toHaveText([/^Trip/, /^Hotel/, /^Flights/, /^Pack/]);
  await page.keyboard.press("Alt+k");
  await expect(outline(page)).toHaveText([/^Trip/, /^Flights/, /^Hotel/, /^Pack/]);
});

test("Option+J / Option+K reorder on a Mac, where Option changes the typed character", async ({ page }) => {
  await trip(page);
  await row(page, "Flights").click();
  // Playwright can't switch OS: send what macOS sends for Option+J and Option+K.
  const option = (key: string, code: string) => page.evaluate(([key, code]) => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key, code, altKey: true, bubbles: true, cancelable: true }));
  }, [key, code]);
  await option("∆", "KeyJ");
  await expect(outline(page)).toHaveText([/^Trip/, /^Hotel/, /^Flights/, /^Pack/]);
  await option("˚", "KeyK");
  await expect(outline(page)).toHaveText([/^Trip/, /^Flights/, /^Hotel/, /^Pack/]);
});

test("Alt with other keys doesn't fire the plain shortcut", async ({ page }) => {
  await trip(page);
  await row(page, "Flights").click();
  await page.keyboard.press("Alt+f");
  await page.keyboard.press("Alt+2");
  await expect(nav(page, /^Inbox/)).toHaveAttribute("aria-current", "page");
  await expect(row(page, "Flights").locator(".flag")).toHaveCount(0);
});

test("the arrow keys don't nest anything outside the outline", async ({ page }) => {
  await trip(page);
  await row(page, "Pack").click();
  await page.keyboard.press("f");                              // flag it so Flagged lists it
  await page.keyboard.press("3");
  await expect(row(page, "Pack")).toBeVisible();
  await row(page, "Pack").click();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowRight");
  await expect(selected(page)).toHaveText(/^Pack/);
});
