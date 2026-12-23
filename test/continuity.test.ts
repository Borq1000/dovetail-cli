import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store/index.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "dt-memory-"));
  const home = join(dir, "state"),
    root = join(dir, "workspace"),
    peer = join(dir, "other");
  mkdirSync(root);
  mkdirSync(peer);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return { root, home, peer };
}
test("G06 N05 six compactions and restarts preserve decisions, refusals, changes of plan and test outcomes", (t) => {
  const { root, home } = fixture(t);
  let db = new Store(root, home);
  try {
    const { id } = db.create("a");
    db.append(id, "goal.updated", {
      objective: "Repair csv",
      constraints: ["No schema changes"],
      acceptanceChecks: ["npm test"],
    });
    db.append(id, "message.user", { content: "Do not remove the fallback" });
    for (let i = 1; i <= 6; i++) {
      for (const text of [
        "Архитектура согласована ADR",
        "Вариант отменён ALT",
        "Pure JS only DEC",
        "No parallelism FOCUS",
        "Next step STEP",
      ]) {
        db.append(id, "message.assistant", { content: text + "_" + i });
      }
      for (const exitCode of [1, 0]) {
        db.append(id, "tool.result", {
          name: "test",
          ok: exitCode === 0,
          check: {
            command: "npm test",
            summary: (exitCode ? "failed_attempt_" : "passed_attempt_") + i,
            exitCode,
            revision: "v" + i,
          },
          content: "logs ".repeat(1200),
        });
      }
      const before = db.context(id);
      const compact = db.compact(id, "FOCUS");
      assert.ok(Buffer.byteLength(compact.text) < Buffer.byteLength(before));
      db.close();
      db = new Store(root, home);
      assert.equal(db.resume().id, id);
      const ctx = db.context(id);
      assert.equal(ctx, compact.text);
      assert.match(ctx, /No schema changes/);
      assert.match(ctx, /Do not remove the fallback/);
      for (let j = 1; j <= i; j++)
        for (const marker of [
          "ADR",
          "ALT",
          "DEC",
          "FOCUS",
          "STEP",
          "failed_attempt",
          "passed_attempt",
        ])
          assert.ok(
            ctx.includes(marker + "_" + j),
            marker + "_" + j + " missing after " + i,
          );
      assert.throws(() => db.compact(id), /No new events/);
      assert.equal(db.context(id), ctx);
    }
    assert.equal(db.fit(id, 100).overflow, true);
    db.transfer(id, "b", "Public");
    assert.equal(db.context(id), "context.reset Public");
  } finally {
    db.close();
  }
});
test("G06 a too-large auto compact never replaces the last good summary", () => {
  const db = new Store(process.cwd(), ":memory:");
  try {
    const { id } = db.create("a");
    db.append(id, "message.user", { content: "Keep all pinned instructions" });
    db.append(id, "tool.result", {
      name: "read_file",
      ok: true,
      content: "x".repeat(9000),
    });
    const first = db.compact(id);
    db.append(id, "message.user", { content: "pin".repeat(1000) });
    db.append(id, "tool.result", {
      name: "read_file",
      ok: true,
      content: "x".repeat(9000),
    });
    const next = db.fit(id, 1024);
    assert.equal(next.overflow, true);
    assert.deepEqual(db.summary(id), first);
    assert.ok(db.context(id).includes("pin".repeat(1000)));
  } finally {
    db.close();
  }
});

