// Database snapshots. VACUUM INTO writes a consistent, compacted copy while the server keeps running.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { newEpoch, restrictDir } from "./app.mjs";

const NAME = /^horizon-(\d{8})-(\d{6})-(\d{3})\.db$/;
// A snapshot being written: `<name>.<pid>.tmp` (or `<name>.tmp`, from before the pid was added).
const TMP = /^horizon-\d{8}-\d{6}-\d{3}\.db(\.\d+)?\.tmp$/;
const STALE_TMP_MS = 3600_000;
const pad = (n, w = 2) => String(n).padStart(w, "0");

function stamp(d) {
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}-${pad(d.getUTCMilliseconds(), 3)}`;
}

/** Snapshots in `dir`, newest first. */
export function listBackups(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .map(name => {
      const m = NAME.exec(name);
      if (!m) return null;
      const [d, t, ms] = [m[1], m[2], m[3]];
      const time = Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +t.slice(0, 2), +t.slice(2, 4), +t.slice(4, 6), +ms);
      return { file: path.join(dir, name), time };
    })
    .filter(Boolean)
    .sort((a, b) => b.time - a.time);
}

/** Makes an existing snapshot folder owner-only (0700) on POSIX, unless it holds files that aren't snapshots. */
export function restrictBackupDir(dir) {
  if (process.platform !== "win32" && fs.existsSync(dir)) restrictDir(dir, name => NAME.test(name) || TMP.test(name));
}

/** Writes a snapshot and deletes all but the newest `keep` (always keeping the new one). Returns the snapshot path. */
export function backupDatabase(db, dir, { keep = 14, now = new Date() } = {}) {
  if (!Number.isInteger(keep) || keep < 1) throw new RangeError(`keep must be a whole number of at least 1, not ${keep}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  restrictBackupDir(dir);
  removeStaleTemps(dir);
  let when = now;
  let file = path.join(dir, `horizon-${stamp(when)}.db`);
  while (fs.existsSync(file)) { // two snapshots in the same millisecond
    when = new Date(when.getTime() + 1);
    file = path.join(dir, `horizon-${stamp(when)}.db`);
  }
  // Written under a name listBackups ignores, and renamed only once marked, so an unmarked copy never looks like a snapshot.
  // The pid keeps two processes (`backup` beside the server) off each other's file.
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    // VACUUM INTO fills an empty file and keeps its mode, so the copy is owner-only from the start.
    fs.closeSync(fs.openSync(tmp, "w", 0o600));
    db.exec(`VACUUM INTO '${tmp.replaceAll("'", "''")}'`);
    markSnapshot(tmp);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  // Rotation goes by the time in the name, which can be in the future if the clock was ahead; never drop `file`.
  for (const old of listBackups(dir).filter(b => b.file !== file).slice(keep - 1)) fs.rmSync(old.file, { force: true });
  return file;
}

// A restored snapshot must be told apart from the live database: it gets its own epoch, so clients' cursors
// from the live database are recognised as stale. It carries no sessions, so restoring it can't bring back a token
// that was signed out since; secure_delete overwrites them in the file instead of leaving them in free pages.
function markSnapshot(file) {
  const snap = new DatabaseSync(file);
  try {
    snap.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    newEpoch(snap);
    if (snap.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get())
      snap.exec("PRAGMA secure_delete = ON; DELETE FROM sessions");
  } finally {
    snap.close();
  }
}

/** Deletes snapshots-in-progress left for over an hour by a process that died mid-backup. */
function removeStaleTemps(dir) {
  for (const name of fs.readdirSync(dir)) {
    if (!TMP.test(name)) continue;
    const file = path.join(dir, name);
    try {
      if (Date.now() - fs.statSync(file).mtimeMs > STALE_TMP_MS) fs.rmSync(file, { force: true });
    } catch {} // gone already, or another process's to deal with
  }
}

/** Backs up only when the newest snapshot is `intervalMs` or more old. Returns the new path or null. */
export function backupIfDue(db, dir, { intervalMs = 24 * 3600_000, keep = 14, now = new Date() } = {}) {
  // A snapshot dated in the future (the clock was ahead) would otherwise hold off backups until that date.
  const newest = listBackups(dir).find(b => b.time <= now.getTime());
  if (newest && now.getTime() - newest.time < intervalMs) return null;
  return backupDatabase(db, dir, { keep, now });
}
