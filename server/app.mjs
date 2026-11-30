// Horizon sync server: accounts, sessions, and last-write-wins record sync on SQLite.
// No dependencies beyond Node 22.5+ (node:sqlite).
//
// API. A request whose Host (or, behind a trusted proxy, X-Forwarded-Host) isn't localhost, *.localhost, an IP
// literal or one of `publicHosts` is refused (421): that is what stops DNS rebinding. Every POST but /api/logout needs
// Content-Type: application/json (else 415), and one from another site is refused (403). Routes past signup/login
// need `Authorization: Bearer <token>` (else 401), checked again before anything is written.
//   GET  /api/health, /api/config                 no session needed
//   POST /api/signup, /api/login {email, password} → {token, user}; failed logins are throttled (429)
//   GET  /api/me                                   → {user, claudeChats}: whether this sign-in may start Claude chats
//   POST /api/claude-chat {title, note?, project?, goal?} → {url, session}: starts Claude Code on this computer for that
//                                                  action (claude-chats.mjs); only the CLAUDE_CHATS_FOR account
//   POST /api/logout                               ends this session; any body and Content-Type
//   POST /api/logout-all                           ends every session of this user, this one included → {ok: true}
//   POST /api/password {current, next}             checks `current` (a wrong one is a 401 and counts toward the
//                                                  login throttle), sets `next` (same rules as sign-up), ends every
//                                                  session of this user → {token, user}, a fresh session
//   GET  /api/apps                                 → {apps: [{id, name, createdAt, lastUsed}]}: this user's app tokens
//   POST /api/apps {name}                          → {app, token}: a named sign-in for a tool (the MCP server); the
//                                                  token is only ever shown here. At most 20 per user.
//   POST /api/apps/revoke {id}                     ends that app's session → {ok: true}; 404 if it isn't this user's
//   An app token can only use /api/me, /api/sync and /api/logout; anything else is a 403.
//   POST /api/sync {epoch?, cursor, changes}       → {epoch, cursor, more, reset, now, changes}. `changes` holds what
//                                                  changed after `cursor`, plus the stored record for each sent change
//                                                  that lost (wherever its seq), so the client converges. A change
//                                                  that would change a live record's type is refused (400).
// Sessions end after 90 days unused or a year after sign-in, whichever comes first.
import http from "node:http";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { claudeChats } from "./claude-chats.mjs";

const DAY = 86_400_000;
const MAX_BODY = 8 * 1024 * 1024;
const MAX_DATA = 1024 * 1024; // one change's data, JSON-encoded
const PAGE_BYTES = 4 * 1024 * 1024; // a sync reply stops adding records about here
const MAX_AHEAD = 30 * DAY; // how far past the server's clock an updatedAt may be
const SESSION_IDLE = 90 * DAY;
const SESSION_LIFETIME = 365 * DAY;
const THROTTLE_WINDOW = 15 * 60_000;
const LINGER_MS = 1000;
const TYPES = new Set(["task", "project", "folder", "tag", "goal"]);
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".woff2": "font/woff2", ".woff": "font/woff" };
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; " +
  "frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
const POSIX = process.platform !== "win32";

export function openDatabase(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  // Created owner-only before SQLite opens it; SQLite gives the -wal and -shm files the database's mode.
  if (POSIX) {
    fs.closeSync(fs.openSync(dbPath, "a", 0o600));
    // An older release may have left them readable by others.
    for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}.history`]) restrictFile(file);
    restrictDir(path.dirname(dbPath), name => name.startsWith(path.basename(dbPath)), new Set(["backups"]));
  }
  const db = new DatabaseSync(dbPath);
  try {
    setUp(db);
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}

// Writes only what is missing, so opening a database that another process is writing to (`backup` beside the
// running server) doesn't need the write lock; busy_timeout covers the first open of an older database.
function setUp(db) {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, pw_hash TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL, last_used INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS records (
      user_id TEXT NOT NULL, id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, seq INTEGER NOT NULL,
      PRIMARY KEY (user_id, id)
    );
    CREATE INDEX IF NOT EXISTS records_by_seq ON records (user_id, seq);
    CREATE TABLE IF NOT EXISTS counters (user_id TEXT PRIMARY KEY, seq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  // App tokens (named sign-ins for tools). Added later; null on browser sessions.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'app_id'").get())
    db.exec("ALTER TABLE sessions ADD COLUMN app_id TEXT; ALTER TABLE sessions ADD COLUMN app_name TEXT");
  // Writer's device id, the tiebreak for equal timestamps. Added after the first release.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('records') WHERE name = 'device'").get())
    db.exec("ALTER TABLE records ADD COLUMN device TEXT NOT NULL DEFAULT ''");
  if (!db.prepare("SELECT 1 FROM meta WHERE key = 'epoch'").get()) newEpoch(db);
  // Added after `writes` (the record count) was what .history compared; starts there so an old history still compares.
  if (!db.prepare("SELECT 1 FROM meta WHERE key = 'generation'").get())
    db.prepare("INSERT INTO meta (key, value) VALUES ('generation', ?)").run(String(writeCount(db)));
}

/** chmod 0600 if `file` exists and is this user's; says so instead of failing. POSIX only. */
function restrictFile(file) {
  try {
    if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
  } catch (e) {
    if (e.code !== "ENOENT") console.warn(`Couldn't make ${file} readable only by its owner: ${e.message}`);
  }
}

