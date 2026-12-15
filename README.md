# Horizon

A web-based GTD task manager in the spirit of OmniFocus: inbox, projects (parallel, sequential, single actions), nested action groups, tags, defer and due dates, Forecast, Flagged and Review. Every row carries a two-week **track** showing when it becomes available and when it's due.

It's local-first. The app keeps a full copy of your data in the browser and works offline, then syncs to a small server you run yourself.

## Requirements

Node.js 22.18 or newer (uses the built-in `node:sqlite`, and the tests run TypeScript directly). The server has no dependencies.

## Run it

```bash
npm install
npm run dev        # app on http://localhost:5173, sync server on 127.0.0.1:4320
```

For everyday use, build once and let the server host the app too:

```bash
npm run build
npm start          # everything on http://127.0.0.1:4320
```

The first account created on a server becomes its owner, and sign-up then closes. Set `ALLOW_SIGNUP=1` to allow more accounts.

### Server settings (environment variables)

| Variable | Default | |
|---|---|---|
| `PORT` / `HOST` | `4320` / `127.0.0.1` | Use `HOST=0.0.0.0` to reach it from other devices. Put it behind HTTPS (e.g. Caddy or Tailscale) before exposing it beyond your network. |
| `DB_PATH` | `data/horizon.db` | |
| `ALLOW_SIGNUP` | off | `1` allows accounts beyond the first. |
| `BACKUP_DIR` | `data/backups` | |
| `BACKUP_KEEP` | `14` | Snapshots kept. |
| `BACKUP_INTERVAL_HOURS` | `24` | `0` turns scheduled backups off. |

An empty value means the default. Invalid values stop the server with an error naming the variable.

Settings for this machine can also go in a `.env.local` file at the project root (one `NAME=value` per line). `npm run dev` and `npm start` read it; variables already set in the environment win. It's not committed. For example, `PUBLIC_HOSTS=yourpc.your-tailnet.ts.net` lets the app be reached by its Tailscale name.

## Security

- **Sessions**
  - A session expires after 90 days unused, and after a year regardless.
  - **Change password** and **Sign out everywhere** (in the account menu and the command palette) end every other session.
  - Restoring a backup also signs every device out.
- **Login protection**
  - Failed logins are limited per email *and* per address, so a stranger can't lock you out from elsewhere.
  - Unknown emails take as long to reject as wrong passwords, so the timing doesn't reveal which emails have accounts.
  - Sign-ups are rate-limited per address.
- **Behind a reverse proxy:** set `TRUST_PROXY=1` so those limits see the real client address. Leave it off when clients connect directly.
- **Headers:** the server sends a strict content security policy, refuses to be embedded in other sites, and loads nothing from third parties (the font ships with the app).
- **Signing out:** this device's local copy of your tasks is deleted, once everything has reached the server.
- **File permissions:** on Linux and macOS, the database, its history file and the backups are readable only by the user running the server.

| Variable | Default | |
|---|---|---|
| `PUBLIC_HOSTS` | none | Comma-separated host names people use to reach the app, e.g. `tasks.example.com`. `localhost` and IP addresses always work. Requests for any other name get 421, which blocks DNS-rebinding attacks. **Set this when you put the server behind a domain name.** |
| `TRUST_PROXY` | off | `1` takes the client address from `X-Forwarded-For` (exactly one trusted proxy). |
| `SIGNUPS_PER_HOUR` | `30` | Per address, when sign-ups are open. Only raise it for testing. |
| `HISTORY_PATH` | your app-data folder | Where a second copy of the restore history lives, outside the data folder (see Backups). |

- **Clocks:** a device with a wrong clock is corrected using the server's time, and the sync status says so.
- **Items that couldn't sync:** if the server refuses an item (too large, say), it stays on that device. The account menu then lists it under **Items that couldn't sync**, with a Retry.

## Using Horizon from Claude (MCP)

`mcp/horizon-mcp.ts` is an MCP server that lets Claude (Desktop, Code, or any MCP client) read and change your tasks. It works like another device: it syncs with your Horizon server, so its changes show up everywhere, and yours show up in it. It has no dependencies; Node 22.18 or newer runs it directly.

1. In Horizon, open the account menu → **Connected apps…** → **Connect an app**. Copy the token; it's shown once. Each app gets its own token, which you can revoke there. It can read and change tasks, but not change your password, see or revoke other sign-ins, or create more tokens. Changing your password or **Sign out everywhere** also revokes every app.
2. Add the server to your MCP client, with the Horizon address (`http://127.0.0.1:4320` when it runs on this PC, or its Tailscale address) and the token:

   **Claude Desktop** (Settings → Developer → Edit Config, `claude_desktop_config.json`):

   ```json
   {
     "mcpServers": {
       "horizon": {
         "command": "node",
         "args": ["C:\\path\\to\\horizon\\mcp\\horizon-mcp.ts"],
         "env": { "HORIZON_URL": "http://127.0.0.1:4320", "HORIZON_TOKEN": "<token>" }
       }
     }
   }
   ```

   **Claude Code:**

   ```bash
   claude mcp add horizon -e HORIZON_URL=http://127.0.0.1:4320 -e HORIZON_TOKEN=<token> -- node "C:\path\to\horizon\mcp\horizon-mcp.ts"
   ```

