import { expect, type Page } from "@playwright/test";

export interface Account { email: string; password: string }

/** Wednesday Nov 4 2026, noon in the configured timezone (America/Los_Angeles). */
export const WEDNESDAY = new Date("2026-11-04T12:00:00-08:00");

export function newAccount(): Account {
  return { email: `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@horizon.test`, password: "e2e-password-123" };
}

export async function signUp(page: Page, account = newAccount()): Promise<Account> {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Password").fill(account.password);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  return account;
}

/** The e2e server allows sign-ups, so the form opens in sign-up mode; "Sign in" switches it. */
export async function signIn(page: Page, account: Account) {
  if (!page.url().startsWith("http")) await page.goto("/");
  await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Password").fill(account.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
}

export async function signOut(page: Page) {
  await page.getByRole("button", { name: "Account and settings" }).click();
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
}

/** Types into quick entry and presses Enter. */
export async function addAction(page: Page, text: string) {
  const input = page.getByLabel("New action");
  await input.fill(text);
  await input.press("Enter");
  await expect(input).toHaveValue("");
}

export const outline = (page: Page) => page.getByRole("treegrid").getByRole("row");
export const row = (page: Page, title: string) => outline(page).filter({ hasText: title });
export const check = (page: Page, title: string) => page.getByRole("checkbox", { name: `Complete ${title}` });
export const nav = (page: Page, name: RegExp) => page.getByRole("navigation", { name: "Perspectives" }).getByRole("button", { name });
export const syncButton = (page: Page) => page.getByRole("button", { name: /^Sync now/ });

/** Waits until this device has synced and has nothing left to upload. */
export async function synced(page: Page) {
  const btn = syncButton(page);
  await expect(btn).toHaveAttribute("data-pending", "0", { timeout: 10_000 });
  await expect(btn).toHaveAttribute("data-sync-state", "idle");
  await expect(btn).toHaveAccessibleName(/Synced/);
}

/** Pulls from the server now. */
export async function syncNow(page: Page) {
  await syncButton(page).click();
  await synced(page);
}

/** Leaves any text field so the outliner's keyboard shortcuts apply. */
export async function blurFields(page: Page) {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

export async function newProject(page: Page, name: string) {
  await page.getByRole("navigation", { name: "Perspectives" }).getByRole("button", { name: "New project", exact: true }).click();
  await page.keyboard.type(name); // the new project's name field starts focused and selected
  await page.keyboard.press("Enter");
  await expect(nav(page, new RegExp(`^${name}`))).toBeVisible();
}
