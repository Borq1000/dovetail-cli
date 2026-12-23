import { memorySchema } from "./memory.js";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join, relative, isAbsolute, sep } from "node:path";
import { homedir } from "node:os";

export function dataHome() {
  return process.platform === "win32"
    ? join(
        process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
        "Dovetail",
      )
    : join(
        process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
        "dovetail",
      );
}

// A legacy session namespace may be an absolute path. Retained totals need
// a stable lookup key after session deletion, never the path itself.
export function projectSpendKey(workspace: string) {
  if (/^dt:(?:project|spend):[0-9a-f]{64}$/.test(workspace)) return workspace;
  return "dt:spend:" + createHash("sha256").update(workspace).digest("hex");
}

const schema = [
  `CREATE TABLE sessions(
 id TEXT PRIMARY KEY, workspace TEXT NOT NULL, profile TEXT, mode TEXT,
 name TEXT, parent TEXT REFERENCES sessions(id) ON DELETE SET NULL, updated INTEGER,
 pid INTEGER, owner TEXT, meaningful INTEGER DEFAULT 0, reset INTEGER DEFAULT 0
);
CREATE INDEX recent ON sessions(workspace,updated DESC);
CREATE TABLE events(
 session TEXT REFERENCES sessions(id) ON DELETE CASCADE,
 seq INTEGER, turnId TEXT, time TEXT, type TEXT, data TEXT,
 PRIMARY KEY(session,seq)
);
CREATE TABLE ops(
 session TEXT REFERENCES sessions(id) ON DELETE CASCADE,
 operationId TEXT, args TEXT, started INTEGER, result TEXT, finished INTEGER,
 PRIMARY KEY(session,operationId)
);
CREATE TABLE summaries(
 session TEXT REFERENCES sessions(id) ON DELETE CASCADE,
 upto INTEGER, body TEXT, PRIMARY KEY(session,upto)
);
CREATE TABLE memory(workspace TEXT, text TEXT, PRIMARY KEY(workspace,text));`,
  `CREATE TABLE ledger(
 id TEXT PRIMARY KEY, session TEXT REFERENCES sessions(id) ON DELETE CASCADE, profile TEXT,
 started INTEGER, estimate TEXT, tariff TEXT, currency TEXT, reserved INTEGER,
 finished INTEGER, actual TEXT, cost INTEGER, meta TEXT
);
CREATE INDEX account ON ledger(session);`,
  `CREATE TABLE IF NOT EXISTS budget_members (
 session TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
 account TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS family ON budget_members(account);
WITH RECURSIVE tree(session,account) AS (
 SELECT id,id FROM sessions WHERE parent IS NULL
 UNION ALL
 SELECT s.id,t.account FROM sessions s JOIN tree t ON s.parent=t.session
)
INSERT OR IGNORE INTO budget_members SELECT * FROM tree;
CREATE TABLE IF NOT EXISTS budget_limits (account TEXT PRIMARY KEY, policy TEXT NOT NULL);
INSERT OR IGNORE INTO budget_limits
 SELECT account, data FROM events JOIN budget_members USING(session)
 WHERE type='budget' ORDER BY time DESC, seq DESC;`,
  memorySchema,
  // Local coordination holds are not API calls. The session writer owns
  // them and they expire with that writer. Live provider charges remain.
  "CREATE TABLE IF NOT EXISTS completion_holds (id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, writer TEXT NOT NULL, currency TEXT NOT NULL, micros INTEGER NOT NULL)",
  // No session IDs, prompts, model names, endpoints, or individual timestamps.
  `CREATE TABLE IF NOT EXISTS project_spend (
    workspace TEXT NOT NULL, currency TEXT NOT NULL,
    calls INTEGER NOT NULL, spent INTEGER NOT NULL,
    PRIMARY KEY (workspace,currency)
  )`,
  (db: DatabaseSync) => {
    const update = db.prepare(
      "UPDATE project_spend SET workspace=? WHERE workspace=?",
    );
    for (const row of db
      .prepare("SELECT DISTINCT workspace FROM project_spend")
      .all()) {
      const key = projectSpendKey(String(row.workspace));
      if (key !== row.workspace) update.run(key, row.workspace);
    }
  },
  // A paused project can have zero events. Keep a non-reversible lookup key
  // separate from the enabled table, including after deleting a session.
  "CREATE TABLE IF NOT EXISTS project_paused (key TEXT PRIMARY KEY)",
];

