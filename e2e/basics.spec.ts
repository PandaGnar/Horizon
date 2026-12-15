import { test, expect } from "@playwright/test";
import { WEDNESDAY, addAction, blurFields, check, nav, newAccount, newProject, outline, row, signIn, signOut, signUp, synced } from "./helpers.ts";

test("an account's actions come back after signing out and in; a wrong password is explained", async ({ page }) => {
  const account = await signUp(page);
  await addAction(page, "Remember me");
  await synced(page);
  await signOut(page);
  await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();

  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Password").fill("not-the-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("don't match");

  await page.getByLabel("Password").fill(account.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(row(page, "Remember me")).toBeVisible();
});

test("an unreachable server is explained on the sign-in screen", async ({ page }) => {
  await page.route("**/api/config", r => r.abort());
  await page.goto("/");
  await expect(page.getByRole("alert")).toContainText("Can't reach the sync server");
});

test("quick entry pulls tags, due date and flag out of the title", async ({ page }) => {
  await page.clock.setFixedTime(WEDNESDAY);
  await signUp(page);
  await addAction(page, "Call Dana about the quote @phone !tom *");

  const r = row(page, "Call Dana about the quote");
  await expect(r).toBeVisible();
  await expect(r).not.toContainText("@phone");
  await expect(r).toContainText("phone");
  await expect(r).toContainText("due tomorrow");
  await expect(nav(page, /^phone/)).toBeVisible();
  await expect(nav(page, /^Flagged\s*1$/)).toBeVisible();
});

test("keyboard outlining: Enter adds the next action, Tab nests it, Space completes, Delete can be undone", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Plan the trip");
  await blurFields(page); // quick entry selects what it adds

  await page.keyboard.press("Enter");                     // edit "Plan the trip"
  await page.keyboard.press("Enter");                     // keep it
  await page.keyboard.press("Enter");                     // again: start a new action below
  await page.keyboard.type("Book flights");
  await page.keyboard.press("Tab");                       // nest under "Plan the trip"
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Book a hotel");
  await page.keyboard.press("Enter");                     // saved, and nothing new started

  await expect(outline(page)).toHaveText([/^Plan the trip/, /^Book flights/, /^Book a hotel/]);
  await expect(row(page, "Plan the trip")).toHaveAttribute("aria-level", "1");
  await expect(row(page, "Plan the trip")).toHaveAttribute("aria-expanded", "true");
  await expect(row(page, "Book flights")).toHaveAttribute("aria-level", "2");
  await expect(row(page, "Book a hotel")).toHaveAttribute("aria-level", "2");

  await row(page, "Book a hotel").click();
  await page.keyboard.press(" ");
  await expect(check(page, "Book a hotel")).toHaveAttribute("aria-checked", "true");

  await row(page, "Book flights").click();
  await page.keyboard.press("Delete");
  await expect(row(page, "Book flights")).toHaveCount(0);
  await page.getByRole("status").filter({ hasText: "Deleted" }).getByRole("button", { name: "Undo" }).click();
  await expect(row(page, "Book flights")).toHaveAttribute("aria-level", "2");
});

test("a sequential project offers one action at a time", async ({ page }) => {
  await signUp(page);
  await newProject(page, "Kitchen");
  await addAction(page, "Measure the wall");
  await addAction(page, "Order cabinets");
  await blurFields(page);
  await page.keyboard.press("Escape"); // deselect, so the inspector shows the project
  await page.getByLabel("Type").selectOption("sequential");

  await expect(row(page, "Order cabinets")).toContainText("waiting on an earlier action");
  await check(page, "Measure the wall").click();
  await expect(row(page, "Order cabinets")).not.toContainText("waiting on an earlier action");
});

test("putting a project on hold hides its actions from Available", async ({ page }) => {
  await signUp(page);
  await newProject(page, "Garage");
  await addAction(page, "Sort the shelves");
  await blurFields(page);
  await page.keyboard.press("Escape");
  await page.getByLabel("Status").selectOption("onhold");

  await expect(row(page, "Sort the shelves")).toContainText("project on hold");
  await page.getByRole("group", { name: "Show" }).getByRole("button", { name: "Available" }).click();
  await expect(row(page, "Sort the shelves")).toHaveCount(0);
  await page.getByLabel("Status").selectOption("active");
  await expect(row(page, "Sort the shelves")).toBeVisible();
});

