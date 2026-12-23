import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  writeFileSync,
  rmSync,
  realpathSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Broker } from "../src/broker.js";
import { ApprovalBook, type GrantRequest } from "../src/security/approvals.js";
import {
  hookCommand,
  attachHooks,
  assertPrompt,
} from "../src/extensions/hooks.js";
import { Config, hash, atomic } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { FileTools } from "../src/tools/index.js";
import { AgentRegistry } from "../src/runtime/registry.js";
import { Mcp } from "../src/mcp/index.js";
import { DatabaseSync } from "node:sqlite";

function fixture(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-ident-")));
  const home = join(base, "state"),
    root = join(base, "root"),
    old = join(base, "old");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(root);
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  return {
    root,
    home,
    swap() {
      renameSync(root, old);
      mkdirSync(root);
    },
    restore() {
      renameSync(root, join(base, "other"));
      renameSync(old, root);
    },
  };
}
const yes = async () => true;
test("G01/G06 re-trusting a replacement at the same path cannot expose another project's sessions, memory or files", async (t) => {
  const { root, home, swap, restore } = fixture(t);
  const c = new Config(home, root);
  c.trust(true);
  const db = new Store(root, home);
  const { id } = db.create("demo");
  db.append(id, "message.user", { content: "MARKER_OF_OLD_PROJECT" });
  db.remember("unshared");
  atomic(join(home, "hooks.json"), {
    version: 1,
    rules: [
      { event: "UserPromptSubmit", action: "deny", contains: "private-hook" },
    ],
  });
  await hookCommand(new Broker(c, db, id, yes, "ask"), "enable user");
  assert.throws(() => assertPrompt(db, id, "private-hook"), /denied/);
  db.knowledge.add(id, "project", "Do not transfer");
  db.knowledge.toggle(id, true);
  const tools = new FileTools(root, home, id);
  tools
    .prepare("create_file", { path: "old.txt", content: "old code" })
    .apply();
  await new AgentRegistry(c).command(
    'create parser {"mode":"review","instructions":"Read parser"}',
    yes,
  );
  const mcp = new Mcp(home, yes, { project: root });
  await mcp.command(
    '--project add local {"url":"http://127.0.0.1:7760/mcp"}',
    AbortSignal.timeout(10000),
  );
  db.close();
  swap();
  const next = new Config(home, root);
  assert.equal(next.trusted, false);
  next.trust(true);
  const other = new Store(root, home);
  try {
    assert.throws(() => other.resume(id), /session/);
    assert.deepEqual(other.list(), []);
    assert.deepEqual(other.memory(), []);
    assert.equal(other.knowledge.enabled, false);
    const fresh = other.create("demo");
    assert.deepEqual(other.knowledge.list(fresh.id), []);
    attachHooks(next, other, fresh.id);
    assert.doesNotThrow(() => assertPrompt(other, fresh.id, "private-hook"));
    assert.doesNotMatch(new FileTools(root, home, id).diff(), /old code/);
    assert.throws(() => new AgentRegistry(next).get("parser"));
    assert.doesNotMatch(
      JSON.stringify(
        await new Mcp(home, yes, { project: root }).command(
          "list",
          AbortSignal.timeout(10000),
        ),
      ),
      /7760|local/,
    );
    other.forgetProject();
  } finally {
    other.close();
  }
  restore();
  const original = new Config(home, root);
  original.trust(true);
  const recovered = new Store(root, home);
  try {
    assert.equal(recovered.resume(id).id, id);
    assert.match(recovered.context(id), /MARKER_OF_OLD_PROJECT/);
    assert.equal(recovered.knowledge.enabled, true);
    assert.match(new FileTools(root, home, id).diff(), /old code/);
    assert.equal(new AgentRegistry(original).get("parser").name, "parser");
  } finally {
    recovered.close();
  }
});
test("G01 already-open handles cannot act on a different physical root", (t) => {
  const { root, home, swap } = fixture(t);
  const config = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  try {
    const { id } = db.create("demo");
    const tools = new FileTools(root, home, id);
    tools
      .prepare("create_file", { path: "a.txt", content: "do not delete" })
      .apply();
    const request: GrantRequest = { name: "test", action: "exact" };
    const grants = new ApprovalBook(home, root);
    const grant = config.trustVersion;
    grants.save("project", grant, request, []);
    swap();
    writeFileSync(join(root, "a.txt"), "do not delete");
    new Config(home, root).trust(true);
    assert.equal(config.trusted, false);
    assert.throws(() => request.beforeStart!(), /identity|changed/);
    assert.equal(
      new ApprovalBook(home, root).consume(grant, {
        name: "test",
        action: "exact",
      }),
      undefined,
    );
    assert.throws(() => config.trust(true), /identity|changed/);
    assert.throws(() => db.resume(id), /identity|changed/);
    assert.throws(() => tools.undo(), /identity|changed/);
  } finally {
    db.close();
  }
});
test("Legacy trust evidence binds old path-only SQL state before any new trust grant", (t) => {
  const { root, home, swap, restore } = fixture(t);
  const stat = statSync(root, { bigint: true });
  const legacy = hash([root, stat.dev, stat.ino, stat.birthtimeNs].join("|"));
  const c = new Config(home, root);
  atomic(c.trustFile, { identity: legacy, generation: "legacy-grant" });
  const db = new Store(root, home);
  const { id } = db.create("demo");
  db.append(id, "message.user", { content: "confidential" });
  db.close();
  const sql = new DatabaseSync(join(home, "history.sqlite"));
  try {
    assert.equal(
      sql.prepare("SELECT workspace FROM sessions WHERE id=?").get(id)!
        .workspace,
      root,
    );
  } finally {
    sql.close();
  }
  swap();
  const replacement = new Config(home, root);
  replacement.trust(true);
  const other = new Store(root, home);
  try {
    assert.throws(() => other.resume(id), /session/);
  } finally {
    other.close();
  }
  replacement.trust(false);
  restore();
  const verified = new Config(home, root);
  verified.trust(true);
  const old = new Store(root, home);
  try {
    assert.equal(old.resume(id).id, id);
    assert.match(old.context(id), /confidential/);
  } finally {
    old.close();
  }
});

