import { workspaceKey } from "../src/security/workspace.js";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Store, BudgetError, price } from "../src/store/index.js";
import { FileTools } from "../src/tools/index.js";
import { sha } from "../src/tools/files.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";

function fixture(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), "dovetail история "));
  const root = join(path, "root"),
    home = join(path, "state");
  mkdirSync(root);
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return { root, home, path };
}

test("A18 manual reconciliation is owner-only, idle-only, atomic and redacted", (t) => {
  const { root, home } = fixture(t);
  const a = new Store(root, home);
  const b = new Store(root, home);
  try {
    const { id } = a.create("glm");
    const branch = b.fork(id);
    const tariff = { currency: "EUR", input: 2, output: 4, cached: 1 };
    const reserved = { input: 100, output: 20 };
    const key = a.reserve(id, "glm", reserved, tariff);
    const usage = { input: 50, output: 10, cached: 25, reasoning: 4 };
    const reconcile = () =>
      a.reconcileCharge(id, key, usage, "invoice 101 Bearer TEST_SENTINEL");
    assert.throws(reconcile, /live request/);
    assert.throws(() => a.release(id), /live request/);
    assert.throws(() => a.forget(id), /live request/);
    assert.throws(() => b.markChargeUnknown(id, key), /Read-only/);
    a.markChargeUnknown(id, key);
    assert.throws(() => a.settle(key, usage), /open reservation/);
    assert.throws(() => a.forget(id), /Reconcile pending/);
    assert.throws(
      () => b.reconcileCharge(id, key, usage, "invoice"),
      /Read-only/,
    );
    assert.throws(
      () => b.reconcileCharge(branch.id, key, usage, "invoice"),
      /pending/,
    );
    assert.throws(() => a.reconcileCharge(id, key, usage, "  "), /evidence/);
    assert.throws(
      () => a.reconcileCharge(id, key, usage, "ю".repeat(1025)),
      /evidence/,
    );
    assert.throws(
      () => a.reconcileCharge(id, key, { ...usage, reasoning: 11 }, "invoice"),
      BudgetError,
    );
    assert.throws(
      () => a.reconcileCharge(id, key, { ...usage, input: -1 }, "invoice"),
      BudgetError,
    );
    const second = a.reserve(id, "glm", reserved, tariff);
    assert.throws(reconcile, /live request/);
    a.settle(second, { input: 0, output: 0 });
    assert.equal(a.usage(id).byCurrency.EUR.reservedMicros, 280);
    assert.equal(reconcile(), 115);
    assert.equal(b.usage(branch.id).byCurrency.EUR.spentMicros, 115);
    assert.equal(a.usage(id).pending, 0);
    assert.throws(reconcile, /pending/);
    assert.throws(() => a.settle(key, usage), /reservation/);
    const charge = a.charges(id).find((c) => c.id === key)!;
    assert.deepEqual(charge.actual, usage);
    assert.deepEqual(charge.meta, {
      manual: true,
      evidence: "invoice 101 [redacted]",
    });
    assert.doesNotMatch(a.export(id), /TEST_SENTINEL/);
    assert.equal(
      a.events(id).filter((e) => e.type === "charge.reconciled").length,
      1,
    );
  } finally {
    a.close();
    b.close();
  }
});

test("A18 crashed writer leaves a hold until explicit zero-usage confirmation", (t) => {
  const { root, home } = fixture(t);
  const tariff = { currency: "EUR", input: 5, output: 5 };
  const limit = { currency: "EUR", maxCost: 0.001 };
  const request = { input: 100, output: 100 };
  const moduleUrl = new URL("../src/store/index.js", import.meta.url).href;
  const crash = spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    `
    import {Store} from '${moduleUrl}';
    const [root,home]=process.argv.slice(1);
    const db=new Store(root,home);
    const {id}=db.create("glm");
    db.append(id,'message.user',{content:'test'});
    db.reserve(id,"glm",${JSON.stringify(request)},${JSON.stringify(tariff)},${JSON.stringify(limit)});
    process.exit(91);
  `,
    root,
    home,
  ]);
  assert.equal(crash.status, 91, crash.stderr.toString());
  const next = new Store(root, home);
  try {
    const { id } = next.resume();
    const key = next.charges(id)[0].id;
    assert.throws(
      () => next.reserve(id, "glm", request, tariff, limit),
      BudgetError,
    );
    assert.equal(
      next.reconcileCharge(
        id,
        key,
        { input: 0, output: 0 },
        "Provider rejected before generation",
      ),
      0,
    );
    assert.equal(next.usage(id).pending, 0);
    assert.equal(next.usage(id).byCurrency.EUR.spentMicros, 0);
    const replacement = next.reserve(id, "glm", request, tariff, limit);
    next.settle(replacement, request);
    assert.equal(next.usage(id).byCurrency.EUR.spentMicros, 1000);
  } finally {
    next.close();
  }
});

