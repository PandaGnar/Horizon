import { test, expect, type Browser } from "@playwright/test";
import fs from "node:fs";
import { addAction, check, row, signIn, signOut, signUp, syncButton, synced, syncNow } from "./helpers.ts";

async function twoDevices(browser: Browser) {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();
  const account = await signUp(a);
  await signIn(b, account);
  return { a, b, ctxA, ctxB, account, close: async () => { await ctxA.close(); await ctxB.close(); } };
}

test("an action added or completed on one device shows up on the other", async ({ browser }) => {
  const { a, b, close } = await twoDevices(browser);
  try {
    await addAction(a, "Buy milk");
    await synced(a);
    await syncNow(b);
    await expect(row(b, "Buy milk")).toBeVisible();

    await check(b, "Buy milk").click();
    await synced(b);
    await syncNow(a);
    await expect(row(a, "Buy milk")).toHaveCount(0); // completed elsewhere, so it leaves Remaining…
    await a.getByRole("group", { name: "Show" }).getByRole("button", { name: "All" }).click();
    await expect(check(a, "Buy milk")).toHaveAttribute("aria-checked", "true"); // …and is there, done, under All
  } finally {
    await close();
  }
});

test("edits made offline are kept and sent when the connection returns", async ({ browser }) => {
  const { a, b, ctxA, close } = await twoDevices(browser);
  try {
    await ctxA.setOffline(true);
    await expect(syncButton(a)).toHaveAccessibleName(/Offline/);
    await addAction(a, "Written on the train");
    await expect(syncButton(a)).toHaveAccessibleName(/Offline · 1 change saved here/);
    await ctxA.setOffline(false);
    await synced(a);
    await syncNow(b);
    await expect(row(b, "Written on the train")).toBeVisible();
  } finally {
    await close();
  }
});

test("a failed sync is shown, retried, and recovers", async ({ page }) => {
  await signUp(page);
  await page.route("**/api/sync", r => r.abort());
  await addAction(page, "Survives a bad connection");
  await expect(syncButton(page)).toHaveAttribute("data-sync-state", "error");
  await expect(syncButton(page)).toHaveAttribute("title", /Can't reach the sync server/);
  await page.unroute("**/api/sync");
  await syncNow(page);
  await expect(row(page, "Survives a bad connection")).toBeVisible();
});

test("edits survive a reload before they reach the server", async ({ page }) => {
  await signUp(page);
  await page.route("**/api/sync", r => r.abort());
  await addAction(page, "Saved on this device");
  await expect(syncButton(page)).toHaveAttribute("data-pending", "1");
  await page.reload();
  await expect(row(page, "Saved on this device")).toBeVisible();
  await expect(syncButton(page)).toHaveAttribute("data-pending", "1");
  await page.unroute("**/api/sync");
  await syncNow(page);
});

test("signing out sends unsynced edits first, and warns when it can't", async ({ browser }) => {
  const { a, b, close } = await twoDevices(browser);
  try {
    await a.route("**/api/sync", r => r.abort());
    await addAction(a, "Typed just before leaving");
    let warning = "";
    a.once("dialog", d => { warning = d.message(); d.dismiss(); });
    await signOut(a);
    await expect.poll(() => warning).toContain("1 change hasn't reached the server");
    await expect(a.getByRole("heading", { name: "Inbox" })).toBeVisible(); // dismissing keeps you signed in

    await a.unroute("**/api/sync");
    await signOut(a); // reachable again: it sends the edit and signs out without asking
    await expect(a.getByRole("heading", { name: "Create your account" })).toBeVisible();
    await syncNow(b);
    await expect(row(b, "Typed just before leaving")).toBeVisible();
  } finally {
    await close();
  }
});

test("when two devices rename the same action, both end up with the later name", async ({ browser }) => {
  const { a, b, close } = await twoDevices(browser);
  try {
    await addAction(a, "Draft the letter");
    await synced(a);
    await syncNow(b);

    await row(a, "Draft the letter").dblclick();
    await a.keyboard.press("ControlOrMeta+a");
    await a.keyboard.type("Draft from A");
    await a.getByRole("heading", { name: "Inbox" }).click(); // commit by leaving the field
    await synced(a);

    await row(b, "Draft the letter").dblclick();
    await b.keyboard.press("ControlOrMeta+a");
    await b.keyboard.type("Draft from B");
    await b.getByRole("heading", { name: "Inbox" }).click();
    await synced(b);

    await syncNow(a);
    await expect(row(a, "Draft from B")).toBeVisible();
    await expect(row(b, "Draft from B")).toBeVisible();
    await expect(row(a, "Draft from A")).toHaveCount(0);
  } finally {
    await close();
  }
});

test("an exported backup imports into another account and syncs there; other files are refused", async ({ browser }, testInfo) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const ctxC = await browser.newContext();
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();
  const c = await ctxC.newPage();
  const importFile = async (page: typeof a, file: string) => {
    await page.getByRole("button", { name: "Account and settings" }).click();
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("menuitem", { name: /Import backup/ }).click()]);
    await chooser.setFiles(file);
  };
  try {
    await signUp(a);
    await addAction(a, "Keep this safe @important");

    await a.getByRole("button", { name: "Account and settings" }).click();
    const [download] = await Promise.all([a.waitForEvent("download"), a.getByRole("menuitem", { name: /Export backup/ }).click()]);
    const file = testInfo.outputPath("backup.json");
    await download.saveAs(file);
    const backup = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(backup.app).toBe("horizon");
    expect(backup.records.map((r: { data: { title?: string } }) => r.data.title)).toContain("Keep this safe");

    const accountB = await signUp(b);
    const junk = testInfo.outputPath("notes.json");
    fs.writeFileSync(junk, JSON.stringify({ hello: "world" }));
    await importFile(b, junk);
    await expect(b.getByRole("status")).toContainText("That file isn't a Horizon backup.");

    b.once("dialog", d => d.accept());
    await importFile(b, file);
    await expect(b.getByRole("status")).toContainText("Imported 2 items");
    await expect(row(b, "Keep this safe")).toContainText("important");
    await synced(b);

    await signIn(c, accountB);
    await expect(row(c, "Keep this safe")).toContainText("important");
  } finally {
    await ctxA.close();
    await ctxB.close();
    await ctxC.close();
  }
});
