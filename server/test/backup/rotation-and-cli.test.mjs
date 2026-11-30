import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../../app.mjs";
import { backupDatabase, listBackups } from "../../backup.mjs";

const serverEntry = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "server.mjs");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "horizon-counter-"));

function seedDb(dir) {
  const db = openDatabase(path.join(dir, "horizon.db"));
  db.exec("INSERT INTO users (id, email, pw_hash, created_at) VALUES ('u', 'a@example.com', 'x', 1)");
  return db;
}

// Intended: backupDatabase returns the path of a snapshot that exists, and rotation never deletes the
// snapshot it just wrote. Was: rotation sorts by the timestamp in the file name, so if the clock has
// gone backwards (e.g. NTP correction after the clock ran ahead), the `keep` "newest" are the future-dated
// files and the fresh snapshot was deleted immediately, while the function still returned its (now missing) path.
test("rotation never deletes the snapshot it just wrote, even after the clock went backwards", () => {
  const dir = tmp();
  const db = seedDb(dir);
  try {
    const backups = path.join(dir, "backups");
    for (let i = 0; i < 3; i++) backupDatabase(db, backups, { keep: 3, now: new Date(Date.UTC(2027, 0, 1 + i)) });
    const fresh = backupDatabase(db, backups, { keep: 3, now: new Date(Date.UTC(2026, 10, 2)) });
    assert.ok(fs.existsSync(fresh), "the returned snapshot path should exist");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Intended: a non-numeric BACKUP_KEEP (operator typo) must not wipe out the backup directory.
// Was: Number("two-weeks") is NaN, listBackups(dir).slice(NaN) is the whole list, so the `backup`
// command deleted every existing snapshot including the one it just made, then printed "Backed up to <file>".
test("`backup` with a non-numeric BACKUP_KEEP refuses to run and deletes nothing", () => {
  const dir = tmp();
  const db = seedDb(dir);
  const backups = path.join(dir, "backups");
  for (let i = 0; i < 3; i++) backupDatabase(db, backups, { now: new Date(Date.UTC(2026, 9, 1 + i)) });
  db.close();
  try {
    const r = spawnSync(process.execPath, [serverEntry, "backup"], {
      env: { ...process.env, DB_PATH: path.join(dir, "horizon.db"), BACKUP_DIR: backups, BACKUP_KEEP: "two-weeks" },
      encoding: "utf8",
    });
    assert.notEqual(r.status, 0, `backup should fail; stdout: ${r.stdout}`);
    assert.match(r.stderr, /BACKUP_KEEP/);
    assert.equal(listBackups(backups).length, 3, "no snapshot written or deleted");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Intended: `server.mjs backup` with a DB_PATH that doesn't exist (typo, wrong cwd) fails loudly and
// touches nothing. Was: openDatabase created an empty database at that path, snapshotted it, reported
// success and rotated, so each mistaken run pushed a real backup out of the rotation in favour of an
// empty one.
test("`backup` refuses to snapshot a database file that does not exist", () => {
  const dir = tmp();
  try {
    const dbPath = path.join(dir, "typo", "horizon.db");
    const backups = path.join(dir, "backups");
    const r = spawnSync(process.execPath, [serverEntry, "backup"], {
      env: { ...process.env, DB_PATH: dbPath, BACKUP_DIR: backups, BACKUP_KEEP: "14" },
      encoding: "utf8",
    });
    assert.notEqual(r.status, 0, `backup should fail; stdout: ${r.stdout}`);
    assert.equal(fs.existsSync(dbPath), false, "no database should be created by a backup");
    assert.equal(listBackups(backups).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