test("A16 fork shares immutable snapshots, not the undo stack, and survives parent deletion", (t) => {
  const { root, home } = fixture(t);
  const db = new Store(root, home);
  const other = new Store(root, home);
  const { id } = db.create("glm");
  const parent = new FileTools(db.root, home, id);
  const folder = (session: string) =>
    join(home, "patches", sha(workspaceKey(home, db.root)), sha(session));
  const path = "demo.ts";
  const source = join(root, path);
  try {
    writeFileSync(source, "original");
    parent.read("read_file", { path });
    parent
      .prepare("replace_text", { path, old: "original", new: "edited" })
      .apply();
    parent.checkpoint();
    parent
      .prepare("replace_text", { path, old: "edited", new: "abandoned" })
      .apply();
    parent.undo();
    const branch = other.fork(id);
    const fork = new FileTools(db.root, home, branch.id);
    const blob = (session: string) =>
      statSync(join(folder(session), sha("original")), { bigint: true });
    assert.equal(blob(branch.id).ino, blob(id).ino);
    assert.equal(blob(id).nlink, 2n);
    assert.equal(statSync(source).nlink, 1);
    assert.match(fork.diff(), /original/);
    assert.doesNotMatch(fork.diff(), /abandoned/);
    assert.throws(() => fork.undo(), /Nothing to undo/);
    assert.throws(() => fork.redo(), /Nothing to redo/);
    db.forget(id);
    rmSync(folder(id), { recursive: true, force: true });
    assert.equal(blob(branch.id).nlink, 1n);
    assert.match(fork.diff(), /edited/);
    fork.read("read_file", { path });
    fork
      .prepare("replace_text", { path, old: "edited", new: "branch" })
      .apply();
    const nested = new FileTools(db.root, home, other.fork(branch.id).id);
    assert.match(nested.diff(), /original/);
    assert.match(nested.diff(), /branch/);
    assert.throws(() => nested.undo(), /Nothing to undo/);
    fork.undo();
    assert.equal(readFileSync(source, "utf8"), "edited");
    assert.throws(() => fork.undo(), /Nothing to undo/);
  } finally {
    db.close();
    other.close();
  }
});

test("A16 fork rejects pending or corrupt patch state and rolls back child", (t) => {
  const { root, home } = fixture(t);
  const db = new Store(root, home);
  try {
    const { id } = db.create("glm");
    const parent = new FileTools(db.root, home, id);
    parent
      .prepare("create_file", { path: "demo.ts", content: "original" })
      .apply();
    const project = join(home, "patches", sha(workspaceKey(home, db.root)));
    const before = readdirSync(project);
    const manifest = join(project, sha(id), "history.json");
    const history = JSON.parse(readFileSync(manifest, "utf8"));
    writeFileSync(
      manifest,
      JSON.stringify({
        ...history,
        pending: { kind: "edit", tx: history.done[0] },
      }),
    );
    assert.throws(() => db.fork(id), /pending patch/);
    writeFileSync(manifest, JSON.stringify(history));
    writeFileSync(join(project, sha(id), sha("original")), "corrupt");
    assert.throws(() => db.fork(id), /Invalid patch snapshot/);
    assert.deepEqual(readdirSync(project), before);
    assert.equal(db.list().length, 1);
  } finally {
    db.close();
  }
});

