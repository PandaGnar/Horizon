import { test, expect } from "@playwright/test";
import { signUp } from "./helpers.ts";

test("connect an app: its token is shown once and works; revoking it stops it", async ({ page, request }) => {
  await signUp(page);
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("menuitem", { name: "Connected apps…" }).click();
  const dialog = page.getByRole("dialog", { name: "Connected apps" });
  await expect(dialog.getByText("No apps connected yet.")).toBeVisible();

  await dialog.getByLabel("App name").fill("Claude Desktop");
  await dialog.getByRole("button", { name: "Connect an app" }).click();
  const token = (await dialog.getByLabel("App token").textContent())!.trim();
  expect(token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
  await expect(dialog.locator("pre")).toContainText('"HORIZON_TOKEN"');
  await expect(dialog.getByRole("list", { name: "Connected apps" })).toContainText("Claude Desktop");

  const me = () => request.get("/api/me", { headers: { authorization: `Bearer ${token}` } });
  expect((await me()).status()).toBe(200);

  page.once("dialog", d => d.accept());
  await dialog.getByRole("button", { name: "Revoke Claude Desktop" }).click();
  await expect(dialog.getByText("No apps connected yet.")).toBeVisible();
  await expect(dialog.getByLabel("App token")).toHaveCount(0);
  expect((await me()).status()).toBe(401);
});