/**
 * chmod 0700 a folder this server keeps its files in, unless it looks shared: not this user's, sticky (/tmp), the home
 * folder or a file-system root, or holding a file that isn't ours (`ours(name)`); as root, also one holding a folder
 * other than `subdirs` (so DB_PATH=/var/horizon.db can't lock up /var). POSIX only.
 */
export function restrictDir(dir, ours, subdirs = new Set()) {
  try {
    const st = fs.statSync(dir);
    if ((st.mode & 0o077) === 0) return;
    const root = process.getuid() === 0;
    const resolved = path.resolve(dir);
    const shared = st.uid !== process.getuid() || (st.mode & 0o1000) !== 0 || resolved === path.resolve(os.homedir()) ||
      path.dirname(resolved) === resolved ||
      fs.readdirSync(dir, { withFileTypes: true }).some(e => e.isDirectory() ? root && !subdirs.has(e.name) : !ours(e.name));
    if (shared) console.warn(`${dir} is readable by other users; it holds more than Horizon's files, so it's left as it is.`);
    else fs.chmodSync(dir, 0o700);
  } catch (e) {
    if (e.code !== "ENOENT") console.warn(`Couldn't make ${dir} accessible only to its owner: ${e.message}`);
  }
}

/** The epoch names this database's history; cursors are only meaningful within one epoch. Returns the new one. */
export function newEpoch(db) {
  const epoch = crypto.randomUUID();
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('epoch', ?)").run(epoch);
  return epoch;
}

/** Records written to this database since it was created: what .history compared before generations. */
const writeCount = db => db.prepare("SELECT COALESCE(SUM(seq), 0) AS n FROM counters").get().n;
const readGeneration = db => Number(db.prepare("SELECT value FROM meta WHERE key = 'generation'").get().value);

/**
 * Where the copy of `<dbPath>.history` kept outside the data folder goes when HISTORY_PATH isn't set: the per-user
 * application data folder, which a restore of the data folder doesn't touch and nothing cleans up (unlike temp).
 */
export function defaultHistoryDir() {
  const home = os.homedir();
  if (process.platform === "win32") return path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Horizon");
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "Horizon");
  return path.join(process.env.XDG_STATE_HOME || (home ? path.join(home, ".local", "state") : os.tmpdir()), "horizon");
}

/** The history files for `dbPath`: beside it, and (with `historyDir`) one outside its folder named after its full path. */
function historyFiles(dbPath, historyDir) {
  const files = [`${dbPath}.history`];
  if (historyDir) {
    const id = crypto.createHash("sha256").update(path.resolve(dbPath)).digest("hex").slice(0, 24);
    files.push(path.join(historyDir, `horizon-${id}.history`));
  }
  return files;
}

/**
 * A copy of the database restored over it (a file-system snapshot, or the same snapshot restored twice) can carry
 * the epoch of a history that has since moved on. The history files remember, outside the database, the epoch and
 * how far its generation got (every write that matters bumps it: records, sessions ended, passwords, sign-ups).
 * Finding the database behind either of them means its history forked, so it gets a fresh epoch. So does an epoch
 * other than the one a history names: a snapshot's own, or one an earlier restore of the same copy abandoned.
 * A restore also ends every session, so a token signed out since the copy was taken doesn't come back.
 * The copy outside the data folder catches the data folder restored whole, .history and all; restoring both places
 * together (a whole-machine image) can't be told from no restore.
 */
function checkHistory(db, files) {
  let epoch = db.prepare("SELECT value FROM meta WHERE key = 'epoch'").get().value;
  const generation = readGeneration(db);
  const forked = files.some(file => {
    let seen = null;
    try { seen = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
    // `writes`: a history written before generations, which start from that same count.
    return seen !== null && typeof seen === "object" && (seen.epoch !== epoch || (seen.generation ?? seen.writes) > generation);
  });
  if (forked) {
    epoch = newEpoch(db);
    db.exec("DELETE FROM sessions");
  }
  return { epoch, generation };
}

/** Replaces `file` whole: a crash leaves the old contents or the new, never a torn write. */
function writeFileAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/** True if write (t, d) is later than write (rt, rd): last write wins, the device id breaks timestamp ties. */
const isNewer = (t, d, rt, rd) => t > rt || (t === rt && d > rd);

// Async, so hashing runs on the thread pool instead of stalling every other request.
const scrypt = promisify(crypto.scrypt);
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}
async function checkPassword(pw, stored) {
  const [, salt, hash] = stored.split("$");
  const expected = Buffer.from(hash, "base64");
  const actual = await scrypt(pw, Buffer.from(salt, "base64"), expected.length);
  return crypto.timingSafeEqual(expected, actual);
}
// Checked against for an unknown email, so it costs what a wrong password does and timing doesn't reveal accounts.
const DUMMY_HASH = `scrypt$${crypto.randomBytes(16).toString("base64")}$${crypto.randomBytes(64).toString("base64")}`;
const sha256 = s => crypto.createHash("sha256").update(s).digest("hex");
const validEmail = e => typeof e === "string" && e.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(e);
const validPassword = p => typeof p === "string" && p.length >= 8 && p.length <= 200;
const PASSWORD_RULE = "Passwords need at least 8 characters.";