Tools: `list_actions` (inbox, a project, available now, forecast, flagged, a tag, repeating), `search_actions`, `get_action`, `add_action` (quick-entry syntax, so `Call Dana @phone !fri ~weekly` works), `update_action`, `complete_action` (repeating actions move on), `reopen_action`, `skip_repeat`, `delete_action`, `list_projects`, `add_project`, `update_project`, `mark_reviewed`, `list_goals`, `get_goal`, `add_goal`, `update_goal` (rename, why, status, move, reorder), `mark_goal_reviewed`, `delete_goal`, `set_project_goal`, `list_tags`. Project listings show each project's goal. Listings show each action's short `[ref]`, which the other tools take as `id`.

Anything connected this way can read and change all of your tasks. Treat the token like a password, and revoke it when you stop using that app.

## Hosting on a Windows PC with Tailscale

This makes Horizon reachable from your own devices (phone, laptop) at `https://<pc-name>.<tailnet>.ts.net`, and from nowhere else. The server listens only on `127.0.0.1`; Tailscale provides the HTTPS address and decides who can reach it.

1. Install [Tailscale](https://tailscale.com/download) on this PC and on your other devices, signed in to the same account. In the Tailscale admin console's DNS page, turn on **MagicDNS** and **HTTPS certificates**.
2. Install once: `npm install`. The startup script deploys the app the first time it runs (see below).
3. Check the setup (changes nothing):

   ```bash
   powershell -ExecutionPolicy Bypass -File scripts\windows\horizon.ps1 -DryRun
   ```

4. Stop the dev server if it's running (`npm run dev` also uses `data\horizon.db`), then install the startup task and start it now:

   ```bash
   powershell -ExecutionPolicy Bypass -File scripts\windows\install-startup.ps1 -Now
   ```

It then starts in the background whenever you sign in to Windows, restarts the server if it stops, and logs to `data\logs\horizon.log`. Remove it with `install-startup.ps1 -Uninstall` (and `tailscale serve reset` to remove the address). To run it in a window instead, run `horizon.ps1` without `-DryRun`; `-NoTailscale` serves this PC only.

**What's live.** The server runs from `release\`, a copy of the built app and the server that only `npm run deploy` updates. Builds, tests and unfinished work in the project folder don't reach your devices until you deploy. `npm run deploy` builds, swaps `release\` over, and stops the running server so the startup script starts the new one about 5 seconds later (`--no-restart` leaves it running). `release\VERSION` says which commit is live. `.env.local` stays in the project folder.

Keep the PC awake (Settings → System → Power: sleep "Never" when plugged in), or it's unreachable while asleep.

## Backups

There are two kinds:

- **Server snapshots.** While running, the server snapshots its database every 24 hours into `data/backups/` and keeps the newest 14. Take one by hand with `npm run backup`. Snapshots are consistent even while the server is in use.
- **Personal export.** In the app, open the menu at the bottom of the sidebar and choose **Export backup** to download a JSON file of everything in your account. **Import backup** restores one. Items in the file replace the same items in your account; anything else is left alone.

### Restoring a server snapshot

1. Stop the server.
2. Copy the snapshot over the database, for example `copy data\backups\horizon-20261102-090000-000.db data\horizon.db`. Delete any leftover `horizon.db-wal` and `horizon.db-shm` files. **Keep `horizon.db.history`**: it's how the server recognises a restore.
3. Start the server.

Devices notice the restore on their next sync and upload anything they have that the restored copy is missing. Restoring also signs every device out.

This works for snapshots, plain file copies, restoring the same snapshot twice, and restoring the whole data folder at once. The server keeps a second copy of its history in your app-data folder (`HISTORY_PATH`) to catch that last case. One case it can't detect: restoring a full machine image, which rolls both copies back together.

Keep a copy of `data/backups` somewhere other than this machine (a synced folder or external drive) if the data matters.

## Tests

```bash
npm test           # unit and integration tests, server and client (about 10 s)
npm run typecheck  # npm test doesn't check types
npm run e2e        # Playwright: builds the app, runs it on a throwaway database, drives it in Chromium
```

Tests are grouped by what they cover: `server/test/{api,auth,http,sync,restore,backup}` and `client/test/{model,parse,sync,backup}`. `npm test` finds every test file in them. See [TESTING.md](TESTING.md) for what the tests do and don't confirm.

The end-to-end tests cover:
- sign-in, sign-out and server errors
- quick entry, keyboard outlining, and the new-project and view hotkeys
- sequential and on-hold projects, Forecast and inspector dates, Review, and tag views
- the phone layout
- two browsers syncing, including offline edits, failed syncs, conflicting renames, reloads before sync, and sign-out with unsynced edits
- two tabs offline at once, each keeping its unsent edit in IndexedDB
- backup export and import

Date-dependent tests run on a fixed clock. The first time, install the browser with `npx playwright install chromium`.

## Showing actions

Lists switch between **Available** (can be done now), **Recent** (available, plus anything checked off in the last 7 days), **Remaining** (not done yet) and **All**. Actions you check off stay in view until you leave the screen.

## Keyboard

`N` new action (right after the selected one, at its level; with nothing selected, quick entry) · `P` new project (with an action selected: a searchable list of projects to move it to) · `G` new goal (a sub-goal on a top-level goal's page) · `1`–`6` Inbox, Forecast, Flagged, Review, Repeating, Goals · `Ctrl/⌘K` command palette · `↑`/`↓` (or `J`/`K`) move selection · `Space` complete · `Enter` (or `E`) edit title (Enter saves it; Enter again adds the next action below) · `T` add or remove tags · `D` set the due date · `R` set the repeat (`D` and `R` go to the field in the details panel; `Esc` there returns to the list) · `F` flag · `C` ask Claude to handle it (see below) · `Delete` delete (with undo) · `Esc` deselect. Drag projects in the sidebar to reorder them, or onto a folder to move them into it.

Outlining: `Tab`/`Shift+Tab` indent/outdent · `←` (or `H`) collapses a group, or goes to the group an action is in · `→` (or `L`) expands a group, or goes to its first action · `Shift+←`/`Shift+→` collapse/expand every group · `Alt+↑`/`Alt+↓` (or `Alt+K`/`Alt+J`) reorder within the group; on a Mac, Alt is `⌥ Option`. Indent and reorder skip actions the current filter hides.

Quick entry: `Call Dana @phone !fri ^wed * #kitchen` sets a tag, due date, defer date, flag and project in one line. Add a repeat with `~daily`, `~weekly`, `~monthly`, `~weekdays`, `~mon,thu` or `~2w`; `~+3d` brings it back 3 days after it's done.

## Asking Claude to handle an action

Press `C` on an action (or **Ask Claude** in its details, or the command palette) to start a Claude chat that tries to get it done. Horizon's server starts Claude Code on the computer it runs on, in the background with Remote Control, and gives it the action's title, note, project and goal. The chat's claude.ai link is saved on the action, so **Open chat** in its details works from every device. You can follow and reply to the chat there, on your phone, or in the Claude app.

It's off until you turn it on, in `.env.local` next to the project:

```
CLAUDE_CHATS_FOR=you@example.com
```

- `CLAUDE_CHATS_FOR` is the one Horizon account allowed to start chats. Other accounts and connected apps (MCP tokens) can't, since each chat runs as this computer's user with your Claude Code settings.
- `CLAUDE_BIN` is the Claude Code command, `claude` by default.
- `CLAUDE_CHATS_DIR` is the folder chats start in, the project folder by default. Claude Code must already trust that folder: run `claude` there once.
- Restart the server after changing these.

The chat runs on this computer, so it stops if the computer sleeps or shuts down. If Horizon's tools (MCP) are set up in Claude Code, the chat can also complete the action or add to its note.

## Goals

Goals are what your projects are for: "Get healthier", with "Run a half marathon" under it. Each goal has a name and a **why**, which is worth writing down. Goals nest two levels: a goal and its sub-goals.

- **Projects serve goals.** A project serves at most one, set in its details panel or with the **+** by Projects on the goal's page, which searches your projects or creates a new one. Its actions serve the goal through it. Projects don't need a goal; **No goal** in the sidebar lists the active ones that have none, which helps during review.
- **Stalled goals are marked.** A goal is fine as long as one of its active projects has something to do next and something under it was done in the last 30 days (completed repeats count). Otherwise it's *stalled*: an amber dot in the sidebar, and a label saying why (no active project, nothing to do next, or nothing done in 30 days). A goal with sub-goals isn't stalled while any of them is moving. Someday, achieved and dropped goals show their status.
- **Review.** Goals come up in Review every 30 days, above the projects. Sub-goals of a someday, achieved or dropped goal are set aside with it: they don't come up, and aren't marked stalled.
- **Order.** Drag a goal up or down among its siblings in the sidebar or on the Goals page, or press `Alt`+`↑`/`↓` on its page (`⌥` on a Mac). A sub-goal stays under its parent.
- **Deleting** a goal deletes its sub-goals; their projects stay, with no goal (Undo links them again).

The **Goals** page (`6`) shows every goal and where it stands. A goal's page shows its why, status, sub-goals, and its projects with each one's next action. Its review date and **Mark reviewed** sit top right; the button is coloured only when a review is due.

## Repeating actions

An action can repeat **on a schedule** (every 2 weeks on Mon and Thu; monthly on the 30th or on the last Friday) or **again after it's done** (3 days after you finish it). Either can be limited to certain weekdays, which moves a date forward to the next allowed day.

A repeating action is one item: completing it moves its dates to the next time and logs the completion, so it never piles up copies. If a schedule was late, the dates it passed are logged as missed. **Skip this one** in the details panel moves it on without counting it as done.

The **Repeating** page (key `5`) lists every repeating action with its rule, when it was last done, and its last eight dates (done, skipped or missed). The sidebar counts the ones that are late.

## Manual testing

The `horizon-test` launch configuration runs against a separate database (`data/test/`, see `scripts/test.env`) with a throwaway account in `scripts/test-account.json`, so your real data is never touched.
