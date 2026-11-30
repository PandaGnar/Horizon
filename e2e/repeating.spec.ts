import { test, expect } from "@playwright/test";
import { WEDNESDAY, addAction, blurFields, check, nav, row, signIn, signUp, syncNow } from "./helpers.ts";

// Wednesday Nov 4 2026.
test.beforeEach(async ({ page }) => { await page.clock.setFixedTime(WEDNESDAY); });

test("a repeat typed in quick entry: completing it moves it to the next date, and Undo puts it back", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Take out bins ~mon,thu");
  await expect(row(page, "Take out bins")).toContainText("due tomorrow"); // Thursday
  await expect(row(page, "Take out bins").getByLabel(/^Repeats: Every week on Mon, Thu/)).toBeVisible();

  await check(page, "Take out bins").click();
  await expect(page.getByText("Done. Next: Mon")).toBeVisible();
  await expect(row(page, "Take out bins")).toContainText("due Mon");
  await expect(check(page, "Take out bins")).toHaveAttribute("aria-checked", "false");

  await page.getByRole("button", { name: "Undo" }).click();
  await expect(row(page, "Take out bins")).toContainText("due tomorrow");
});

test("setting up an after-completion repeat in the inspector, limited to weekends", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Water plants");
  await blurFields(page);
  await row(page, "Water plants").click();
  await page.getByLabel("Repeat", { exact: true }).selectOption("completion");
  await page.getByLabel("How many").fill("2");
  await page.getByLabel("Unit").selectOption("week");
  const allowed = page.getByRole("group", { name: "Allowed days" });
  await allowed.getByRole("button", { name: "Saturday" }).click();
  await allowed.getByRole("button", { name: "Sunday" }).click();
  await expect(page.locator(".repeat-foot")).toContainText("2 weeks after done, on a weekend");

  await check(page, "Water plants").click();
  // Done Wed Nov 4 → Wed Nov 18 → Sat Nov 21; it's deferred until then, so Remaining shows it with its start date.
  await expect(row(page, "Water plants")).toContainText("from Sat, Nov 21");
});

test("the Repeating page shows each rule, when it was last done, and late ones in the sidebar count", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Standup notes !2026-10-26 ~weekly");
  await addAction(page, "Plain action");
  await blurFields(page);
  await expect(nav(page, /^Repeating\s*1$/)).toBeVisible(); // one late repeat

  await page.keyboard.press("5");
  await expect(page.getByRole("heading", { name: "Repeating" })).toBeVisible();
  const standup = row(page, "Standup notes");
  await expect(standup).toContainText("Every week on Mon");
  await expect(standup).toContainText("not done yet");
  await expect(row(page, "Plain action")).toHaveCount(0);

  await check(page, "Standup notes").click();
  // Due Oct 26, done Nov 4: Nov 2 was missed, next is Nov 9.
  await expect(standup).toContainText("last done today");
  await expect(standup.getByRole("img", { name: "Done Oct 26, Missed Nov 2" })).toBeVisible();
  await expect(nav(page, /^Repeating$/)).toBeVisible();
});

test("a repeat syncs to another device with its history", async ({ page, browser }) => {
  const account = await signUp(page);
  await addAction(page, "Pay rent !11/30 ~monthly");
  await check(page, "Pay rent").click();
  await syncNow(page);

  const other = await (await browser.newContext()).newPage();
  await other.clock.setFixedTime(WEDNESDAY);
  await signIn(other, account);
  await nav(other, /^Repeating/).click();
  await expect(row(other, "Pay rent")).toContainText("Every month on the 30th");
  await expect(row(other, "Pay rent")).toContainText("due Wed, Dec 30");
  await expect(row(other, "Pay rent")).toContainText("last done today");
});