/**
 * Counts events per key within a window that starts at the key's first event. Memory stays bounded: expired keys are
 * pruned as new ones arrive, and past `maxKeys` the oldest go. A `first` in the future means the clock was set back:
 * by less than a window, `first` moves to now and the count stays, so a small correction can shorten a window but
 * never wipe it; by a window or more, the count was taken on a clock that was badly ahead, and it's dropped, so the
 * correction can't stretch the window either.
 */
function limiter({ limit, windowMs, now, maxKeys = 10_000 }) {
  const hits = new Map(); // insertion order is roughly `first` order, so expired keys are at the front
  const live = h => {
    const t = now();
    if (h.first > t && h.first - t < windowMs) h.first = t;
    const age = t - h.first;
    return age >= 0 && age < windowMs;
  };
  return {
    blocked: key => { const h = hits.get(key); return !!h && live(h) && h.count >= limit; },
    add(key) {
      const h = hits.get(key);
      if (h && live(h)) return void h.count++;
      hits.delete(key);
      for (const [k, v] of hits) {
        if (live(v) && hits.size < maxKeys) break;
        hits.delete(k);
      }
      hits.set(key, { count: 1, first: now() });
    },
    /** Takes back one event counted ahead of time. */
    undo(key) { const h = hits.get(key); if (h && h.count > 0) h.count--; },
    clear: key => void hits.delete(key),
  };
}

const isJson = req => /^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "");

/** The 8 groups of an IPv6 address (which may end in dotted IPv4), or null. */
function ipv6Groups(a) {
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a);
  if (v4) {
    const [, b0, b1, b2, b3] = v4.map(Number);
    a = a.slice(0, v4.index) + ((b0 << 8) | b1).toString(16) + ":" + ((b2 << 8) | b3).toString(16);
  }
  const [head, tail, extra] = a.split("::");
  if (extra !== undefined) return null;
  const parts = s => s ? s.split(":") : [];
  const h = parts(head), t = parts(tail);
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  return groups.length === 8 ? groups.map(g => parseInt(g, 16)) : null;
}

/**
 * The key one client is throttled under. An IPv4 address as itself (a port, or the IPv4-mapped IPv6 spelling, makes
 * no difference); an IPv6 address by its /64, since one client normally controls a whole /64.
 */