test("Forecast lists what's due on each day, and dates set in the inspector show up there", async ({ page }) => {
  await page.clock.setFixedTime(WEDNESDAY);
  await signUp(page);
  await addAction(page, "Pay rent !today");
  await addAction(page, "Renew the license"); // selected, so the inspector shows it
  await page.getByLabel("Due date").fill("2026-11-06");
  await page.getByLabel("Due date").press("Enter");
  await expect(row(page, "Renew the license")).toContainText("due Fri");

  await nav(page, /^Forecast/).click();
  await expect(page.getByRole("heading", { name: "Forecast" })).toBeVisible();
  await expect(row(page, "Pay rent")).toBeVisible();
  await expect(row(page, "Renew the license")).toHaveCount(0);

  await page.getByRole("button", { name: "Fri, 1 due" }).click();
  await expect(row(page, "Renew the license")).toBeVisible();
  await row(page, "Renew the license").click();
  await page.getByRole("button", { name: "Clear due" }).click();
  await expect(row(page, "Renew the license")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Fri, 0 due" })).toBeVisible();
});

test("Review lists projects that are due and clears them when marked reviewed", async ({ page }) => {
  await page.clock.setFixedTime(WEDNESDAY);
  await signUp(page);
  await newProject(page, "Garden"); // reviewed today, due again in a week
  await synced(page);

  await page.clock.setFixedTime(new Date(WEDNESDAY.getTime() + 8 * 86_400_000));
  await page.reload();
  await expect(nav(page, /^Review\s*1$/)).toBeVisible();
  await nav(page, /^Review/).click();
  await expect(row(page, "Garden")).toContainText("last reviewed");
  await row(page, "Garden").getByRole("button", { name: "Mark reviewed" }).click();
  await expect(page.getByRole("status").filter({ hasText: "reviewed" })).toBeVisible();
  await expect(row(page, "Garden")).toHaveCount(0);
  await expect(nav(page, /^Review$/)).toBeVisible();
});

test("marking a project reviewed moves on to the next one due", async ({ page }) => {
  await page.clock.setFixedTime(WEDNESDAY);
  await signUp(page);
  for (const name of ["Garden", "Kitchen", "Garage"]) await newProject(page, name);
  await synced(page);

  await page.clock.setFixedTime(new Date(WEDNESDAY.getTime() + 8 * 86_400_000));
  await page.reload();
  await nav(page, /^Review/).click();
  // In Review, the row that takes the reviewed one's place is selected; from the last row, the one before it.
  const first = page.getByRole("treegrid").getByRole("row").first();
  const second = page.getByRole("treegrid").getByRole("row").nth(1);
  const secondName = (await second.locator("b").textContent())!;
  await first.getByRole("button", { name: "Mark reviewed" }).click();
  await expect(row(page, secondName)).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("treegrid").getByRole("row")).toHaveCount(2);
  const lastName = (await page.getByRole("treegrid").getByRole("row").nth(1).locator("b").textContent())!;
  await row(page, lastName).getByRole("button", { name: "Mark reviewed" }).click();
  await expect(row(page, secondName)).toHaveAttribute("aria-selected", "true");

  // On a project's own page, the next project due opens; after the last one, the page stays put.
  await page.clock.setFixedTime(new Date(WEDNESDAY.getTime() + 16 * 86_400_000));
  await page.reload();
  await nav(page, /^Review\s*3$/).click();
  await row(page, "Garden").dblclick();
  const title = page.getByRole("main").getByLabel("Project name");
  await expect(title).toHaveValue("Garden");
  for (let left = 2; left >= 0; left--) {
    const before = await title.inputValue();
    await page.getByRole("complementary").getByRole("button", { name: "Mark reviewed" }).click();
    if (left) await expect(title).not.toHaveValue(before);
    else await expect(title).toHaveValue(before);
    await expect(nav(page, left ? new RegExp(`^Review\\s*${left}$`) : /^Review$/)).toBeVisible();
  }
});

test("a tag's view adds the tag to new actions, and removing the tag takes the action out", async ({ page }) => {
  await signUp(page);
  await page.getByRole("button", { name: "New tag" }).click();
  await page.keyboard.type("errands");
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Tag name")).toHaveValue("errands");

  await addAction(page, "Buy stamps");
  await expect(row(page, "Buy stamps")).toContainText("errands");
  await page.getByRole("button", { name: "Remove errands" }).click(); // the new action is selected in the inspector
  await expect(row(page, "Buy stamps")).toHaveCount(0);
});

test("on a phone, navigation lives in a drawer", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signUp(page, newAccount());
  const sidebar = page.getByRole("navigation", { name: "Perspectives" });
  await expect(sidebar).not.toBeInViewport();
  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(sidebar).toBeInViewport();
  await nav(page, /^Flagged/).click();
  await expect(page.getByRole("heading", { name: "Flagged" })).toBeVisible();
  await expect(sidebar).not.toBeInViewport();
});

test("dates can be typed into the due and defer fields: +1 day, fri, Nov 13", async ({ page }) => {
  await page.clock.setFixedTime(WEDNESDAY);               // Nov 4 2026
  await signUp(page);
  await addAction(page, "Renew the license");
  const details = page.getByRole("complementary", { name: "Details" });
  const due = details.getByLabel("Due date");
  await due.click();
  await due.fill("+1 day");
  await expect(details.getByText("Thu, Nov 5")).toBeVisible();       // what it will be, before it's set
  await due.press("Enter");
  await expect(row(page, "Renew the license")).toContainText("due tomorrow");
  await expect(due).toHaveValue("Thu, Nov 5, 2026");

  // Something that isn't a date says so and changes nothing.
  await due.fill("soonish");
  await due.press("Enter");
  await expect(details.getByText(/isn't a date/)).toBeVisible();
  await expect(row(page, "Renew the license")).toContainText("due tomorrow");

  // Leaving the field sets it too; the defer field takes the same words.
  const defer = details.getByLabel("Defer until date");
  await defer.fill("Nov 13");
  await defer.blur();
  await expect(defer).toHaveValue("Fri, Nov 13, 2026");

  // Emptying the field clears the date.
  await due.fill("");
  await due.press("Enter");
  await expect(row(page, "Renew the license")).not.toContainText("due");
});
