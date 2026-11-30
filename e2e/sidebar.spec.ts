import { test, expect } from "@playwright/test";
import { WEDNESDAY, addAction, nav, signUp } from "./helpers.ts";

test.beforeEach(async ({ page }) => { await page.clock.setFixedTime(WEDNESDAY); });

test("the Forecast count is only highlighted when something is overdue", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Due today !today");
  const count = nav(page, /^Forecast/).locator(".n");
  await expect(count).toHaveText("1");
  await expect(count).not.toHaveClass(/hot/);
  await addAction(page, "Was due Monday !2026-11-02");
  await expect(count).toHaveText("2");
  await expect(count).toHaveClass(/hot/);
});