test("A14 abrupt process exit after effect keeps unknown and blocks repeats", (t) => {
  const { root, home } = fixture(t),
    counter = join(root, "counter");
  const url = new URL("../src/store/index.js", import.meta.url).href;
  const child = spawnSync(process.execPath, [
    "--input-type=module",
    "-e",
    `
 import {Store} from '${url}'
 import {appendFileSync} from 'node:fs'
 const [root,home,counter]=process.argv.slice(1)
 const db=new Store(root,home)
 const {id}=db.create('model')
 db.begin(id,'once',{kind:'counter',counter})
 appendFileSync(counter,'X',{flush:true})
 process.exit(91)
 `,
    root,
    home,
    counter,
  ]);
  assert.equal(child.status, 91, child.stderr.toString());
  const db = new Store(root, home);
  try {
    const { id, readOnly } = db.resume();
    assert.equal(readOnly, false);
    assert.equal(db.unknown(id)[0]!.status, "unknown");
    const repeat = (key: string) => {
      db.begin(id, key, { kind: "counter" });
      appendFileSync(counter, "X");
    };
    assert.throws(() => repeat("new"), /unknown/);
    const [{ operationId, args }] = db.unknown(id);
    const observed = readFileSync(args.counter, "utf8");
    assert.equal(observed, "X");
    db.finish(id, operationId, { observed });
    assert.throws(() => repeat("once"));
    assert.equal(readFileSync(counter, "utf8"), "X");
    assert.deepEqual(db.unknown(id), []);
    assert.equal(db.events(id).length, 3);
  } finally {
    db.close();
  }
});

test("A15 summary survives failed compaction and never crosses model boundary", (t) => {
  const { root, home } = fixture(t);
  let db = new Store(root, home);
  try {
    const { id } = db.create("Mistral");
    db.append(id, "goal.updated", {
      objective: "Исправить импорт",
      constraints: ["Не трогать схему"],
      acceptanceChecks: ["test"],
    });
    for (let i = 1; i <= 100; i++) {
      db.append(id, "state.changed", {
        state: "executing",
        reason: "verify",
        step: i,
      });
      db.append(id, "tool.result", {
        name: "test",
        content: "output ".repeat(200),
        ok: i === 100,
        check: {
          command: "npm test",
          exitCode: i === 100 ? 0 : 1,
          revision: String(i),
        },
      });
    }
    const before = db.context(id);
    const result = db.compact(id);
    assert.equal(result.to, 201);
    assert.ok(result.text.length < before.length);
    assert.throws(() => db.compact(id));
    db.close();
    db = new Store(root, home);
    db.resume();
    assert.deepEqual(db.summary(id), result);
    assert.match(db.context(id), /Не трогать схему/);
    assert.match(db.context(id), /Исправить импорт/);
    assert.match(db.context(id), /"revision":"100"/);
    db.transfer(id, "glm", "public only");
    assert.equal(db.summary(id), undefined);
    assert.equal(db.context(id), "context.reset public only");
    assert.equal(db.events(id).length, 202);
    assert.equal(db.context(db.fork(id).id), db.context(id));
  } finally {
    db.close();
  }
});
test("A16 git worktrees, clear, last, writer contention, memory and forget", (t) => {
  const { root, home, path } = fixture(t);
  const other = join(path, "другое дерево");
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=NUL",
        ...args,
      ],
      { cwd: root, stdio: "pipe" },
    );
  git("init", "-q");
  git("commit", "--allow-empty", "-m", "initial");
  git("worktree", "add", "--detach", other, "HEAD");
  const a = new Store(root, home),
    b = new Store(root, home),
    c = new Store(other, home);
  try {
    const { id } = a.create("demo");
    a.remember("use tabs");
    a.append(id, "message.user", { content: "private message" });
    const cleared = a.create("demo");
    assert.equal(a.context(cleared.id), "");
    assert.equal(a.resume().id, id);
    assert.throws(() => c.resume(id));
    assert.deepEqual(c.memory(), []);
    assert.deepEqual(b.memory(), ["use tabs"]);
    assert.equal(b.resume(id.slice(0, 8)).readOnly, true);
    assert.throws(() => b.append(id, "message.user", {}));
    const fork = b.fork(id);
    assert.equal(b.context(fork.id), a.context(id));
    b.forget(fork.id);
    a.release(id);
    assert.equal(b.resume().readOnly, false);
    b.append(id, "message.user", { content: "Bearer SECRET", password: "pw" });
    assert.doesNotMatch(b.export(id), /SECRET|pw/);
    assert.equal(b.previewForget(id).events, 2);
    b.forget(id);
    assert.throws(() => b.resume(id));
    b.forgetMemory("use tabs");
    assert.deepEqual(a.memory(), []);
  } finally {
    a.close();
    b.close();
    c.close();
  }
});