test("R04 eight memory scopes, optimistic edits, recipient grant invalidation, redaction and deletion", (t) => {
  const { root, home, peer } = fixture(t);
  const db = new Store(root, home, (v) => v.replaceAll("PRIVATE", "[masked]"));
  const other = new Store(peer, home);
  try {
    const { id } = db.create("one");
    const b = other.create("one");
    const k = db.knowledge;
    const attrs = {
      agent: "qa",
      team: "dev",
      task: "T1",
      recipient: "endpoint A",
    };
    for (const scope of [
      "agent:qa",
      "team:dev",
      "task:T1",
      "global",
      "project",
      "decision",
      "session",
      "knowledge",
    ]) {
      const f = k.add(
        id,
        scope,
        "PRIVATE " + scope,
        scope === "decision"
          ? { reason: "more stable", alternative: "custom" }
          : {},
      );
      assert.match(f.text, /masked/);
      assert.doesNotMatch(JSON.stringify(k.list(id)), /PRIVATE/);
      k.pin(id, f, "endpoint A");
    }
    assert.equal(k.pins(id, "endpoint A").length, 8);
    assert.equal(k.context(id, attrs).length, 3);
    assert.deepEqual(
      k
        .context(id, attrs)
        .map(
          (line) => JSON.parse(line.slice("Pinned user memory ".length)).scope,
        ),
      ["agent:qa", "team:dev", "task:T1"],
    );
    assert.equal(
      k.context(id, { ...attrs, agent: "other", team: "other", task: "other" })
        .length,
      0,
    );
    assert.equal(k.context(id, { recipient: "endpoint A" }).length, 5);
    assert.equal(k.context(id, { ...attrs, recipient: "wrong" }).length, 0);
    assert.equal(other.knowledge.list(b.id).length, 1);
    assert.equal(other.knowledge.context(b.id, attrs).length, 0);
    const global = k.list(id).find((f) => f.scope === "global")!;
    other.knowledge.pin(b.id, global, "endpoint A");
    assert.equal(
      other.knowledge.context(b.id, { recipient: attrs.recipient }).length,
      1,
    );
    const replaced = k.edit(id, global, "New");
    assert.equal(replaced.version, 2);
    assert.equal(
      other.knowledge.context(b.id, { recipient: attrs.recipient }).length,
      0,
    );
    assert.throws(() => other.knowledge.edit(b.id, global, "Race"), /changed/);
    assert.equal(other.knowledge.context(b.id, attrs).length, 0);
    k.remove(id, replaced);
    assert.deepEqual(other.knowledge.list(b.id), []);
    const fork = db.fork(id);
    assert.equal(
      k.list(fork.id).some((f) => f.scope === "session"),
      false,
    );
    assert.equal(k.context(fork.id, attrs).length, 0);
    db.transfer(id, "two", "empty");
    assert.deepEqual(k.context(id, attrs), []);
    db.transfer(id, "one", "empty");
    assert.deepEqual(k.context(id, attrs), []);
    db.forgetProject();
    assert.deepEqual(k.list(db.create("one").id), []);
  } finally {
    db.close();
    other.close();
  }
});
test("R04 automatic project status only when enabled, saved across restarts without project files", (t) => {
  const { root, home } = fixture(t);
  let db = new Store(root, home);
  try {
    const { id } = db.create("one");
    db.append(id, "goal.updated", {
      objective: "import CSV",
      constraints: ["local only"],
    });
    assert.equal(db.knowledge.status().enabled, false);
    db.knowledge.toggle(id, true);
    db.append(id, "task.queue", {
      id: "t1",
      objective: "fix parser",
      state: "queued",
      dependencies: ["t0"],
    });
    db.append(id, "project.note", { field: "architecture", text: "Modular" });
    db.append(id, "tool.result", {
      name: "test",
      content: "PRIVATE OUTPUT",
      ok: false,
      check: {
        summary: "2 failed",
        command: "npm test",
        revision: "abc",
        exitCode: 1,
      },
    });
    db.close();
    db = new Store(root, home);
    db.resume();
    const status = JSON.stringify(db.knowledge.status());
    for (const key of [
      "import CSV",
      "local only",
      "fix parser",
      "t0",
      "Modular",
      "2 failed",
    ])
      assert.ok(status.includes(key), key);
    assert.doesNotMatch(status, /PRIVATE OUTPUT/);
    const exported = db.knowledge.document("STATUS.md");
    assert.match(exported, /fix parser/);
    assert.throws(() => db.knowledge.document("../STATUS.md"));
    db.knowledge.toggle(id, false);
    db.append(id, "project.note", { field: "architecture", text: "ignored" });
    assert.doesNotMatch(JSON.stringify(db.knowledge.status()), /ignored/);
    assert.deepEqual(readdirSync(root), []);
    db.forget(id);
    assert.doesNotMatch(JSON.stringify(db.knowledge.status()), /fix parser/);
  } finally {
    db.close();
  }
});

import { Config } from "../src/config.js";
import { Broker } from "../src/broker.js";
import { memoryRecipient } from "../src/store/memory.js";
import { knowledgeCommand } from "../src/store/commands.js";
import { readFileSync, writeFileSync } from "node:fs";