export function addressKey(address) {
  let a = String(address).trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(a);
  if (bracketed) a = bracketed[1];
  else if (/^[\d.]+:\d+$/.test(a)) a = a.slice(0, a.lastIndexOf(":"));
  a = a.replace(/%.*$/, ""); // an IPv6 zone
  if (net.isIPv4(a) || !net.isIPv6(a)) return a.toLowerCase();
  const g = ipv6Groups(a);
  if (!g) return a.toLowerCase();
  if (g.slice(0, 5).every(x => x === 0) && g[5] === 0xffff) return `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  return `${g.slice(0, 4).map(x => x.toString(16)).join(":")}::/64`;
}

/** The host name in a Host-style value ("name", "name:port", "[v6]:port"), lower-cased; null if it isn't one. */
function hostName(value) {
  const m = /^(?:\[([0-9a-f:.]+)\]|([a-z0-9._-]+))(?::\d{1,5})?$/i.exec(String(value ?? "").trim());
  if (!m) return null;
  return m[1] ?? m[2].toLowerCase().replace(/\.$/, "");
}

// After answering a request whose body hasn't all been read (a 401, a 413), Node reads the rest to the end, however
// large, unless the response says Connection: close; then it resets the socket as soon as the response is written,
// and the reset can reach the client before the response does. So: Connection: close, but only half-close the
// socket at first (Node then stops reading soon after), and cut it off a moment later.
function lingeringClose(req) {
  if (req.complete || (req.headers["transfer-encoding"] === undefined && !(Number(req.headers["content-length"]) > 0))) return {};
  req.socket.destroySoon = req.socket.end;
  setTimeout(() => req.socket.destroy(), LINGER_MS).unref();
  return { connection: "close" };
}

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...lingeringClose(res.req) });
  res.end(JSON.stringify(body));
}
const tooLarge = () => Object.assign(new Error("Request is too large"), { status: 413 });
/** Reads the body as a JSON object; with `anyType`, reads and ignores whatever it is (still within MAX_BODY) → {}. */
function readJson(req, { anyType = false } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const fail = (status, message) => reject(Object.assign(new Error(message), { status }));
    req.on("data", c => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
      else reject(tooLarge());
    });
    req.on("end", () => {
      if (size > MAX_BODY) return;
      if (anyType) return resolve({});
      // Anything else is a "simple" request that a browser sends cross-origin without asking (no CORS preflight).
      // Checked once the body is in, so an oversized body still gets its 413.
      if (!isJson(req)) return fail(415, "Send the request as JSON (Content-Type: application/json).");
      let body;
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}; }
      catch { return fail(400, "Request body is not valid JSON"); }
      if (typeof body !== "object" || body === null || Array.isArray(body)) return fail(400, "Request body must be a JSON object");
      resolve(body);
    });
    req.on("error", reject);
  });
}

/** Why change `c` can't be stored, or null if it can. */
function invalidChange(c, latest) {
  if (typeof c !== "object" || c === null) return "it isn't an object";
  if (typeof c.id !== "string" || !ID.test(c.id) || c.id === "inbox") return "its id must be 1 to 64 letters, digits, - or _ (and not \"inbox\")";
  if (!TYPES.has(c.type)) return "its type is unknown";
  if (!Number.isSafeInteger(c.updatedAt) || c.updatedAt <= 0 || c.updatedAt > latest)
    return "its updatedAt must be a positive whole number of milliseconds, at most 30 days ahead of the server's clock";
  if (typeof c.data !== "object" || c.data === null) return "its data must be an object";
  if (c.device !== undefined && (typeof c.device !== "string" || c.device.length > 64)) return "its device must be text of at most 64 characters";
  return null;
}

/**
 * @param {{ dbPath: string, staticDir?: string, allowSignup?: boolean, pageSize?: number, now?: () => number,
 *   trustProxy?: boolean, signupsPerHour?: number, publicHosts?: string[], historyDir?: string }} opts
 *   `trustProxy`: take the client's address from the last X-Forwarded-For entry, and check X-Forwarded-Host too.
 *   `publicHosts`: host names (beyond localhost and IP literals) this server answers to.
 *   `historyDir`: a folder outside the data folder for a second copy of the history (see checkHistory); none if unset.
 */
export function createApp({ dbPath, staticDir, allowSignup = false, pageSize = 2000, now = Date.now, trustProxy = false,
  signupsPerHour = 30, publicHosts = [], historyDir, claudeChats: chatOptions }) {
  const chats = claudeChats(chatOptions);
  const db = openDatabase(dbPath);
  const files = historyFiles(dbPath, historyDir);
  let { epoch, generation } = checkHistory(db, files);
  if (historyDir) {
    fs.mkdirSync(historyDir, { recursive: true, mode: 0o700 });
    if (POSIX) restrictDir(historyDir, name => /^horizon-[0-9a-f]+\.history/.test(name));
  }
  const saveHistory = () => {
    const text = JSON.stringify({ epoch, generation });
    writeFileAtomic(files[0], text);
    // A copy that can't be kept up to date is removed rather than left behind, where it would look like a newer history.
    for (const file of files.slice(1)) {
      try {
        writeFileAtomic(file, text);
      } catch (e) {
        console.warn(`Couldn't update ${file}: ${e.message}`);
        try { fs.rmSync(file, { force: true }); } catch {}
      }
    }
  };
  saveHistory();
  const q = {
    userCount: db.prepare("SELECT COUNT(*) AS n FROM users"),
    userByEmail: db.prepare("SELECT * FROM users WHERE email = ?"),
    userById: db.prepare("SELECT * FROM users WHERE id = ?"),
    insertUser: db.prepare("INSERT INTO users (id, email, pw_hash, created_at) VALUES (?, ?, ?, ?)"),
    setPassword: db.prepare("UPDATE users SET pw_hash = ? WHERE id = ?"),
    insertSession: db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, last_used) VALUES (?, ?, ?, ?)"),
    sessionUser: db.prepare(`SELECT u.id, u.email, s.created_at, s.last_used, s.app_id FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?`),
    insertApp: db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, last_used, app_id, app_name) VALUES (?, ?, ?, ?, ?, ?)"),
    listApps: db.prepare("SELECT app_id, app_name, created_at, last_used FROM sessions WHERE user_id = ? AND app_id IS NOT NULL ORDER BY created_at"),
    deleteApp: db.prepare("DELETE FROM sessions WHERE user_id = ? AND app_id = ?"),
    sessionExists: db.prepare("SELECT 1 FROM sessions WHERE token_hash = ?"),
    touchSession: db.prepare("UPDATE sessions SET last_used = ? WHERE token_hash = ?"),
    deleteSession: db.prepare("DELETE FROM sessions WHERE token_hash = ?"),
    deleteUserSessions: db.prepare("DELETE FROM sessions WHERE user_id = ?"),
    deleteExpiredSessions: db.prepare("DELETE FROM sessions WHERE last_used <= ? OR created_at <= ?"),
    setGeneration: db.prepare("UPDATE meta SET value = ? WHERE key = 'generation'"),
    getCounter: db.prepare("SELECT seq FROM counters WHERE user_id = ?"),
    setCounter: db.prepare("INSERT INTO counters (user_id, seq) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET seq = excluded.seq"),
    getRecord: db.prepare("SELECT type, deleted, updated_at, device FROM records WHERE user_id = ? AND id = ?"),
    getRecordData: db.prepare("SELECT data FROM records WHERE user_id = ? AND id = ?"),
    getFullRecord: db.prepare("SELECT id, type, data, deleted, updated_at, device, seq FROM records WHERE user_id = ? AND id = ?"),
    upsertRecord: db.prepare(`
      INSERT INTO records (user_id, id, type, data, deleted, updated_at, device, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, id) DO UPDATE SET type = excluded.type, data = excluded.data,
        deleted = excluded.deleted, updated_at = excluded.updated_at, device = excluded.device, seq = excluded.seq`),
    changesSince: db.prepare("SELECT id, type, data, deleted, updated_at, device, seq FROM records WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?"),
  };
  const signupOpen = () => q.userCount.get().n === 0 || allowSignup;

  /**
   * Runs `write` in a transaction. If it returns true (it changed something a restore would take back), the generation
   * goes up in the same transaction, and the history files are brought up to date once it has committed.
   */
  function commit(write) {
    db.exec("BEGIN IMMEDIATE");
    let changed;
    try {
      changed = write();
      if (changed) q.setGeneration.run(String(generation + 1));
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    if (changed) {
      generation++;
      saveHistory();
    }
    return changed;
  }

  function newSession(userId) {
    const token = crypto.randomBytes(32).toString("base64url");
    commit(() => {
      const pruned = q.deleteExpiredSessions.run(now() - SESSION_IDLE, now() - SESSION_LIFETIME).changes;
      q.insertSession.run(sha256(token), userId, now(), now());
      return pruned > 0;
    });
    return token;
  }
  /** A named session for a tool; returns its token, which is never stored or shown again. */
  function newApp(userId, name) {
    const token = crypto.randomBytes(32).toString("base64url");
    const id = crypto.randomUUID();
    const at = now();
    commit(() => {
      const pruned = q.deleteExpiredSessions.run(now() - SESSION_IDLE, now() - SESSION_LIFETIME).changes;
      q.insertApp.run(sha256(token), userId, at, at, id, name);
      return pruned > 0;
    });
    return { token, app: { id, name, createdAt: at, lastUsed: at } };
  }
  function authUser(req) {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
    if (!m) return null;
    const th = sha256(m[1]);
    const user = q.sessionUser.get(th);
    if (!user) return null;
    if (now() - user.last_used >= SESSION_IDLE || now() - user.created_at >= SESSION_LIFETIME) {
      commit(() => q.deleteSession.run(th).changes > 0);
      return null;
    }
    q.touchSession.run(now(), th);
    return { id: user.id, email: user.email, tokenHash: th, app: user.app_id !== null };
  }
  const SESSION_ENDED = "Your session has ended. Sign in again.";
  /** Throws a 401 if `user`'s session ended after the request was let in (sign out everywhere, a password change). */
  function stillSignedIn(user) {
    if (!q.sessionExists.get(user.tokenHash)) throw Object.assign(new Error(SESSION_ENDED), { status: 401 });
  }

  // The client's address: the socket's, or behind a trusted reverse proxy the entry that proxy appended last to
  // X-Forwarded-For (anything before it came from the client and could be made up).
  function clientAddress(req) {
    const forwarded = trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",").pop().trim() : "";
    return addressKey(forwarded || req.socket.remoteAddress || "");
  }
  const forwardedHost = req => req.headers["x-forwarded-host"] === undefined ? undefined
    : String(req.headers["x-forwarded-host"]).split(",").pop().trim();

  // DNS rebinding needs a domain name that the attacker controls, so loopback names and IP literals are safe to
  // answer; any other name must be one the operator listed.
  const listed = new Set(publicHosts.map(hostName).filter(Boolean));
  function allowedHost(value) {
    const name = hostName(value);
    return name !== null && (name === "localhost" || name.endsWith(".localhost") || net.isIP(name) !== 0 || listed.has(name));
  }
  const hostAllowed = req => allowedHost(req.headers.host) && (!trustProxy || req.headers["x-forwarded-host"] === undefined ||
    allowedHost(forwardedHost(req)));

  // A browser marks its own same-origin requests with Sec-Fetch-Site, which pages can't forge; that is what lets a
  // proxy rewrite Host (nginx's default) without breaking the app. Without it, a present Origin must name this server
  // as Host or X-Forwarded-Host gives it (a cross-site page can't set that header without a preflight), and be a host
  // the server answers to. The scheme isn't compared, since behind an HTTPS proxy the page is https while this server
  // sees plain HTTP. "null" (sandboxed frames, some privacy tools) is only taken with Sec-Fetch-Site: same-origin.
  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    const site = req.headers["sec-fetch-site"];
    if (origin === "null") return site === "same-origin";
    if (site === "same-origin" || site === "none") return true;
    try {
      const o = new URL(origin);
      return allowedHost(o.host) &&
        [req.headers.host, forwardedHost(req)].some(h => h && new URL(`${o.protocol}//${h}`).host === o.host);
    } catch {
      return false;
    }
  }

  // Failed-password throttle, per 15 minutes: 10 failures per (address, email), 100 per address across emails, and 50
  // per email across addresses. The first two are keyed on the address, so someone else's guesses can't lock the owner
  // out; the last caps guesses spread over many addresses, at the price that they can for a while.
  const failures = limiter({ limit: 10, windowMs: THROTTLE_WINDOW, now });
  const addressFailures = limiter({ limit: 100, windowMs: THROTTLE_WINDOW, now });
  const emailFailures = limiter({ limit: 50, windowMs: THROTTLE_WINDOW, now });
  // Sign-up attempts per address (refusals included) when sign-up is open.
  const signups = limiter({ limit: signupsPerHour, windowMs: 3600_000, now });
  const TOO_MANY = { error: "Too many attempts. Try again in 15 minutes." };

  /** Checks a password under the throttle. Returns true, false, or "throttled". */
  async function verify(req, email, password, stored) {
    const address = clientAddress(req);
    const key = `${address}\n${email}`;
    if (failures.blocked(key) || addressFailures.blocked(address) || emailFailures.blocked(email)) return "throttled";
    // Counted before the slow check, so concurrent guesses can't all slip in under the limit.
    failures.add(key);
    addressFailures.add(address);
    emailFailures.add(email);
    const ok = await checkPassword(password, stored ?? DUMMY_HASH) && stored !== undefined;
    if (ok) {
      failures.clear(key);
      addressFailures.undo(address);
      emailFailures.undo(email);
    }
    return ok;
  }

  async function handleApi(req, res, pathname) {
    if (!sameOrigin(req)) return send(res, 403, { error: "Requests from other sites aren't allowed. Behind a reverse proxy, " +
      "pass the public host name on in Host or X-Forwarded-Host (and list it in PUBLIC_HOSTS)." });
    if (req.method === "GET" && pathname === "/api/health") return send(res, 200, { ok: true });
    if (req.method === "GET" && pathname === "/api/config") return send(res, 200, { signup: signupOpen() });

    if (req.method === "POST" && (pathname === "/api/signup" || pathname === "/api/login")) {
      const { email: rawEmail, password } = await readJson(req);
      const email = String(rawEmail || "").trim().toLowerCase();
      if (!validEmail(email)) return send(res, 400, { error: "Enter a valid email address." });
      if (!validPassword(password)) return send(res, 400, { error: PASSWORD_RULE });

      if (pathname === "/api/signup") {
        /** Answers and returns true if this sign-up can't go ahead. */
        const refused = () => {
          if (!signupOpen()) send(res, 403, { error: "New accounts are turned off on this server. Set ALLOW_SIGNUP=1 to allow them." });
          else if (q.userByEmail.get(email)) send(res, 409, { error: "An account with that email already exists. Sign in instead." });
          else return false;
          return true;
        };
        const address = clientAddress(req);
        if (signups.blocked(address)) return send(res, 429, { error: "Too many new accounts from here. Try again in an hour." });
        // Counted before the slow hash, so concurrent sign-ups can't all slip in under the limit. Refusals count too,
        // so sign-up can't be used to probe for accounts; only a sign-up that fails for another reason is refunded
        // (invalid ones were answered before counting).
        signups.add(address);
        if (refused()) return;
        let id;
        try {
          const hash = await hashPassword(password);
          // Again after the await: another sign-up (the first account, or the same email) may have finished meanwhile.
          if (refused()) return;
          id = crypto.randomUUID();
          commit(() => { q.insertUser.run(id, email, hash, now()); return true; });
        } catch (e) {
          signups.undo(address);
          throw e;
        }
        return send(res, 201, { token: newSession(id), user: { id, email } });
      }

      const user = q.userByEmail.get(email);
      const ok = await verify(req, email, password, user?.pw_hash);
      if (ok === "throttled") return send(res, 429, TOO_MANY);
      if (!ok) return send(res, 401, { error: "That email and password don't match." });
      return send(res, 200, { token: newSession(user.id), user: { id: user.id, email: user.email } });
    }

    const user = authUser(req);
    if (!user) return send(res, 401, { error: SESSION_ENDED });

    // App tokens read and write tasks and sign themselves out; managing the account takes a real sign-in.
    if (user.app && !["/api/me", "/api/sync", "/api/logout"].includes(pathname)) {
      return send(res, 403, { error: "A connected app can't do that. Sign in to Horizon to manage your account." });
    }

    if (req.method === "GET" && pathname === "/api/me") {
      return send(res, 200, { user: { id: user.id, email: user.email }, claudeChats: chats.allowed(user) });
    }

    if (req.method === "POST" && pathname === "/api/claude-chat") {
      const body = await readJson(req);
      stillSignedIn(user);
      const [status, out] = await chats.start(user, body);
      return send(res, status, out);
    }

    if (req.method === "GET" && pathname === "/api/apps") {
      const apps = q.listApps.all(user.id).map(a => ({ id: a.app_id, name: a.app_name, createdAt: a.created_at, lastUsed: a.last_used }));
      return send(res, 200, { apps });
    }

    if (req.method === "POST" && pathname === "/api/apps") {
      const body = await readJson(req);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name || name.length > 60) return send(res, 400, { error: "Give the app a name of up to 60 characters." });
      stillSignedIn(user);
      if (q.listApps.all(user.id).length >= 20) return send(res, 400, { error: "You can connect at most 20 apps. Revoke one first." });
      return send(res, 201, newApp(user.id, name));
    }

    if (req.method === "POST" && pathname === "/api/apps/revoke") {
      const { id } = await readJson(req);
      const gone = typeof id === "string" && commit(() => { stillSignedIn(user); return q.deleteApp.run(user.id, id).changes > 0; });
      return gone ? send(res, 200, { ok: true }) : send(res, 404, { error: "There's no such app." });
    }

    if (req.method === "POST" && pathname === "/api/logout") {
      // Any body and Content-Type: an old cached client, or sendBeacon, signs out without JSON. Ending a session needs
      // the Authorization header, which no cross-site page can send without a preflight anyway.
      await readJson(req, { anyType: true });
      commit(() => q.deleteSession.run(user.tokenHash).changes > 0);
      return send(res, 200, { ok: true });
    }

    if (req.method === "POST" && pathname === "/api/logout-all") {
      await readJson(req);
      commit(() => {
        stillSignedIn(user);
        return q.deleteUserSessions.run(user.id).changes > 0;
      });
      return send(res, 200, { ok: true });
    }

    if (req.method === "POST" && pathname === "/api/password") {
      const { current, next } = await readJson(req);
      stillSignedIn(user);
      if (typeof current !== "string" || current.length > 200) return send(res, 400, { error: "Enter your current password." });
      if (!validPassword(next)) return send(res, 400, { error: PASSWORD_RULE });
      const ok = await verify(req, user.email, current, q.userById.get(user.id)?.pw_hash);
      if (ok === "throttled") return send(res, 429, TOO_MANY);
      if (!ok) return send(res, 401, { error: "Your current password isn't right." });
      const hash = await hashPassword(next);
      // Every session ends, this one too: a password change is how a leaked token gets cut off. Unless this one
      // already ended while the passwords were being checked.
      commit(() => {
        stillSignedIn(user);
        q.setPassword.run(hash, user.id);
        q.deleteUserSessions.run(user.id);
        return true;
      });
      return send(res, 200, { token: newSession(user.id), user: { id: user.id, email: user.email } });
    }

    if (req.method === "POST" && pathname === "/api/sync") {
      const body = await readJson(req);
      stillSignedIn(user);
      const changes = Array.isArray(body.changes) ? body.changes : [];
      if (changes.length > 5000) return send(res, 400, { error: "Send at most 5000 changes per sync." });
      const latest = now() + MAX_AHEAD;
      const encoded = [];
      const quote = c => typeof c?.id === "string" ? JSON.stringify(c.id.slice(0, 80)) : String(c?.id);
      for (const c of changes) {
        const why = invalidChange(c, latest);
        if (why) return send(res, 400, { error: `The change to ${quote(c)} in this sync is malformed: ${why}.` });
        const data = JSON.stringify(c.data);
        if (Buffer.byteLength(data) > MAX_DATA) return send(res, 400, { error: `The change to ${quote(c)} is too large: a record's data can be at most 1 MB.` });
        encoded.push(data);
      }

      let cursor = Number(body.cursor) || 0;
      let reset = false;
      const lost = new Set(); // ids of changes that lost to what's stored
      commit(() => {
        stillSignedIn(user);
        let seq = q.getCounter.get(user.id)?.seq ?? 0;
        const start = seq;
        // Decided before this request's changes move seq. A cursor past what this database has, or from another
        // epoch (the database was restored or replaced), is meaningless here. Clients from before epochs send none.
        reset = cursor > seq || (typeof body.epoch === "string" && body.epoch !== epoch);
        changes.forEach((c, i) => {
          const device = c.device ?? "";
          const deleted = c.deleted ? 1 : 0;
          const existing = q.getRecord.get(user.id, c.id);
          if (existing && !isNewer(c.updatedAt, device, existing.updated_at, existing.device)) {
            // An identical write is the same one retried: nothing to tell the client. Anything else lost.
            const same = c.updatedAt === existing.updated_at && device === existing.device && c.type === existing.type &&
              deleted === existing.deleted && encoded[i] === q.getRecordData.get(user.id, c.id).data;
            if (!same) lost.add(c.id);
            return;
          }
          // Thrown, so the whole sync rolls back and the client can set this change aside.
          if (existing && !existing.deleted && existing.type !== c.type)
            throw Object.assign(new Error(`The change to ${quote(c)} would turn a ${existing.type} into a ${c.type}; ` +
              "an item can't change type."), { status: 400 });
          lost.delete(c.id);
          seq++;
          q.upsertRecord.run(user.id, c.id, c.type, encoded[i], deleted, c.updatedAt, device, seq);
        });
        q.setCounter.run(user.id, seq);
        return seq > start;
      });

      // A page ends at pageSize rows or about PAGE_BYTES of data (UTF-8), whichever comes first, but always holds one
      // record. The stored winners of lost changes go first, wherever their seq; any that don't fit move the cursor
      // back to just before them, so the following pages bring them.
      let from = reset ? 0 : cursor;
      const rows = [], sent = new Set();
      let size = 0, full = false, scanned = 0, last = null;
      const fits = r => !rows.length || size + Buffer.byteLength(r.data) <= PAGE_BYTES;
      const add = r => { size += Buffer.byteLength(r.data) + 100; rows.push(r); sent.add(r.id); };
      const winners = [...lost].map(id => q.getFullRecord.get(user.id, id)).sort((a, b) => a.seq - b.seq);
      for (const r of winners) {
        if (!fits(r)) {
          full = true;
          from = Math.min(from, r.seq - 1);
          break;
        }
        add(r);
      }
      if (!full) {
        for (const r of q.changesSince.iterate(user.id, from, pageSize)) {
          if (!sent.has(r.id)) {
            if (!fits(r)) {
              full = true;
              break;
            }
            add(r);
          }
          scanned++;
          last = r.seq;
        }
      }
      return send(res, 200, {
        epoch,
        cursor: last ?? from,
        more: full || scanned === pageSize,
        reset,
        now: now(),
        changes: rows.map(r => ({ id: r.id, type: r.type, data: JSON.parse(r.data), deleted: !!r.deleted, updatedAt: r.updated_at, device: r.device })),
      });
    }

    send(res, 404, { error: "Not found" });
  }

  function serveStatic(req, res, pathname) {
    res.setHeader("content-security-policy", CSP);
    if (!staticDir || !fs.existsSync(staticDir)) {
      res.writeHead(404, { "content-type": "text/plain" });
      return res.end("The web app hasn't been built. Run `npm run build`, or use `npm run dev` during development.");
    }
    let decoded;
    try { decoded = decodeURIComponent(pathname); } catch {
      res.writeHead(400, { "content-type": "text/plain" });
      return res.end("Bad request");
    }
    const root = path.resolve(staticDir);
    let file = path.join(root, path.normalize(decoded));
    let rel = path.relative(root, file);
    if (rel.startsWith("..") || path.isAbsolute(rel) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      file = path.join(root, "index.html");
      rel = "index.html";
    }
    res.writeHead(200, {
      "content-type": MIME[path.extname(file)] || "application/octet-stream",
      // Only hashed build output under <staticDir>/assets/ is immutable; judged on the path inside staticDir.
      "cache-control": rel.startsWith(`assets${path.sep}`) ? "public, max-age=31536000, immutable" : "no-cache",
      ...lingeringClose(req),
    });
    // A file removed between the check and the read (a rebuild) would otherwise be an unhandled 'error' event.
    fs.createReadStream(file).on("error", () => res.destroy()).pipe(res);
  }

  async function handle(req, res) {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("referrer-policy", "no-referrer");
    try {
      let pathname;
      // `//` or `//a:b/` parse as a URL with an empty or bad host and throw.
      try { ({ pathname } = new URL(req.url, "http://localhost")); } catch {
        throw Object.assign(new Error("Bad request"), { status: 400 });
      }
      if (Number(req.headers["content-length"]) > MAX_BODY) throw tooLarge();
      if (!hostAllowed(req)) {
        throw Object.assign(new Error("This server doesn't answer to that host name. If it's the server's own name, " +
          "add it to PUBLIC_HOSTS."), { status: 421 });
      }
      if (pathname.startsWith("/api/")) await handleApi(req, res, pathname);
      else serveStatic(req, res, pathname);
    } catch (e) {
      if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : "The server hit an error. Check its log." });
      if (!e.status) console.error(e);
    }
  }

  // Nothing a request does may take the process down: an unhandled rejection would exit it.
  const server = http.createServer((req, res) => handle(req, res).catch(e => {
    console.error(e);
    res.destroy();
  }));

  return { server, db, close: () => db.close() };
}
