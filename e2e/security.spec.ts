// Security: browser-level hardening of the Horizon web client.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect } from "@playwright/test";
import { addAction, signOut, signUp, synced } from "./helpers.ts";

// SEVERITY: LOW (clickjacking).
// Attack: a malicious website the user visits frames the app (it's signed in through localStorage, so the frame
// shows the user's real outline) under a transparent overlay and lures clicks or key presses onto it: the Delete
// key, "Mark reviewed", Sign out, or the Import backup flow.
// Impact: actions performed as the user without their knowledge; mostly reversible, hence low.
// Intended: the server sends `Content-Security-Policy: frame-ancestors 'none'` (and/or `X-Frame-Options: DENY`)
// with the app's HTML, so a cross-origin frame renders nothing.
test("the app can't be framed by another site", async ({ page, baseURL }) => {
  const evil = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><title>evil</title><iframe id="victim" src="${baseURL}/" width="1000" height="700"></iframe>`);
  });
  await new Promise<void>(resolve => evil.listen(0, "127.0.0.1", resolve));
  try {
    const port = (evil.address() as AddressInfo).port;
    const refused = page.waitForEvent("console", { predicate: m => /frame-ancestors/.test(m.text()), timeout: 10_000 });
    await page.goto(`http://localhost:${port}/`, { waitUntil: "load" }); // a different origin from 127.0.0.1:4399
    // Chromium reports the blocked frame; if it were allowed, this would time out and the test would fail.
    await refused;
    const framed = page.frameLocator("#victim").getByRole("heading", { name: /Create your account|Sign in|Inbox/ });
    await expect(framed).toHaveCount(0);
  } finally {
    await new Promise(resolve => evil.close(resolve));
  }
});

// HARDENING (defence in depth for any future XSS).
// Attack: none today (React escapes every user string and there are no HTML/URL sinks), but the session token lives
// in localStorage, so any script injection would mean full account takeover and silent exfiltration of all tasks.
// Intended: the HTML is served with a Content-Security-Policy restricting scripts to 'self' and connections to
// 'self' (connect-src), so injected script can't load or send data elsewhere.
test("the app is served with a Content-Security-Policy", async ({ request }) => {
  const res = await request.get("/");
  const csp = res.headers()["content-security-policy"] ?? "";
  expect(csp).toContain("script-src");
  expect(csp).toContain("connect-src");
});

// HARDENING (privacy).
// Attack: none needed. index.html loads Schibsted Grotesk from fonts.googleapis.com / fonts.gstatic.com on every
// page load, so Google learns the user's IP address, the time they use the app, and (through Referer/Origin) that
// they run Horizon; a self-hosted app otherwise talks only to its own server.
// Intended: self-host the font (bundle the woff2 with Vite) so the app makes no third-party requests.
test("the app makes no third-party requests", async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const thirdParty: string[] = [];
  await page.route(url => !url.href.startsWith(origin) && /^https?:/.test(url.protocol), route => {
    thirdParty.push(route.request().url());
    return route.abort(); // never actually leave the machine
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();
  expect(thirdParty).toEqual([]);
});

// HARDENING (shared or borrowed computers).
// Attack: someone using the same browser profile after the owner signs out opens DevTools (or any script on the
// origin) and reads IndexedDB "horizon-<userId>": every action, note and project stays there in plain text after
// sign-out, even when everything had already synced.
// Impact: disclosure of the whole task database to the next user of the browser.
// Intended: when sign-out completes with nothing pending, the app deletes that user's IndexedDB database (the
// "unsynced edits stay on this device" case can keep it, as the sign-out warning already says).
test("signing out with everything synced removes this account's local copy", async ({ page }) => {
  await signUp(page);
  await addAction(page, "Private: call the oncologist");
  await synced(page);
  const userId = await page.evaluate(() => JSON.parse(localStorage.getItem("horizon-session")!).user.id as string);
  await signOut(page);
  await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();
  const names = await page.evaluate(async () => (await indexedDB.databases()).map(d => d.name));
  expect(names).not.toContain(`horizon-${userId}`);
});
