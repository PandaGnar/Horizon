import { test, expect, type Browser } from "@playwright/test";
import { addAction, row, signIn, signUp, synced, syncNow, syncButton } from "./helpers.ts";

async function twoDevices(browser: Browser) {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();
  const account = await signUp(a);
  await signIn(b, account);
  return { a, b, account, close: async () => { await ctxA.close(); await ctxB.close(); } };
}

const menu = (page: import("@playwright/test").Page, item: string | RegExp) =>
  page.getByRole("button", { name: "Account and settings" }).click().then(() => page.getByRole("menuitem", { name: item }).click());

test("signing out everywhere ends the session on other devices too", async ({ browser }) => {
  const { a, b, close } = await twoDevices(browser);
  try {
    a.once("dialog", d => d.accept());
    await menu(a, "Sign out everywhere");
    await expect(a.getByRole("heading", { name: "Create your account" })).toBeVisible();

    await syncButton(b).click(); // B's next sync finds its session gone
    await expect(b.getByRole("heading", { name: "Create your account" })).toBeVisible();
  } finally {
    await close();
  }
});

test("changing the password keeps this device signed in, signs the others out, and the new password works", async ({ browser }) => {
  const { a, b, account, close } = await twoDevices(browser);
  try {
    await addAction(a, "Still here after the change");
    await synced(a);

    await menu(a, "Change password…");
    const dialog = a.getByRole("dialog", { name: "Change password" });
    await dialog.getByLabel("Current password").fill("wrong-password-1");
    await dialog.getByLabel("New password").fill("brand-new-password-1");
    await dialog.getByRole("button", { name: "Change password" }).click();
    await expect(dialog.getByRole("alert")).toBeVisible(); // wrong current password is refused

    await dialog.getByLabel("Current password").fill(account.password);
    await dialog.getByRole("button", { name: "Change password" }).click();
    await expect(a.getByRole("status")).toContainText("Password changed");
    await expect(dialog).toHaveCount(0);
    await syncNow(a); // this device's new session works
    await expect(row(a, "Still here after the change")).toBeVisible();

    await syncButton(b).click();
    await expect(b.getByRole("heading", { name: "Create your account" })).toBeVisible();
    await signIn(b, { ...account, password: "brand-new-password-1" });
    await expect(row(b, "Still here after the change")).toBeVisible();
  } finally {
    await close();
  }
});

test("account commands are in the palette", async ({ page }) => {
  await signUp(page);
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type("password");
  await expect(page.getByRole("option").first()).toHaveText(/Change password/);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Change password" })).toBeVisible();
});

test("the sign-in screen doesn't switch forms under you while the server is slow to answer", async ({ page }) => {
  // Hold back the server's "can people sign up here?" answer, as under load.
  let answer!: () => void;
  const held = new Promise<void>(r => { answer = r; });
  await page.route("**/api/config", async route => { await held; await route.continue(); });
  await page.goto("/");
  await page.waitForTimeout(1_000);                       // long enough for a form to appear if it's going to
  const heading = page.getByRole("heading", { level: 1 });
  const shownFirst = (await heading.count()) ? await heading.textContent() : null;
  answer();
  await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();
  // Whatever form appeared first is the one that stays: a click meant for it can't land on another.
  if (shownFirst !== null) expect(shownFirst).toBe("Create your account");
});

test("clicking outside the account menu closes it; clicking inside it doesn't", async ({ page }) => {
  await signUp(page);
  const menu = page.getByRole("menu");
  await page.getByRole("button", { name: "Account and settings" }).click();
  await expect(menu).toBeVisible();
  await menu.locator(".who").click();                                // inside: stays open
  await expect(menu).toBeVisible();
  await page.getByRole("main").click({ position: { x: 20, y: 300 } });  // outside: closes
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Account and settings" })).toHaveAttribute("aria-expanded", "false");
});