test("A18 concurrent workers share budget and settle exactly once", async (t) => {
  const db = new Store(fixture(t).root, ":memory:");
  try {
    const { id } = db.create("glm");
    const tariff = { currency: "EUR", input: 2, cached: 0.5, output: 8 };
    const usage = { input: 10000, cached: 4000, output: 1000, reasoning: 300 };
    assert.equal(price(usage, tariff), 22000);
    assert.equal(price({ input: 10, output: 0 }, { ...tariff, input: 0.1 }), 1);
    const limit = { currency: "EUR", maxCost: 0.028 };
    assert.throws(
      () => db.reserve(id, "glm", usage, undefined, limit),
      BudgetError,
    );
    const worker = async (name: string) => {
      await new Promise((resolve) => setImmediate(resolve));
      return db.reserve(id, name, usage, tariff, limit);
    };
    const results = await Promise.allSettled([worker("A"), worker("B")]);
    const winners = results.filter((r) => r.status === "fulfilled");
    assert.equal(winners.length, 1);
    const key = winners[0]!.value;
    assert.equal(db.usage(id).byCurrency.EUR!.reservedMicros, 28000);
    assert.equal(db.settle(key, usage), 22000);
    assert.throws(() => db.settle(key, usage));
    assert.equal(db.usage(id).byCurrency.EUR!.spentMicros, 22000);
    assert.equal(db.usage(id).pending, 0);
    assert.throws(
      () =>
        db.reserve(id, "glm", usage, tariff, { currency: "USD", maxCost: 20 }),
      BudgetError,
    );
  } finally {
    db.close();
  }
});
test("v1 migration backs up database and preserves events", (t) => {
  const { root, home } = fixture(t);
  const db = new Store(root, home);
  const { id } = db.create("demo");
  db.append(id, "message.user", { content: "saved" });
  db.close();
  const legacy = new DatabaseSync(join(home, "history.sqlite"));
  legacy.exec("DROP TABLE ledger; PRAGMA user_version=1");
  legacy.close();
  const next = new Store(root, home);
  try {
    assert.equal(next.resume().id, id);
    assert.match(next.context(id), /saved/);
    assert.equal(next.usage(id).calls, 0);
    const backup = new DatabaseSync(
      join(
        home,
        readdirSync(home).find((s) => s.endsWith(".bak"))!,
      ),
    );
    assert.equal(backup.prepare("PRAGMA user_version").get()!.user_version, 1);
    backup.close();
  } finally {
    next.close();
  }
});
test("fit prefers deduplication to summary and keeps only latest read version", (t) => {
  const db = new Store(fixture(t).root, ":memory:");
  try {
    const { id } = db.create("model");
    db.append(id, "message.user", { content: "No schema changes" });
    for (const hash of ["old", "new", "new"])
      db.append(id, "tool.result", {
        ok: true,
        name: "read_file",
        content: JSON.stringify({
          path: "src/main.ts",
          hash,
          start: 1,
          end: 30,
          content: "input".repeat(100),
        }),
      });
    const result = db.fit(id, 1100);
    assert.equal(result.overflow, false);
    assert.equal(result.compacted, false);
    assert.doesNotMatch(result.text, /old/);
    assert.match(result.text, /new/);
    assert.ok(result.bytes < result.originalBytes);
    const tiny = db.fit(id, 32);
    assert.equal(tiny.overflow, true);
    assert.equal(tiny.compacted, true);
    assert.match(tiny.text, /No schema changes/);
    assert.equal(db.events(id).length, 4);
  } finally {
    db.close();
  }
});
test("A18 forks share ceiling, pending and spent amounts even after deleting parent", (t) => {
  const { root, home } = fixture(t);
  const a = new Store(root, home),
    b = new Store(root, home);
  try {
    const { id } = a.create("glm");
    const limit = { currency: "EUR", maxCost: 0.01 };
    const tariff = { currency: "EUR", input: 1, output: 2 };
    const usage = { input: 10000, output: 0 };
    const { id: branch } = b.fork(id);
    a.append(id, "budget", limit);
    assert.deepEqual(b.budget(branch), limit);
    const key = a.reserve(id, "glm", usage, tariff);
    assert.equal(b.usage(branch).pending, 1);
    assert.throws(
      () =>
        b.reserve(branch, "other", usage, tariff, { ...limit, maxCost: 10 }),
      BudgetError,
    );
    a.settle(key, usage, { recipient: "sensitive endpoint" });
    a.forget(id);
    assert.equal(b.usage(branch).byCurrency.EUR!.spentMicros, 10000);
    assert.doesNotMatch(
      JSON.stringify(b.charges(branch)),
      /sensitive endpoint/,
    );
    assert.throws(() => b.reserve(branch, "other", usage, tariff), BudgetError);
    b.forgetProject();
    assert.equal(b.list().length, 0);
  } finally {
    a.close();
    b.close();
  }
});
test("v2 migration links old forks to existing charges without duplicating them", (t) => {
  const { root, home } = fixture(t);
  const db = new Store(root, home);
  const { id } = db.create("glm");
  const limit = { currency: "EUR", maxCost: 0.01 };
  db.append(id, "budget", limit);
  const branch = db.fork(id);
  const nested = db.fork(branch.id);
  const key = db.reserve(
    id,
    "glm",
    { input: 10000, output: 0 },
    { currency: "EUR", input: 1, output: 0 },
  );
  db.settle(key, { input: 10000, output: 0 });
  db.close();
  const legacy = new DatabaseSync(join(home, "history.sqlite"));
  legacy.exec(
    "DROP TABLE budget_members; DROP TABLE budget_limits; PRAGMA user_version=2",
  );
  legacy.close();
  const updated = new Store(root, home);
  try {
    assert.deepEqual(updated.budget(nested.id), limit);
    assert.equal(updated.usage(nested.id).calls, 1);
    assert.equal(updated.usage(nested.id).byCurrency.EUR!.spentMicros, 10000);
    updated.resume(nested.id);
    assert.throws(
      () =>
        updated.reserve(
          nested.id,
          "glm",
          { input: 1, output: 0 },
          { currency: "EUR", input: 1, output: 0 },
        ),
      BudgetError,
    );
  } finally {
    updated.close();
  }
});

