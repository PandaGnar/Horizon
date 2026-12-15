# What the tests confirm, and what they don't

As of Nov 30, 2026: 596 unit/integration tests (591 pass, 5 skipped on Windows) and 82 end-to-end tests (all pass, including under full parallel load). The unit tests also pass in random order (`--test-randomize`, several seeds).

```bash
npm test          # unit + integration (server and client), about 10 s
npm run e2e       # Playwright in Chromium against a production build
npm run typecheck
```

## How the suite was built

The suite was built in four steps:
1. Tests were written first for each area, then hardened through four adversarial rounds: two rounds of "crackers" trying to break correctness, a security attack, and a re-attack on the new defences.
2. Every finding became a test, shown failing before it was fixed. The tests now live in folders by what they cover (below), not by the round that found them.
3. Independent reviewers checked each batch of fixes.
4. Auditors broke the code on purpose (mutation testing: about 260 mutants) to make sure tests catch what their names claim. This audit covered the suite as it stood after the first fix round; later tests were proven red-first instead.

| Folder | Covers | Tests |
|---|---|---|
| `server/test/api` | The API end to end; record validation, sessions, password change, request checks, headers | 53 |
| `server/test/auth` | Login and sign-up throttles, timing, revocation (including requests in flight), app tokens | 43 |
| `server/test/http` | Body limits, malformed requests, Host/Origin checks, static files, crashes, memory | 36 |
| `server/test/sync` | Sync validation: timestamps, sizes, type changes, goal records | 15 |
| `server/test/restore` | Restore detection, epochs, cursors, history copies | 22 |
| `server/test/backup` | Snapshots, rotation, the CLI, opening and migrating the database, file modes | 23 |
| `server/test/claude` | Starting a Claude chat for an action: the link comes back, only the set-up account may, CLI errors (with a stand-in `claude`) | 8 |
| `client/test/model` | GTD rules, ordering, outline edits and keyboard outlining, repeating actions (yearly ones always on their date), goals, damaged or hostile data, filters, Claude chat links, project order | 190 |
| `client/test/parse` | Date words, dates typed into date fields (+1 day, Nov 13), quick entry (including repeats), palette matching | 64 |
| `client/test/sync` | The sync store: devices, tabs, clocks, refusals, bisect, lifecycle; the fake-vs-real contract, upgrading past unknown record types | 96 |
| `client/test/backup` | JSON export and import | 29 |
| `mcp/test` | The MCP server: every tool against a real server, and the stdio protocol as a client runs it | 17 |
| `e2e` | Chromium against a production build | 82 |

Five tests are skipped on Windows (POSIX file modes). `npm test` picks up every `*.test.mjs` under `server/test` and `*.test.ts` under `client/test`, so a new file can't be left out by accident.

Client tests that need to control the server's answers use one shared in-process fake (`client/test/support/fake-server.ts`). `client/test/sync/contract.test.ts` runs the same protocol scenarios against it and the real server: last write wins and the winner is echoed, ties go by device id, retries aren't echoed, paging, epoch and cursor resets, type-change refusal, the 30-day limit, the server's clock and 401 after revocation. A test that fails can't hang the run: servers are closed (connections included) when a test or file ends, and each test has a 30-second limit.

## Confirmed

**GTD rules**
- Sequential and parallel projects and groups, on-hold and dropped projects.
- Defer and due inheritance and urgency states; a group whose actions are all done counts as one action.
- Flags and tags pass down from groups and projects.
- Review intervals; Forecast, Flagged and tag views, including their counts.

**Goals**
- The two-level tree, with goals nested too deep, under a missing goal, under themselves or in a cycle shown at the top (store untouched, independent of reading order); a project's link to a deleted goal reads as no goal; damaged goal data normalised.
- Moving or stalled, with each reason; recency from completions and completed repeats; a parent moving through an active sub-goal; someday, achieved and dropped never stalled.
- Nesting rules when moving goals; linking and unlinking projects; deleting a goal takes its sub-goals but not its projects, and undo relinks them; goals due for review.
- The server stores goal records and refuses changing a record between goal and another type.
- In the browser: G and the goal page (why, sub-goal, linking a project, next action), the Goals page states, No goal and linking from it, Review after a month, deleting with undo.

**Repeating actions**
- Schedules: every N days, weeks (on chosen weekdays), months (same date, or same weekday such as "2nd Tue" or "last Fri") and years. Month ends and Feb 29 clamp without drifting, because every date is counted from the series' start.
- "Only on" days move a date forward to an allowed weekday; after-completion repeats count from the day it's done.
- Completing moves both dates by the same amount (keeping their gap and times) and logs it; a late schedule logs the dates it passed as missed and lands on the next one still to come; the log keeps the latest 30.
- Skip, stop, changing the rule (history kept), moving the due date by hand (the series follows), groups not repeating, and damaged rules from other versions.
- In the browser: quick entry `~` tokens, completing with Undo, the inspector editor, the Repeating page with its history, and a repeat syncing to a second device.

**Outline editing**
- Insert-after, renumbering when gaps run out, indent and outdent, moves (including equal positions), moving between projects, delete and undo.
- Every edit writes exactly what the screen shows, and nothing it doesn't need to.

**Damaged or hostile data**
- Orphans, parent cycles and IDs that look like internal keys are repaired for display without losing anything.
- Malformed records are normalised. A 12,000-deep chain doesn't overflow the stack.