function databasePath(root: string, home: string) {
  const canonical = realpathSync.native(home);
  const rel = relative(root, canonical);
  if (!(rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)))
    throw Error("Storage must be outside workspace");
  if (process.platform !== "win32" && (lstatSync(canonical).mode & 0o077) !== 0)
    throw Error("Use a private state directory with mode 0700");
  const path = join(canonical, "history.sqlite");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const st = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1))
      throw Error("Unsafe database path");
  }
  return path;
}

// The display connection must bind to the same existing file as the Store.
// Check the sidecars too, including on batches using an already open handle.
export function historyIdentity(root: string, home: string) {
  const path = databasePath(root, home);
  const st = lstatSync(path, { bigint: true });
  if (
    path !== join(home, "history.sqlite") ||
    !st.ino ||
    !st.isFile() ||
    st.nlink !== 1n
  )
    throw Error("Unsafe database path");
  return st.dev + ":" + st.ino;
}

// Concurrent cold starts can both hold a shared schema lock. SQLite may
// immediately return SQLITE_BUSY when upgrading to WAL despite busy_timeout.
// Retry only this idempotent mode switch, before any migration or user write.
function enableWal(db: DatabaseSync) {
  const end = performance.now() + 5000;
  let delay = 4;
  for (;;) {
    try {
      const mode = db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode;
      if (mode !== "wal") throw Error("History requires SQLite WAL support");
      return;
    } catch (error) {
      const remaining = end - performance.now();
      if ((error as { errcode?: number }).errcode !== 5 || remaining <= 0)
        throw error;
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        Math.min(delay, remaining),
      );
      delay = Math.min(delay * 2, 64);
    }
  }
}

// VACUUM cannot run inside a transaction. The caller holds BEGIN IMMEDIATE
// on the WAL writer, so this reader sees exactly the input to the migration.
function backupHistory(path: string, version: number, checkPath: () => void) {
  const target = path + ".v" + version + "." + randomUUID() + ".bak";
  const partial = target + ".partial";
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    checkPath();
    reader.exec(
      "PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL",
    );
    // A failed or interrupted VACUUM can leave an empty or incomplete file.
    reader.prepare("VACUUM INTO ?").run(partial);
    checkPath();
    if (process.platform !== "win32") chmodSync(partial, 0o600);
    renameSync(partial, target);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  } finally {
    reader.close();
  }
}

export function open(root: string, home: string) {
  let path = ":memory:";
  if (home !== path) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    path = databasePath(root, home);
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL",
    );
    if (path !== ":memory:") {
      if (process.platform !== "win32") chmodSync(path, 0o600);
      enableWal(db);
    }
    const version = () => {
      const current = Number(
        db.prepare("PRAGMA user_version").get()!.user_version,
      );
      if (current > schema.length) throw Error("A newer Dovetail is required");
      return current;
    };
    if (version() < schema.length) {
      // The backup reader reopens the path. Reject replacement files and
      // unsafe sidecars introduced while waiting for the writer lock.
      const identity = () =>
        path === ":memory:" ? undefined : historyIdentity(root, dirname(path));
      const expected = identity();
      const checkPath = () => {
        if (identity() !== expected) throw Error("History database changed");
      };
      db.exec("BEGIN IMMEDIATE");
      checkPath();
      // Another opener may have upgraded the database while we waited.
      const current = version();
      if (current > 0 && current < schema.length && path !== ":memory:")
        backupHistory(path, current, checkPath);
      for (let i = current; i < schema.length; i++) {
        const migration = schema[i]!;
        if (typeof migration === "string") db.exec(migration);
        else migration(db);
        db.exec("PRAGMA user_version=" + (i + 1));
      }
      db.exec("COMMIT");
    }
    if (db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok")
      throw Error("Database recovery check failed");
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}
