// Re-test: what "Sign out everywhere" leaves on the other devices.
import { test, expect } from "@playwright/test";
import { addAction, signIn, signUp, synced, syncButton } from "./helpers.ts";

// Severity: LOW-MEDIUM (privacy on shared or lost devices).
// Attack: the owner left Horizon signed in on a shared or borrowed computer (B) and, from home (A), uses
// "Sign out everywhere" to cut it off, the very case the feature exists for. B's next sync gets 401 and the app
// returns to the sign-in screen through onAuthLost, which never calls clearLocal(); only the clean, local sign-out
// path deletes the account's IndexedDB.
// Impact: the next person at B sees a sign-in screen but can read every action and note from IndexedDB
// "horizon-<userId>" in DevTools, although B had nothing unsynced and the owner believes it was cut off.
// Intended: a session ended by the server, with nothing pending on this device, deletes the local copy too (keep it
// only when there are unsynced or refused edits, as the manual sign-out already does).
test("a device signed out by 'Sign out everywhere' doesn't keep the account's data", async ({ browser }) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  try {
    const a = await ctxA.newPage();
    const b = await ctxB.newPage();
    const account = await signUp(a);
    await signIn(b, account);
    await addAction(b, "Private: salary negotiation notes");
    await synced(b);
    const userId = await b.evaluate(() => JSON.parse(localStorage.getItem("horizon-session")!).user.id as string);

    a.on("dialog", d => d.accept());
    await a.getByRole("button", { name: "Account and settings" }).click();
    await a.getByRole("menuitem", { name: "Sign out everywhere" }).click();
    await expect(a.getByRole("heading", { name: "Create your account" })).toBeVisible();

    await syncButton(b).click(); // B's next sync (on a timer or focus in real use)
    await expect(b.getByRole("heading", { name: "Create your account" })).toBeVisible();
    await expect.poll(async () => b.evaluate(async () => (await indexedDB.databases()).map(d => d.name)), { timeout: 5000 })
      .not.toContain(`horizon-${userId}`);
  } finally {
    await ctxA.close();
    await ctxB.close();
  }
});