**Parsing**
- Date words, impossible dates (Feb 30, month 13) and month-end clamping.
- Quick-entry tokens and command-palette ranking.

**Sync**
- Two devices converge, including edits with exactly the same timestamp (the tests check the stamps really are equal), a device whose clock is behind the stamp it replaces even after correction, and edits made while a sync is in flight.
- Offline edits are kept and sent later, and survive restarts.
- Clock skew is corrected using the server's time (tested against the real server).
- One bad record can't stall sync; it's set aside where you can see it.
- Two tabs don't lose each other's pending edits: the merge logic is unit-tested with in-memory storage, and an E2E test runs two offline tabs against real IndexedDB in Chromium (it fails if `idb.ts` overwrites the list of unsent edits instead of merging it).
- Each account's data is invisible to every other account.

**Restores**
- Detected for snapshots, plain file copies, the same snapshot restored twice, the whole data folder, and changes that only touched sessions or passwords.
- Devices re-upload whatever the restore lost.

**Backups**
- Snapshots are atomic and exclude sessions; rotation and scheduling hold up even with a wrong clock; the CLI validates its settings.
- JSON export and import round-trip, keep fields from newer versions, and refuse or skip hostile files.

**Security**
- No request can crash the server.
- Sessions expire and can be revoked, including requests already in flight.
- Login throttling (per address, per email, IPv6 /64), with timing that doesn't reveal accounts; sign-up limits.
- Bad request bodies are refused (400, 413, 415). Requests for unknown host names get 421 (DNS rebinding), and a mismatched Origin gets 403.
- Security headers and CSP; path-traversal attempts, including Windows-specific ones.
- No third-party requests; local data is cleared on sign-out.
- App tokens (for the MCP server): shown once, listed and revocable, only for their own account; they can sync but not manage the account (password, sign-out everywhere, other tokens), and a password change or sign-out everywhere ends them.

**MCP server**
- Each tool against a real server, checked from a second device: quick-entry adds, outlines with nested actions, completing (repeats move on), reopening, updates (tags, dates in words, project, repeat), search, projects, deletes.
- Bad arguments are tool errors with nothing written; a revoked token says how to reconnect.
- The protocol as a client runs it: handshake and version negotiation, tool list, calls, unknown methods and tools, malformed input, nothing but JSON-RPC on stdout, a missing token.

**In the browser**
- Sign-in, quick entry, keyboard outlining, hotkeys for new projects and switching views, the palette, Forecast, Review, tags, project status and the phone layout.
- Offline use, failed syncs and conflicting renames; changing the password and signing out everywhere; export and import.

## Not confirmed

- **File permissions on Linux/macOS.** Five tests check that the database and backups are private (0600/0700). They're written but have only ever been skipped, because this was all run on Windows.
- **Real MCP clients.** The MCP server is tested with a client written for the tests, not with Claude Desktop or Claude Code themselves.
- **Other browsers.** E2E runs in Chromium only, so Safari and Firefox (including their IndexedDB quirks) are untested. The phone layout is checked at one viewport size, not on real devices.
- **IndexedDB storage (`idb.ts`) beyond two tabs' unsent edits.** Node has no IndexedDB, so `idb.ts` has no unit tests. One E2E test covers two tabs merging their unsent edits; record merging between tabs, blocked deletes on sign-out and the fallback to memory storage were only checked by hand once.
- **Automatic sync scheduling.** Tests call `sync()` themselves (`autoSync: false`) apart from a few backoff checks. When the app syncs on its own (after edits, on a timer, when the connection returns) is only seen indirectly in E2E.
- **Scheduled backups inside a running server.** `backupIfDue` is tested on its own, and the `backup` command is run as a process, but no test waits for a running server to take its scheduled snapshot.
- **Types.** `npm test` runs TypeScript without checking types; run `npm run typecheck` as well.
- **Real deployment.** Reverse proxies (nginx, Caddy), HTTPS and remote access are only simulated through headers. `PUBLIC_HOSTS` and `TRUST_PROXY` haven't been tried behind a real proxy.
- **Scale and endurance.** Building the model is checked to grow about linearly (2,000 vs 16,000 actions), not against a time limit. There is no load test of the server, no test of many concurrent users, and no long-running test.
- **Visuals and accessibility.** There are no screenshot-comparison tests and no automated accessibility audit. Roles and labels are only checked as a side effect of how the tests find elements.
- **Mutation strength of the newest tests.** The mutation audit covered the suite after the first fix round. Tests added since were each shown failing before their fix, but haven't been mutation-audited.

## Known limits (by design)

- **Repeats completed on two devices while offline.** The series moves on once (the later edit wins) and only that device's log entry is kept.
- **Last-write-wins per record.** Two devices editing different fields of the same action at the same moment keep only the later edit.
- **Whole-machine restore.** It rolls back both history copies together, so it can't be detected.
- **What a restore brings back.** It restores the password as it was in the copy, though all sessions are signed out.
- **Owner lockout.** 50 failed logins for your email from anywhere lock that email for 15 minutes. Your existing sessions keep working.
- **Clock correction and reload.** If a device with a clock more than 30 days fast reloads before its first sync, an unsent edit can be re-stamped without the "newer than what it replaced" guarantee.