test("R04 confirmed commands, version conflicts, expiry and trust changes while previewing", async (t) => {
  const { root, home } = fixture(t);
  const db = new Store(root, home);
  try {
    const s = db.create("demo", "build"),
      c = new Config(home, db.root);
    let allow = true,
      revoke = false;
    const previews: string[] = [];
    const broker = new Broker(
      c,
      db,
      s.id,
      async (text) => {
        previews.push(text);
        if (revoke) c.trust(false);
        return allow;
      },
      "workspace",
    );
    const run = (cmd: string, arg: string) =>
      knowledgeCommand(cmd, arg, s, broker, new AbortController().signal);
    await assert.rejects(run("autostatus", "on"), /requires trust/);
    c.trust(true);
    await run("memory", "save decision Rust | No runtime | Python");
    const fact = db.knowledge.list(s.id)[0];
    assert.equal(fact.reason, "No runtime");
    const main = { recipient: memoryRecipient("demo") };
    assert.deepEqual(db.knowledge.context(s.id, main), []);
    await run("memory", "pin " + fact.id);
    assert.match(db.knowledge.context(s.id, main)[0], /No runtime/);
    await run("memory", "edit " + fact.id + " Go | Lower latency | Rust");
    assert.equal(db.knowledge.context(s.id, main).length, 0);
    await run("memory", "withdraw " + fact.id);
    await assert.rejects(run("memory", "pin " + fact.id), /Inactive/);
    await run("memory", "forget " + fact.id);
    await assert.rejects(
      run("memory", "save knowledge --days=0 expires"),
      /Expiration/,
    );
    await run("autostatus", "on");
    await run("project", "set description Hello");
    await run("project", "export PROJECT.md");
    const path = join(root, "PROJECT.md");
    assert.match(readFileSync(path, "utf8"), /Hello/);
    assert.ok(
      previews.some((x) => x.includes("diff") && x.includes("PROJECT.md")),
    );
    await run("project", "set description Bye");
    await run("project", "export PROJECT.md");
    assert.match(readFileSync(path, "utf8"), /Bye/);
    writeFileSync(path, "manual");
    await assert.rejects(run("project", "export PROJECT.md"), /Preserve/);
    assert.equal(readFileSync(path, "utf8"), "manual");
    allow = false;
    await assert.rejects(run("project", "export STATUS.md"), /approved/);
    allow = true;
    revoke = true;
    await assert.rejects(run("project", "export MEMORY.md"), /trust/);
    assert.deepEqual(readdirSync(root), ["PROJECT.md"]);
  } finally {
    db.close();
  }
});

import { DatabaseSync } from "node:sqlite";
test("R04 v3 project memory migrates once without inheriting egress grants", (t) => {
  const { root, home } = fixture(t);
  let db = new Store(root, home);
  const { id } = db.create("demo");
  db.remember("Legacy note");
  db.close();
  const sql = new DatabaseSync(join(home, "history.sqlite"));
  sql.exec("PRAGMA user_version=3");
  sql.close();
  for (let n = 0; n < 2; n++) {
    db = new Store(root, home);
    try {
      assert.equal(db.resume(id).id, id);
      const fields = db.knowledge.list(id);
      assert.equal(fields.length, 1);
      assert.equal(fields[0].text, "Legacy note");
      assert.deepEqual(db.memory(), []);
      assert.deepEqual(
        db.knowledge.context(id, { recipient: memoryRecipient("demo") }),
        [],
      );
    } finally {
      db.close();
    }
  }
  assert.ok(
    readdirSync(home).some((f) => f.includes(".v3.") && f.endsWith(".bak")),
  );
});
test("G06 a changed objective preserves original intent separately and retires superseded constraints", () => {
  const db = new Store(process.cwd(), ":memory:");
  try {
    const { id } = db.create("demo");
    db.append(id, "goal.updated", {
      objective: "Original",
      constraints: ["only for original task"],
    });
    db.append(id, "tool.result", {
      name: "read_file",
      ok: true,
      content: "abcdef".repeat(2000),
    });
    db.compact(id);
    db.append(id, "goal.updated", {
      objective: "Current",
      constraints: ["new instruction"],
    });
    db.append(id, "tool.result", {
      name: "read_file",
      ok: true,
      content: "abcdef".repeat(2000),
    });
    const summary = db.compact(id);
    assert.equal(summary.initialObjective, "Original");
    assert.doesNotMatch(summary.text, /only for original task/);
    assert.match(summary.text, /new instruction/);
  } finally {
    db.close();
  }
});

test("F210 enabling autostatus again never backfills the disabled interval", (t) => {
  const { home, root } = fixture(t);
  let db = new Store(root, home);
  try {
    const { id } = db.create("demo");
    db.knowledge.toggle(id, true);
    db.append(id, "goal.updated", { objective: "included" });
    db.knowledge.toggle(id, false);
    db.append(id, "goal.updated", { objective: "OFF_RECORD_421" });
    db.append(id, "task.queue", {
      id: "sensitive",
      objective: "OFF_RECORD_785",
      state: "queued",
    });
    db.close();
    db = new Store(root, home);
    db.resume(id);
    db.knowledge.toggle(id, true);
    db.append(id, "project.note", { field: "next", text: "follow-up" });
    const view = db.knowledge.document("STATUS.md");
    assert.doesNotMatch(view, /OFF_RECORD/);
    assert.match(view, /included/);
    assert.match(view, /follow-up/);
  } finally {
    db.close();
  }
});

