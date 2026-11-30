import { test, expect } from "@playwright/test";
import { WEDNESDAY, addAction, blurFields, nav, newProject, outline, row, signUp } from "./helpers.ts";

test("1–5 switch between Inbox, Forecast, Flagged, Review and Repeating", async ({ page }) => {
  await signUp(page);
  await blurFields(page);
  for (const [key, name] of [["2", "Forecast"], ["3", "Flagged"], ["4", "Review"], ["5", "Repeating"], ["1", "Inbox"]]) {
    await page.keyboard.press(key);
    await expect(nav(page, new RegExp(`^${name}`))).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("heading", { name })).toBeVisible();
  }
});

test("number keys type normally inside a field", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Buy 2 lamps");
  await expect(nav(page, /^Inbox/)).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("treegrid")).toContainText("Buy 2 lamps");
});

test("P creates a project, ready to name", async ({ page }) => {
  await signUp(page);
  await blurFields(page);
  await page.keyboard.press("p");
  await expect(page.getByRole("main").getByLabel("Project name")).toBeFocused(); // the heading, not the inspector
  await page.keyboard.type("Plan the trip");
  await page.keyboard.press("Enter");
  await expect(nav(page, /^Plan the trip/)).toHaveAttribute("aria-current", "page");
});

test("P inside a folder creates the project in that folder", async ({ page }) => {
  await signUp(page);
  await page.getByRole("button", { name: "New folder" }).click();
  await page.keyboard.type("Garage");
  await page.keyboard.press("Enter");
  await page.keyboard.press("p");
  await page.keyboard.type("Paint the hallway");
  await page.keyboard.press("Enter");
  await nav(page, /Garage/).click();
  await expect(page.getByRole("main", { name: "Actions" })).toContainText("Paint the hallway");
});

test("N with an action selected adds a new one right after it, at the same level", async ({ page }) => {
  await signUp(page);
  await newProject(page, "Trip");
  for (const title of ["Book flights", "Window seat", "Pack"]) await addAction(page, title);
  await blurFields(page);
  await row(page, "Window seat").click();
  await page.keyboard.press("Tab");                       // Window seat nests under Book flights
  await expect(row(page, "Window seat")).toHaveAttribute("aria-level", "2");

  // Select the nested action with the arrows, then N: the new action goes right after it, inside the same group.
  await page.keyboard.press("Escape");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(row(page, "Window seat")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("n");
  await page.keyboard.type("Aisle as backup");
  await page.keyboard.press("Enter");                     // saves it
  await page.keyboard.press("Enter");                     // again: opens another new one below, as when editing
  await page.keyboard.press("Escape");                    // ...which is dropped when left empty
  await expect(outline(page)).toHaveText([/Book flights/, /Window seat/, /Aisle as backup/, /Pack/]);
  await expect(row(page, "Aisle as backup")).toHaveAttribute("aria-level", "2");

  // A top-level selection gets a top-level sibling right after it (after its group's contents).
  await row(page, "Book flights").click();
  await page.keyboard.press("Escape");                    // deselects; re-select with the keyboard
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("n");
  await page.keyboard.type("Renew passport");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");                    // Escape cancels an edit: it drops the empty one Enter opened
  await expect(outline(page)).toHaveText([/Book flights/, /Window seat/, /Aisle as backup/, /Renew passport/, /Pack/]);
  await expect(row(page, "Renew passport")).toHaveAttribute("aria-level", "1");
});

test("N with nothing selected still goes to quick entry", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Existing");                      // quick entry selects what it adds
  await blurFields(page);
  await page.keyboard.press("Escape");                    // so deselect first
  await page.keyboard.press("n");
  await expect(page.getByLabel("New action")).toBeFocused();
});

test("P with an action selected opens a searchable list of projects to move it to", async ({ page }) => {
  await signUp(page);
  await newProject(page, "Kitchen renovation");
  await newProject(page, "Garden");
  await nav(page, /^Inbox/).click();
  await addAction(page, "Call the plumber");             // quick entry selects it
  await blurFields(page);
  await page.keyboard.press("p");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();
  await page.keyboard.type("kit");
  await expect(palette.getByRole("option").first()).toContainText("Kitchen renovation");
  await page.keyboard.press("Enter");
  await expect(palette).toHaveCount(0);
  await expect(row(page, "Call the plumber")).toHaveCount(0);           // gone from the inbox
  await nav(page, /^Kitchen renovation/).click();
  await expect(row(page, "Call the plumber")).toBeVisible();

  // Escape closes it straight away (it was opened on that list, so there's nowhere to go back to).
  await row(page, "Call the plumber").click();
  await page.keyboard.press("p");
  await expect(palette).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toHaveCount(0);
});

test("E edits the selected action's title", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Call the plumber");             // quick entry selects it
  await blurFields(page);
  await page.keyboard.press("e");
  await expect(page.getByLabel("Action title")).toHaveValue("Call the plumber"); // the E itself isn't typed
  await page.keyboard.press("End");                       // the title starts selected, as with Enter
  await page.keyboard.type(" today");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");                    // drops the empty action Enter opened
  await expect(row(page, "Call the plumber today")).toBeVisible();
});

test("T opens the tag list for the selected action", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Call the plumber");
  await blurFields(page);
  await page.keyboard.press("t");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();
  await expect(palette.getByPlaceholder("Find or create a tag")).toBeFocused();
});

