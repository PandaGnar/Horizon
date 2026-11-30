import { test, expect, type Page } from "@playwright/test";
import { WEDNESDAY, addAction, blurFields, nav, newProject, signUp, synced } from "./helpers.ts";

test.beforeEach(async ({ page }) => { await page.clock.setFixedTime(WEDNESDAY); });

const goalsNav = (page: Page) => page.getByRole("navigation", { name: "Perspectives" }).getByRole("group", { name: "Goals" });

async function newGoal(page: Page, name: string) {
  await blurFields(page);
  await page.keyboard.press("g");
  const title = page.getByRole("main").getByLabel("Goal name");
  await expect(title).toBeFocused();
  await page.keyboard.type(name);
  await page.keyboard.press("Enter");
}

test("a goal with a why and a sub-goal, served by a project; its page shows the next action", async ({ page }) => {
  await signUp(page);
  await newGoal(page, "Get healthier");
  await page.getByLabel("Why it matters").fill("More energy for the kids");
  await expect(page.getByRole("heading", { name: "Sub-goals" })).toBeVisible();
  await page.getByRole("button", { name: "Add sub-goal" }).click();
  await page.keyboard.type("Run a half marathon");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Under Get healthier")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sub-goals" })).toHaveCount(0); // a sub-goal can't have its own

  // A project with something to do, linked from its details panel.
  await newProject(page, "Training plan");
  await addAction(page, "Run 5k");

  await goalsNav(page).getByRole("button", { name: /Run a half marathon/ }).click();
  await page.getByRole("button", { name: "Add a project" }).click();
  await page.keyboard.type("train");                      // search, Linear-style: matches "Training plan"
  await expect(page.getByRole("option", { name: "Training plan" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("option", { name: /^Create project/ })).toBeVisible(); // "train" isn't a project yet
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Add a project" })).toHaveCount(0);
  const projects = page.getByRole("list").filter({ hasText: "Training plan" });
  await expect(projects).toContainText("Next: Run 5k");
  await expect(page.getByRole("main")).toContainText("1 active project");

  // Both goals are moving (the sub-goal has something to do, and its parent moves with it), so neither is marked:
  // only stalled goals are.
  await page.keyboard.press("6");
  await expect(page.getByRole("heading", { name: "Goals" })).toBeVisible();
  await expect(page.getByRole("main").getByRole("button", { name: /Get healthier/ })).toBeVisible();
  await expect(page.getByRole("main")).not.toContainText(/Moving|Stalled/);
  await expect(goalsNav(page).getByRole("img", { name: "Stalled" })).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("button", { name: /No goal/ })).toContainText("0 active projects");
});

test("projects without a goal are listed under No goal, and can be linked from there", async ({ page }) => {
  await signUp(page);
  await newGoal(page, "Learn Spanish");
  await expect(page.getByRole("main")).toContainText("Stalled: no active project");
  await expect(goalsNav(page).getByRole("button", { name: /Learn Spanish/ }).getByRole("img", { name: "Stalled" })).toBeVisible();
  await newProject(page, "Duolingo streak");
  await goalsNav(page).getByRole("button", { name: /^No goal/ }).click();
  await expect(page.getByRole("main")).toContainText("Duolingo streak");
  await page.getByLabel("Goal for Duolingo streak").selectOption({ label: "Learn Spanish" });
  await expect(page.getByRole("main")).toContainText("Every active project serves a goal");
});

test("goals come up in Review after a month; deleting a goal keeps its projects", async ({ page }) => {
  await signUp(page);
  await newGoal(page, "Write a book");
  await page.getByRole("button", { name: "Add a project" }).click();
  await page.keyboard.type("Outline chapters");
  await page.getByRole("option", { name: "Create project “Outline chapters”" }).click();
  await expect(page.getByRole("main").getByRole("list")).toContainText("Outline chapters"); // made here, serving this goal
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();            // still on the goal's page
  await synced(page); // on the server before the reload, as edits normally are long before a reload

  await page.clock.setFixedTime(new Date(WEDNESDAY.getTime() + 31 * 86_400_000));
  await page.reload();
  await page.keyboard.press("4");
  const review = page.getByRole("treegrid");
  await expect(review.getByText("Goals", { exact: true })).toBeVisible();
  const row = review.getByRole("row").filter({ hasText: "Write a book" });
  await expect(row).toBeVisible();
  await expect(review.getByRole("row").filter({ hasText: "Outline chapters" })).toBeVisible(); // projects follow, under their own header
  await row.getByRole("button", { name: "Mark reviewed" }).click();
  await expect(review.getByRole("row").filter({ hasText: "Write a book" })).toHaveCount(0);

  await goalsNav(page).getByRole("button", { name: /Write a book/ }).click();
  await page.getByRole("button", { name: "Delete goal" }).click();
  await expect(page.getByRole("heading", { name: "Goals" })).toBeVisible();
  await expect(nav(page, /^Outline chapters/)).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(goalsNav(page).getByRole("button", { name: /Write a book/ })).toBeVisible();
});

