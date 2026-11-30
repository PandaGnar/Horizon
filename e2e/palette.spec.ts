import { test, expect, type Page } from "@playwright/test";
import { addAction, blurFields, nav, row, signUp } from "./helpers.ts";

const palette = (page: Page) => page.getByRole("dialog", { name: "Command palette" });
const openPalette = (page: Page) => page.keyboard.press("ControlOrMeta+k");

test("Ctrl/⌘K opens the palette from anywhere, and Escape closes it", async ({ page }) => {
  await signUp(page);
  await page.getByLabel("New action").click();       // even while typing in a field
  await openPalette(page);
  await expect(palette(page)).toBeVisible();
  await expect(palette(page).getByRole("combobox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(palette(page)).toHaveCount(0);
  await expect(page.getByLabel("New action")).toBeFocused(); // focus goes back where it was

  await page.getByRole("button", { name: /Search or run a command/ }).click();
  await expect(palette(page)).toBeVisible();
});

test("typing a few letters finds a perspective; Enter goes there", async ({ page }) => {
  await signUp(page);
  await openPalette(page);
  await page.keyboard.type("fore");
  await expect(palette(page).getByRole("option").first()).toHaveText(/^Forecast\s*2$/); // with its shortcut
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Forecast" })).toBeVisible();
  await expect(palette(page)).toHaveCount(0);
});

test("commands act on the selected action, and show their shortcut", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Call the bank");          // quick entry selects it
  await blurFields(page);
  await openPalette(page);
  await page.keyboard.type("flag");
  await expect(palette(page).getByRole("option").first()).toHaveText(/^Flag\s*F$/); // best match, with its shortcut
  await page.keyboard.press("Enter");
  await expect(nav(page, /^Flagged\s*1$/)).toBeVisible();

  await openPalette(page);
  await page.keyboard.type("due tomorrow");
  await page.keyboard.press("Enter");
  await expect(row(page, "Call the bank")).toContainText("due tomorrow");
});

test("moving an action uses a second step to pick the project", async ({ page }) => {
  await signUp(page);
  await openPalette(page);
  await page.keyboard.type("Kitchen");
  await palette(page).getByRole("option", { name: "New project “Kitchen”" }).click();
  await expect(page.getByRole("main").getByLabel("Project name")).toHaveValue("Kitchen");

  await nav(page, /^Inbox/).click();
  await addAction(page, "Measure the wall");
  await blurFields(page);
  await openPalette(page);
  await page.keyboard.type("move");
  await page.keyboard.press("Enter");
  await expect(palette(page).getByRole("combobox")).toHaveAttribute("placeholder", "Move to which project?");
  await page.keyboard.type("kit");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status")).toContainText("Moved “Measure the wall” to Kitchen");
  await expect(row(page, "Measure the wall")).toHaveCount(0);

  await nav(page, /^Kitchen/).click();
  await expect(row(page, "Measure the wall")).toBeVisible();
});

test("searching finds an action by name and selects it where it lives", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Renew the passport");
  await nav(page, /^Forecast/).click();
  await openPalette(page);
  await page.keyboard.type("passport");
  await expect(palette(page).getByRole("option", { name: /^Renew the passport/ })).toContainText("Inbox"); // where it lives
  await palette(page).getByRole("option", { name: /^Renew the passport/ }).click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await expect(row(page, "Renew the passport")).toHaveAttribute("aria-selected", "true");
});

test("text that matches nothing can still become a new action", async ({ page }) => {
  await signUp(page);
  await openPalette(page);
  await page.keyboard.type("Water the plants @home !tom");
  await palette(page).getByRole("option", { name: /^New action/ }).click();
  await expect(row(page, "Water the plants")).toContainText("home");
  await expect(row(page, "Water the plants")).toContainText("due tomorrow");
});
