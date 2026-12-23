import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  linkSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { open } from "../src/store/schema.js";

function legacyHistory(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-upgrade-")));
  const root = join(base, "project");
  const home = join(base, "state");
  mkdirSync(root);
  const legacy = open(root, home);
  t.after(() => {
    if (legacy.isOpen) legacy.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  legacy.exec(`
    DROP TABLE project_paused; DROP TABLE project_spend;
    DROP TABLE completion_holds; DROP TABLE project_refs;
    DROP TABLE project_tracking; DROP TABLE fact_pins; DROP TABLE facts;
    PRAGMA user_version=3;
  `);
  return {
    home,
    root,
    legacy,
    start: () => open(root, home),
    backups: () =>
      readdirSync(home)
        .filter((f) => f.endsWith(".bak"))
        .map((f) => join(home, f)),
  };
}

// Schedule the other connection precisely after the optimistic version read
// and before the migration lock. All SQL, transactions and files are real.
function beforeMigrationLock(t: TestContext, action: () => void) {
  const exec = DatabaseSync.prototype.exec;
  let pending = true;
  t.mock.method(
    DatabaseSync.prototype,
    "exec",
    function (this: DatabaseSync, sql: string) {
      if (pending && sql === "BEGIN IMMEDIATE") {
        pending = false;
        action();
      }
      exec.call(this, sql);
    },
  );
}

test("History upgrade backs up the final committed legacy write before migrating it", (t) => {
  const { legacy, start, backups } = legacyHistory(t);
  legacy.exec(
    "BEGIN IMMEDIATE; INSERT INTO memory VALUES ('project','late note')",
  );
  beforeMigrationLock(t, () => legacy.exec("COMMIT"));
  start().close();
  assert.equal(
    legacy
      .prepare("SELECT json_extract(body,'$.text') AS text FROM facts")
      .get()?.text,
    "late note",
  );
  assert.equal(backups().length, 1);
  const saved = new DatabaseSync(backups()[0], { readOnly: true });
  try {
    assert.equal(saved.prepare("PRAGMA user_version").get()?.user_version, 3);
    assert.equal(
      saved.prepare("SELECT text FROM memory").get()?.text,
      "late note",
    );
  } finally {
    saved.close();
  }
});

test("History upgrade produces one backup when a competing opener finishes first", (t) => {
  const { legacy, start, backups } = legacyHistory(t);
  legacy.exec("INSERT INTO memory VALUES ('project','one note')");
  beforeMigrationLock(t, () => start().close());
  start().close();
  assert.equal(legacy.prepare("SELECT count(*) AS n FROM facts").get()?.n, 1);
  assert.equal(backups().length, 1);
});

test("History opener rejects a newer version committed while waiting for migration", (t) => {
  const { legacy, start, backups } = legacyHistory(t);
  beforeMigrationLock(t, () => legacy.exec("PRAGMA user_version=999"));
  assert.throws(() => start().close(), /newer Dovetail/);
  assert.equal(legacy.prepare("PRAGMA user_version").get()?.user_version, 999);
  assert.equal(backups().length, 0);
});

test("History opener rechecks the database path after waiting for the migration lock", (t) => {
  const { legacy, start, home, backups } = legacyHistory(t);
  const alias = join(home, "other.sqlite");
  beforeMigrationLock(t, () => linkSync(join(home, "history.sqlite"), alias));
  try {
    assert.throws(() => start().close(), /Unsafe database path/);
    assert.equal(backups().length, 0);
    assert.equal(legacy.prepare("PRAGMA user_version").get()?.user_version, 3);
  } finally {
    unlinkSync(alias);
  }
  start().close();
});

test("A failed history backup leaves the original intact and publishes no empty backup", (t) => {
  const { legacy, start, backups } = legacyHistory(t);
  // The reader cannot recreate an index using a connection-local function.
  legacy.function("legacy_fn", { deterministic: true }, (value) => value);
  legacy.exec(`
    PRAGMA trusted_schema=ON;
    INSERT INTO memory VALUES ('project','keep');
    CREATE INDEX legacy_index ON memory(legacy_fn(text));
  `);
  assert.throws(() => start().close(), /legacy_fn/);
  assert.equal(backups().length, 0);
  assert.equal(legacy.prepare("PRAGMA user_version").get()?.user_version, 3);
  assert.equal(legacy.prepare("SELECT text FROM memory").get()?.text, "keep");
  legacy.exec("DROP INDEX legacy_index");
  start().close();
  assert.equal(backups().length, 1);
});

test("History restart rolls back an interrupted migration and imports each legacy note once", (t) => {
  const { root, home, legacy, start, backups } = legacyHistory(t);
  legacy.exec("INSERT INTO memory VALUES ('project','recover')");
  legacy.close();
  const schema = new URL("../src/store/schema.js", import.meta.url);
  const crash = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      import { open } from ${JSON.stringify(schema.href)};
      import { DatabaseSync } from "node:sqlite";
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function(sql) {
        exec.call(this, sql);
        if (sql === "PRAGMA user_version=4" && this.isTransaction) process.exit(45);
      };
      open(process.argv[1], process.argv[2]).close();
    `,
      root,
      home,
    ],
    { encoding: "utf8", windowsHide: true, timeout: 15000 },
  );
  assert.equal(crash.status, 45, crash.stderr);
  assert.equal(backups().length, 1);
  const original = new DatabaseSync(join(home, "history.sqlite"));
  try {
    assert.equal(
      original.prepare("PRAGMA user_version").get()?.user_version,
      3,
    );
    assert.equal(
      original.prepare("SELECT text FROM memory").get()?.text,
      "recover",
    );
    assert.equal(
      original
        .prepare("SELECT name FROM sqlite_master WHERE name='facts'")
        .get(),
      undefined,
    );
  } finally {
    original.close();
  }
  start().close();
  const restarted = start();
  try {
    assert.equal(
      restarted.prepare("SELECT count(*) AS n FROM facts").get()?.n,
      1,
    );
    assert.equal(
      restarted
        .prepare("SELECT json_extract(body,'$.text') AS text FROM facts")
        .get()?.text,
      "recover",
    );
    assert.equal(
      restarted.prepare("PRAGMA integrity_check").get()?.integrity_check,
      "ok",
    );
  } finally {
    restarted.close();
  }
});