test("deleting the only goal, with no projects at all, goes back to the Goals page", async ({ page }) => {
  await signUp(page);
  await newGoal(page, "Lonely goal");
  await page.getByRole("button", { name: "Delete goal" }).click();
  await expect(page.getByRole("heading", { name: "Goals" })).toBeVisible();
  await expect(page.getByText("No goals yet")).toBeVisible();
});

test("goals reorder by dragging in the sidebar or on the Goals page, or with Alt+arrows on their page", async ({ page }) => {
  await signUp(page);
  for (const name of ["Health", "Career", "Home"]) {
    await page.keyboard.press("6");                       // from the Goals page, G makes a top-level goal
    await newGoal(page, name);
  }
  const names = () => goalsNav(page).locator("button.nav").filter({ hasNotText: "No goal" }).allInnerTexts();
  await expect.poll(names).toEqual(["Health", "Career", "Home"]);
  const navGoal = (name: string) => goalsNav(page).locator("button.nav", { hasText: new RegExp(`^${name}$`) });

  // Onto the top half of a goal: lands before it. Onto the bottom half: after it.
  await navGoal("Home").dragTo(navGoal("Health"), { targetPosition: { x: 20, y: 3 } });
  await expect.poll(names).toEqual(["Home", "Health", "Career"]);
  const box = await navGoal("Career").boundingBox();
  await navGoal("Home").dragTo(navGoal("Career"), { targetPosition: { x: 20, y: box!.height - 3 } });
  await expect.poll(names).toEqual(["Health", "Career", "Home"]);

  // The Goals page list drags too.
  await page.keyboard.press("6");
  const line = (name: string) => page.getByRole("main").getByRole("button", { name: new RegExp(`^${name}`) });
  await line("Career").dragTo(line("Health"), { targetPosition: { x: 20, y: 3 } });
  await expect.poll(names).toEqual(["Career", "Health", "Home"]);

  await navGoal("Career").click();
  await blurFields(page);
  await page.keyboard.press("Alt+ArrowDown");
  await expect.poll(names).toEqual(["Health", "Career", "Home"]);
});

test("a goal's review sits top right, and its button stands out only when a review is due", async ({ page }) => {
  await signUp(page);
  await newGoal(page, "Learn piano");
  const review = page.getByRole("main").locator(".head-review");
  await expect(review).toContainText("Next review");
  const bg = () => review.getByRole("button", { name: "Mark reviewed" }).evaluate(b => getComputedStyle(b).backgroundColor);
  const plain = await bg();
  await synced(page);

  await page.clock.setFixedTime(new Date(WEDNESDAY.getTime() + 31 * 86_400_000));
  await page.reload();
  await goalsNav(page).getByRole("button", { name: "Learn piano" }).click();
  await expect(review).toContainText("Review 1 day overdue");
  expect(await bg()).not.toBe(plain);
  await review.getByRole("button", { name: "Mark reviewed" }).click();
  await expect(review).toContainText("Next review");
  await page.mouse.move(0, 0);                            // off the button, so it isn't showing its hover colour
  await expect.poll(bg).toBe(plain);
});

test("sub-goals of a someday goal don't come up in Review", async ({ page }) => {
  await signUp(page);
  await newGoal(page, "Write a novel");
  await page.getByRole("button", { name: "Add sub-goal" }).click();
  await page.keyboard.type("First draft");
  await page.keyboard.press("Enter");
  await goalsNav(page).getByRole("button", { name: /Write a novel/ }).click();
  await page.getByLabel("Status").selectOption("someday");
  await synced(page);
  await page.clock.setFixedTime(new Date(WEDNESDAY.getTime() + 31 * 86_400_000));
  await page.reload();
  await page.keyboard.press("4");
  const review = page.getByRole("treegrid");
  await expect(review.getByRole("row").filter({ hasText: "Write a novel" })).toBeVisible();  // someday goals still get a look
  await expect(review.getByRole("row").filter({ hasText: "First draft" })).toHaveCount(0);
});
