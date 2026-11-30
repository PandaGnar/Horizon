import { test, expect } from "@playwright/test";
import { addAction, row, signIn, signUp, syncButton, synced, syncNow } from "./helpers.ts";

// Two tabs of one browser share its IndexedDB copy. Each saves into it by merging with what's stored (idb.ts), so
// neither tab's unsent edits are dropped from the "still to upload" list by the other's save. Only real IndexedDB
// exercises that code; the unit tests cover mergeSave with in-memory storage.
test("two tabs offline each keep their unsent edit, and both reach the server after a reload", async ({ browser }) => {
  const ctx = await browser.newContext();
  const other = await browser.newContext();
  try {
    const one = await ctx.newPage();
    const account = await signUp(one);
    const two = await ctx.newPage();
    await two.goto("/"); // the same browser: signed in already
    await expect(two.getByRole("heading", { name: "Inbox" })).toBeVisible();
    await synced(two);

    await ctx.setOffline(true);
    await expect(syncButton(one)).toHaveAccessibleName(/Offline/);
    await expect(syncButton(two)).toHaveAccessibleName(/Offline/);
    await addAction(one, "Written in tab one");
    await expect(syncButton(one)).toHaveAccessibleName(/1 change saved here/);
    await addAction(two, "Written in tab two");
    await expect(syncButton(two)).toHaveAccessibleName(/1 change saved here/);

    // Close both while still offline, so nothing is sent from memory: what's uploaded next comes from IndexedDB.
    await one.close();
    await two.close();
    await ctx.setOffline(false);

    const reopened = await ctx.newPage();
    await reopened.goto("/");
    await expect(row(reopened, "Written in tab one")).toBeVisible();
    await expect(row(reopened, "Written in tab two")).toBeVisible();
    await synced(reopened);

    const device = await other.newPage();
    await signIn(device, account);
    await syncNow(device);
    await expect(row(device, "Written in tab one")).toBeVisible();
    await expect(row(device, "Written in tab two")).toBeVisible();
  } finally {
    await ctx.close();
    await other.close();
  }
});