test("F260 anonymized project spend migrates legacy paths once and follows the original owner", (t) => {
  const { root, home, swap, restore } = fixture(t);
  const stat = statSync(root, { bigint: true });
  const identity = hash([root, stat.dev, stat.ino, stat.birthtimeNs].join("|"));
  const c = new Config(home, root);
  atomic(c.trustFile, { identity, generation: "legacy-grant" });
  new Store(root, home).close();
  const sql = new DatabaseSync(join(home, "history.sqlite"));
  try {
    sql.prepare("INSERT INTO project_spend VALUES (?,?,2,30)").run(root, "USD");
    sql.exec("PRAGMA user_version=6");
    let db = new Store(root, home);
    const { id } = db.create("private");
    const usage = { input: 20, output: 0 };
    db.settle(
      db.reserve(id, "private", usage, {
        currency: "USD",
        input: 1,
        output: 3,
      }),
      usage,
    );
    db.forget(id);
    db.close();
    const totals = sql.prepare("SELECT * FROM project_spend").all();
    assert.equal(totals.length, 1);
    assert.notEqual(totals[0].workspace, root);
    assert.equal(totals[0].spent, 50);
    // The package smoke test simulates v1 while keeping newer auxiliary tables.
    sql.exec(
      "DROP TABLE budget_members; DROP TABLE budget_limits; DROP TABLE ledger; PRAGMA user_version=1",
    );
    swap();
    const replacement = new Config(home, root);
    replacement.trust(true);
    db = new Store(root, home);
    assert.deepEqual(db.projectSpend(db.create("replacement").id).rows, []);
    db.forgetProject();
    db.close();
    replacement.trust(false);
    restore();
    new Config(home, root).trust(true);
    db = new Store(root, home);
    try {
      const report = db.projectSpend(db.create("old").id).rows;
      assert.equal(report[0].spentMicros, 50);
      assert.equal(report[0].anonymizedCalls, 3);
      db.forgetProject();
      assert.deepEqual(sql.prepare("SELECT * FROM project_spend").all(), []);
    } finally {
      db.close();
    }
  } finally {
    sql.close();
  }
});

test("Unknown legacy state is preserved without automatic adoption on first trust", (t) => {
  const { root, home } = fixture(t);
  const db = new Store(root, home);
  db.close();
  const sql = new DatabaseSync(join(home, "history.sqlite"));
  try {
    sql
      .prepare(
        "INSERT INTO sessions(id,workspace,name,profile,mode,meaningful,updated) VALUES(?,?,?,?,?,1,1)",
      )
      .run("legacy", root, "historic", "demo", "plan");
    const config = new Config(home, root);
    config.trust(true);
    const current = new Store(root, home);
    try {
      assert.deepEqual(current.list(), []);
      current.forgetProject();
      assert.equal(
        sql.prepare("SELECT name FROM sessions WHERE id=?").get("legacy")!.name,
        "historic",
      );
    } finally {
      current.close();
    }
  } finally {
    sql.close();
  }
});