test("A16/A18 clear does not refund spending or carry prior conversation", () => {
  const db = new Store(process.cwd(), ":memory:");
  try {
    const old = db.create("demo");
    db.append(old.id, "message.user", { content: "private user note" });
    db.append(old.id, "budget", { currency: "USD", maxCost: 0.000002 });
    const rate = { currency: "USD", input: 1, output: 1 };
    const key = db.reserve(old.id, "demo", { input: 1, output: 1 }, rate);
    db.settle(key, { input: 1, output: 1 });
    const fresh = db.clearSession(old.id, "demo");
    assert.equal(db.context(fresh.id), "");
    assert.equal(db.usage(fresh.id).byCurrency.USD.spentMicros, 2);
    assert.throws(
      () => db.reserve(fresh.id, "demo", { input: 1, output: 1 }, rate),
      /budget/i,
    );
    db.forget(old.id);
    assert.equal(db.usage(fresh.id).byCurrency.USD.spentMicros, 2);
  } finally {
    db.close();
  }
});

test("A18 conflicting linked budget currencies do not show spendable credit", (t) => {
  const { root, home } = fixture(t);
  const a = new Store(root, home);
  const b = new Store(root, home);
  try {
    const { id } = a.create("worker");
    const branch = b.fork(id);
    const local = { maxCost: 5, currency: "USD" };
    for (const maxCost of [1, 50]) {
      a.append(id, "budget", { maxCost, currency: "EUR" });
      const state = b.budgetStatus(branch.id, local);
      assert.equal(state?.currency, "EUR");
      assert.equal(state?.remainingMicros, null);
      assert.equal(state?.conflictingCurrency, "USD");
      assert.throws(
        () =>
          b.reserve(
            branch.id,
            "worker",
            { input: 1, output: 1 },
            undefined,
            local,
          ),
        /currency/,
      );
      assert.equal(b.usage(id).calls, 0);
    }
  } finally {
    b.close();
    a.close();
  }
});
