import { test, expect } from "@playwright/test";
import { addAction, blurFields, nav, newProject, outline, row, signUp } from "./helpers.ts";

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
  await page.keyboard.press("Enter");                     // Enter opens another new one below, as when editing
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