test("D and R go to the due date and the repeat in the details; Esc returns to the list", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Water the plants");
  await blurFields(page);
  const details = page.getByRole("complementary", { name: "Details" });
  const due = details.getByLabel("Due date");
  await page.keyboard.press("d");
  await expect(due).toBeFocused();
  await expect(due).toHaveValue("");                      // the D itself isn't typed into the field
  await page.keyboard.press("Escape");
  await expect(due).not.toBeFocused();
  await expect(row(page, "Water the plants")).toHaveAttribute("aria-selected", "true");

  const repeat = details.getByLabel("Repeat", { exact: true });
  await page.keyboard.press("r");
  await expect(repeat).toBeFocused();
  await repeat.selectOption("schedule");
  await page.keyboard.press("Escape");
  await expect(repeat).not.toBeFocused();
  await page.keyboard.press("f");                         // the list's keys work again
  await expect(details.getByRole("switch", { name: "Flagged" })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("f");
  await expect(details.getByRole("switch", { name: "Flagged" })).toHaveAttribute("aria-checked", "false");
});

test("Enter saves a title and stops there; Enter again adds the next action below, ready to type", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Fix the tap");
  await addAction(page, "Paint the wall");
  await blurFields(page);
  await row(page, "Fix the tap").click();
  await page.keyboard.press("Enter");                     // edit
  await page.keyboard.press("End");
  await page.keyboard.type(" in the kitchen");
  await page.keyboard.press("Enter");                     // save: no new row yet
  await expect(page.locator("input.edit")).toHaveCount(0);
  await expect(outline(page)).toHaveText([/^Fix the tap in the kitchen/, /^Paint the wall/]);
  await expect(row(page, "Fix the tap in the kitchen")).toHaveAttribute("aria-selected", "true");

  await page.keyboard.press("Enter");                     // again: a new action right below
  await expect(page.locator("input.edit")).toBeFocused();
  await page.keyboard.type("Buy a washer");
  await page.keyboard.press("Enter");
  await expect(outline(page)).toHaveText([/^Fix the tap in the kitchen/, /^Buy a washer/, /^Paint the wall/]);

  // Anything in between, and Enter goes back to editing the title.
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await expect(page.locator("input.edit")).toHaveValue("Buy a washer");
  await page.keyboard.press("Escape");
  await expect(outline(page)).toHaveCount(3);
});

test("a flagged action shows its flag to the left of its title", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Call the bank");
  await blurFields(page);
  await row(page, "Call the bank").click();
  await page.keyboard.press("f");
  const flag = row(page, "Call the bank").locator(".flag");
  await expect(flag).toBeVisible();
  // Where the words start: the title's text, not its box (which holds the flag too).
  const words = await row(page, "Call the bank").locator(".title b").evaluate(b => {
    const r = document.createRange();
    r.selectNodeContents([...b.childNodes].find(n => n.nodeType === Node.TEXT_NODE)!);
    return r.getBoundingClientRect().left;
  });
  const f = (await flag.boundingBox())!;
  expect(f.x + f.width).toBeLessThanOrEqual(words + 1);   // before the words, not after them
});

test("D, then today or tomorrow and Enter, sets the due date, at 5 PM unless it already has a time", async ({ page }) => {
  await page.clock.setFixedTime(WEDNESDAY);               // Nov 4 2026
  await signUp(page);
  await addAction(page, "Call the bank");
  await blurFields(page);
  const details = page.getByRole("complementary", { name: "Details" });
  await row(page, "Call the bank").click();

  await page.keyboard.press("d");
  await page.keyboard.type("tomorrow");
  await page.keyboard.press("Enter");
  await expect(details.getByLabel("Due date")).toHaveValue("Thu, Nov 5, 2026");
  await expect(details.getByLabel("Due time")).toHaveValue("17:00");
  await expect(row(page, "Call the bank")).toContainText("due tomorrow");

  // A time that's already set stays when the date changes.
  await details.getByLabel("Due time").fill("09:30");
  await page.keyboard.press("Escape");
  await row(page, "Call the bank").click();
  await page.keyboard.press("d");
  await page.keyboard.type("today");
  await page.keyboard.press("Enter");
  await expect(details.getByLabel("Due date")).toHaveValue("Wed, Nov 4, 2026");
  await expect(details.getByLabel("Due time")).toHaveValue("09:30");
});

test("projects reorder by dragging in the sidebar, and drag into a folder", async ({ page }) => {
  await signUp(page);
  for (const name of ["Kitchen", "Garden", "Taxes"]) await newProject(page, name);
  const side = page.getByRole("navigation", { name: "Perspectives" });
  const project = (name: string) => side.locator("button.nav", { hasText: new RegExp(`^${name}`) });
  const names = () => side.locator(".proj-drag button.nav .label").allInnerTexts();
  await expect.poll(names).toEqual(["Kitchen", "Garden", "Taxes"]);

  // Onto the top half of a project: lands before it. Onto the bottom half: after it.
  await project("Taxes").dragTo(project("Kitchen"), { targetPosition: { x: 20, y: 3 } });
  await expect.poll(names).toEqual(["Taxes", "Kitchen", "Garden"]);
  const box = (await project("Garden").boundingBox())!;
  await project("Taxes").dragTo(project("Garden"), { targetPosition: { x: 20, y: box.height - 3 } });
  await expect.poll(names).toEqual(["Kitchen", "Garden", "Taxes"]);

  // Onto a folder's name: into the folder, at its end.
  await side.getByRole("button", { name: "New folder" }).click();
  await page.keyboard.type("Home");
  await page.keyboard.press("Enter");
  const folder = side.locator("button.nav.folder", { hasText: "Home" });
  await project("Garden").dragTo(folder);
  await project("Kitchen").dragTo(folder);
  await folder.click();
  await expect(page.getByRole("main")).toContainText("Garden");
  await expect.poll(() => side.locator(".nested-nav .proj-drag .label").allInnerTexts()).toEqual(["Garden", "Kitchen"]);
  await expect.poll(names).toEqual(["Taxes", "Garden", "Kitchen"]);   // Taxes is loose; Home's projects follow
});