test("F210 F211 F214 v7 references and v8 pause survive upgrade, deletion of the last tracked session and restart", (t) => {
  const { root, home } = fixture(t);
  let db = new Store(root, home);
  const { id } = db.create("demo");
  db.knowledge.toggle(id, true);
  db.append(id, "project.note", { field: "description", text: "Legacy setup" });
  db.knowledge.toggle(id, false);
  db.close();
  // Reconstruct the v7 layout in this disposable database. Old notes alone
  // didn't set meaningful, and a disabled workspace had no pause marker.
  const file = join(home, "history.sqlite");
  const legacy = new DatabaseSync(file);
  legacy.exec(
    "DROP TABLE project_paused; UPDATE sessions SET meaningful=0; PRAGMA user_version=7",
  );
  legacy.close();
  db = new Store(root, home);
  try {
    assert.equal(db.resume().id, id);
    assert.equal(db.knowledge.enabled, false);
    assert.equal(db.knowledge.status().description, "Legacy setup");
    const second = db.create("demo").id;
    db.append(second, "goal.updated", { objective: "OFF_RECORD_BEFORE_ON" });
    db.knowledge.toggle(second, true);
    assert.equal(db.knowledge.status().goal, undefined);
    db.knowledge.toggle(second, false);
    db.forget(id);
    db.append(second, "goal.updated", { objective: "OFF_RECORD_EMPTY" });
    db.close();
    db = new Store(root, home);
    db.resume(second);
    db.knowledge.toggle(second, true);
    db.append(second, "project.issue", {
      id: "after",
      text: "Tracked after restart",
      state: "open",
    });
    const view = db.knowledge.document("STATUS.md");
    assert.doesNotMatch(view, /Legacy setup|OFF_RECORD/);
    assert.match(view, /Tracked after restart/);
    assert.deepEqual(readdirSync(root), []);
    assert.equal(
      readdirSync(home).filter((f) => f.includes(".v7.") && f.endsWith(".bak"))
        .length,
      1,
    );
  } finally {
    db.close();
  }
});

test("F211 F213 issue resolution spans sessions and export rechecks both data and operator edits", async (t) => {
  const { root, home } = fixture(t);
  const db = new Store(root, home);
  const config = new Config(home, db.root);
  config.trust(true);
  try {
    const author = db.create("demo", "build");
    const reviewer = db.create("demo", "build");
    const file = join(root, "ROADMAP.md");
    const run = (
      s: typeof author,
      arg: string,
      preview?: (text: string) => void,
    ) =>
      knowledgeCommand(
        "project",
        arg,
        s,
        new Broker(
          config,
          db,
          s.id,
          async (text) => {
            assert.doesNotMatch(text, /LOCAL_PRIVATE/);
            preview?.(text);
            return true;
          },
          "workspace",
        ),
        new AbortController().signal,
      );
    db.knowledge.toggle(author.id, true);
    for (const scope of ["session", "global", "team:a", "agent:a", "task:a"]) {
      db.knowledge.add(author.id, scope, "LOCAL_PRIVATE_" + scope);
    }
    await run(author, "issue add Missing column");
    const issue = db.knowledge.status().issues[0];
    await run(reviewer, "issue close " + issue.id + " Restored schema");
    await assert.rejects(
      run(author, "issue close " + issue.id + " Again"),
      /open issue/,
    );
    const closed = db.knowledge.status().issues[0];
    assert.equal(closed.state, "closed");
    assert.equal(closed.resolution, "Restored schema");
    assert.deepEqual(closed.closedBy, {
      session: reviewer.id,
      seq: 1,
      time: db.events(reviewer.id)[0].time,
    });
    for (const path of [
      "STATUS.md",
      "MEMORY.md",
      "DECISIONS.md",
      "PROJECT.md",
      "ROADMAP.md",
    ])
      assert.doesNotMatch(db.knowledge.document(path), /LOCAL_PRIVATE/);
    await assert.rejects(
      run(author, "export ROADMAP.md", () => {
        db.append(reviewer.id, "project.note", {
          field: "next",
          text: "Check parser",
        });
      }),
      /changed during approval/,
    );
    assert.deepEqual(readdirSync(root), []);
    await run(author, "export ROADMAP.md");
    assert.match(readFileSync(file, "utf8"), /Restored schema/);
    await run(author, "set next Check importer");
    await assert.rejects(
      run(author, "export ROADMAP.md", () =>
        writeFileSync(file, "Manual edit while reviewing"),
      ),
      /conflict|changed/i,
    );
    assert.equal(readFileSync(file, "utf8"), "Manual edit while reviewing");
    assert.deepEqual(db.outstanding(), []);
  } finally {
    db.close();
  }
});

test("F211 F212 F213 track separate issues, tasks and historical checks, protect five exports on restart", async (t) => {
  const { home, root } = fixture(t);
  let db = new Store(root, home),
    session = db.create("demo", "build"),
    approve = true;
  const config = new Config(home, root);
  config.trust(true);
  const run = (arg: string, name = "project") =>
    knowledgeCommand(
      name,
      arg,
      session,
      new Broker(config, db, session.id, async () => approve, "workspace"),
      new AbortController().signal,
    );
  const paths = [
    "STATUS.md",
    "PROJECT.md",
    "ROADMAP.md",
    "DECISIONS.md",
    "MEMORY.md",
  ];
  try {
    await run("on", "autostatus");
    for (const field of [
      "description Editor",
      "architecture Plugin host",
      "stage Integration",
      "next Verify rollback",
    ])
      await run("set " + field);
    await run("issue add Retry timeout");
    await run("issue add Incorrect count");
    const [issue] = (db.knowledge.status() as any).issues;
    await run("issue close " + issue.id + " Corrected timeout");
    await assert.rejects(
      run("issue close " + issue.id + " Repeat"),
      /open issue/,
    );
    await run(
      "save decision SQLite | local recovery | remote database",
      "memory",
    );
    await run("save project Keep protected tests offline", "memory");
    db.append(session.id, "goal.updated", {
      objective: "Fix editor",
      constraints: ["No upload"],
    });
    for (const [id, state, objective] of [
      ["p", "completed", "Read notes"],
      ["q", "queued", "Test editor"],
    ])
      db.append(session.id, "task.queue", { id, state, objective });
    db.append(session.id, "tool.result", {
      check: {
        command: "npm test",
        summary: "Initial run",
        revision: "old",
        exitCode: 0,
      },
    });
    assert.deepEqual(readdirSync(root), []);
    approve = false;
    for (const path of paths)
      await assert.rejects(run("export " + path), /approved/);
    assert.deepEqual(readdirSync(root), []);
    approve = true;
    for (const path of paths) await run("export " + path);
    const id = session.id;
    db.close();
    db = new Store(root, home);
    session = db.resume(id);
    const view = (await run("status")) as any;
    assert.equal(view.description, "Editor");
    assert.equal(view.architecture, "Plugin host");
    assert.equal(view.stage, "Integration");
    assert.equal(view.goal, "Fix editor");
    assert.deepEqual(view.constraints, ["No upload"]);
    assert.equal(view.next, "Verify rollback");
    assert.deepEqual(
      view.issues.map((v: any) => [v.text, v.state, v.resolution]),
      [
        ["Retry timeout", "closed", "Corrected timeout"],
        ["Incorrect count", "open", undefined],
      ],
    );
    assert.ok(view.issues[0].closedBy.seq > view.issues[0].source.seq);
    assert.equal(view.decisions[0].text, "SQLite");
    // The historical record has no receipt. A live status cannot credit it.
    assert.deepEqual(
      view.tasks.map((v: any) => v.state),
      ["stale", "queued"],
    );
    assert.equal(view.tasks[0].recordedState, "completed");
    assert.equal(db.knowledge.status().tasks[0].state, "completed");
    assert.equal(view.checks[0].stale, true);
    assert.equal(view.checks[0].historical, true);
    assert.equal(view.checks[0].revision, "old");
    for (const path of paths)
      assert.equal(
        readFileSync(join(root, path), "utf8"),
        db.knowledge.document(path),
      );
    await run("set goal Next release");
    await run("save decision Rollback | Safety | Retry", "memory");
    await run("save project New project note", "memory");
    for (const path of paths) {
      const file = join(root, path);
      const original = readFileSync(file, "utf8");
      await run("export " + path);
      assert.notEqual(readFileSync(file, "utf8"), original);
      assert.equal(readFileSync(file, "utf8"), db.knowledge.document(path));
      writeFileSync(file, "Manual update");
      await assert.rejects(run("export " + path), /Preserve/);
      assert.equal(readFileSync(file, "utf8"), "Manual update");
    }
    await run("off", "autostatus");
    await assert.rejects(run("issue add another"), /autostatus/);
    assert.equal((db.knowledge.status() as any).issues.length, 2);
  } finally {
    db.close();
  }
});
