import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTwoFilesPatch } from "diff";
import { Broker, type Approval } from "../src/broker.js";
import { Config } from "../src/config.js";
import { TestChanges } from "../src/core/regression.js";
import { run } from "../src/runner.js";
import type { FileRule } from "../src/security/file-rules.js";
import { Store } from "../src/store/index.js";
import { FileTools } from "../src/tools/index.js";
import { applyFileDiff, parseFileDiff } from "../src/tools/file-diff.js";

const tool = "apply_file_diff";
const add = (path: string) =>
  "--- /dev/null\n+++ b/" + path + "\n@@ -0,0 +1 @@\n+new\n";
const edit =
  "--- a/code\n+++ b/code\n@@ -2 +2 @@\n-last\n\\ No newline at end of file\n+now\n\\ No newline at end of file\n";
const drop = "--- a/old\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-top\n-bottom\n";
const original = "\uFEFFfirst\r\nlast";
const obsolete = "top\nbottom\n";
const mixed = edit + drop + add("new file");

test("F160 byte comparison against 1,584 generated diffs with and without context", () => {
  const values = [
    "one",
    "two",
    "one\ntwo\n",
    "one\ntwo",
    "\n",
    "\n\n",
    "foo\n\nz\n",
    "x\nz",
    "a\na\nx",
    "\n\na\n",
    "a\n\nb\nc\n",
    "a\nb\nc\nd\ne\n",
  ];
  let count = 0;
  for (const bom of ["", "\uFEFF"]) {
    for (const eol of ["\n", "\r\n"]) {
      const bodies = values.map((v) => bom + v.replaceAll("\n", eol));
      for (const context of [0, 1, 3]) {
        for (const before of bodies) {
          for (const after of bodies) {
            if (before === after) continue;
            const raw = createTwoFilesPatch(
              "a/f",
              "b/f",
              before,
              after,
              undefined,
              undefined,
              { context },
            );
            const sections = parseFileDiff(raw);
            assert.equal(sections.length, 1);
            assert.equal(applyFileDiff(before, sections[0]), after, raw);
            count++;
          }
        }
      }
    }
  }
  assert.equal(count, 1584);
});
const rule = (
  operation: FileRule["operation"],
  path = "**",
  decision: FileRule["decision"] = "allow",
): FileRule => ({ operation, path, decision });

function project(t: TestContext, fileRules?: FileRule[]) {
  const flag = process.env.DOVETAIL_FILE_DIFF;
  process.env.DOVETAIL_FILE_DIFF = "1";
  const base = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "dt-patch52-")),
  );
  const root = join(base, "repo"),
    home = join(base, "home");
  fs.mkdirSync(root);
  fs.mkdirSync(home, { mode: 0o700 });
  const settings = join(home, "settings.json");
  fs.writeFileSync(settings, JSON.stringify({ fileRules }));
  const config = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  t.after(() => {
    if (flag === undefined) delete process.env.DOVETAIL_FILE_DIFF;
    else process.env.DOVETAIL_FILE_DIFF = flag;
    db.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  const { id } = db.create("local", "build");
  const prompts: string[] = [];
  let answer = () => true;
  const approve: Approval = async (text, scope, request) => {
    assert.equal(scope, undefined);
    assert.equal(request, undefined);
    prompts.push(text);
    return answer();
  };
  const broker = new Broker(config, db, id, approve, "workspace");
  const { files } = broker;
  const path = (p: string) => join(root, p);
  const write = (p: string, value: string) => fs.writeFileSync(path(p), value);
  const bytes = (p: string, value: string) =>
    assert.deepEqual(fs.readFileSync(path(p)), Buffer.from(value));
  const exists = (p: string) => fs.existsSync(path(p));
  write("code", original);
  write("old", obsolete);
  let n = 0;
  const execute = (name: string, args: Record<string, unknown>) =>
    broker.execute(
      { name, arguments: args, id: String(++n) },
      "build",
      AbortSignal.timeout(10000),
    );
  const observe = async (p: string, range = {}, folded = false) => {
    const result = await execute("read_file", { path: p, ...range });
    assert(result.ok);
    files.confirmReads([
      {
        role: "tool",
        callId: String(n),
        content: JSON.stringify({ untrusted: true, ...result, folded }),
      },
    ]);
  };
  return {
    root,
    home,
    id,
    settings,
    config,
    db,
    broker,
    files,
    prompts,
    path,
    write,
    bytes,
    exists,
    observe,
    submit: (patch: string) => execute(tool, { patch }),
    answer: (fn: () => boolean) => {
      answer = fn;
    },
  };
}

test("F160 real runner sees one protected transaction after two model reads, byte-exact undo/redo", async (t) => {
  const f = project(t);
  const calls = [
    { name: "read_file", arguments: { path: "code" } },
    { name: "read_file", arguments: { path: "old" } },
    { name: tool, arguments: { patch: mixed } },
  ];
  let count = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_input: unknown, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      assert(
        request.tools.some(
          (v: { function: { name: string } }) => v.function.name === tool,
        ),
      );
      const call = calls[count++];
      if (call.name === tool) {
        const observed = request.messages.filter(
          (m: { role: string }) => m.role === "tool",
        );
        assert.equal(observed.length, 2);
        assert.match(observed[1].content, /bottom/);
      }
      return Response.json({
        choices: [
          {
            message: {
              role: "assistant",
              tool_calls: [
                {
                  id: "wire-" + count,
                  type: "function",
                  function: {
                    name: call.name,
                    arguments: JSON.stringify(call.arguments),
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 80, completion_tokens: 30 },
      });
    },
  );
  const result = await run({
    broker: f.broker,
    profileId: "local",
    profile: {
      provider: "custom",
      protocol: "chat-completions",
      model: "fixture",
      baseURL: "http://127.0.0.1:1",
    },
    mode: "build",
    task: "Apply the reviewed change",
    send: "workspace",
    context: "",
    signal: AbortSignal.timeout(15000),
    emit() {},
    limits: { maxSteps: 3, maxActions: 3, timeoutMs: 12000 },
  });
  assert.equal(count, 3, result.next);
  assert.deepEqual(result.paths, ["code", "old", "new file"], result.next);
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0], /Edit "code"\nDelete "old"\nCreate "new file"/);
  assert.match(f.prompts[0], /--- a\/old\n\+\+\+ \/dev\/null/);
  assert.match(f.prompts[0], /--- \/dev\/null\n\+\+\+ b\/new file/);
  const changed = () => {
    f.bytes("code", "\uFEFFfirst\r\nnow");
    f.bytes("new file", "new\n");
    assert(!f.exists("old"));
  };
  changed();
  const history = f.db
    .approvalHistory(f.id)
    .items.find((row) => "name" in row && row.name === tool);
  assert(history && "effect" in history);
  assert.equal(history.effect, "protected");
  assert.equal(history.scope, "once");
  assert.equal(history.outcome, "ok");
  assert.doesNotMatch(JSON.stringify(history), /bottom|new file/);
  const reopened = new FileTools(f.root, f.home, f.id);
  assert.match(reopened.diff(), /-bottom/);
  reopened.prepareHistory("undo").apply();
  f.bytes("code", original);
  f.bytes("old", obsolete);
  assert(!f.exists("new file"));
  assert.throws(() => reopened.undo(), /Nothing/);
  reopened.prepareHistory("redo").apply();
  changed();
});

test("F160 existing edit-only tool still submits both exact files as a single reviewed patch", (t) => {
  const f = project(t);
  const before = "line\r\none\r\n";
  const after = "line\r\ntwo\r\n";
  f.write("second", before);
  const patch =
    createTwoFilesPatch("a/old", "b/old", obsolete, "top\nend\n") +
    createTwoFilesPatch("a/second", "b/second", before, after);
  const prepare = () => f.files.prepare("apply_unified_diff", { patch });
  f.files.read("read_file", { path: "old" });
  f.files.read("read_file", { path: "second", end: 1 });
  assert.throws(prepare, /unredacted/);
  f.files.read("read_file", { path: "second" });
  const stale = prepare();
  f.write("second", "external");
  assert.throws(() => stale.apply(), /Conflict/);
  f.bytes("old", obsolete);
  f.write("second", before);
  f.files.read("read_file", { path: "second" });
  const planned = prepare();
  assert(planned.protected);
  planned.apply();
  f.bytes("old", "top\nend\n");
  f.bytes("second", after);
  f.files.undo();
  f.bytes("old", obsolete);
  f.bytes("second", before);
});

test("F160 opt-in, read/write/protected, worker and operator denials precede all effects", async (t) => {
  const f = project(t);
  const registered = (b: Broker) =>
    b.registry("build", false).find((r) => r.tool.name === tool);
  assert.equal(registered(f.broker)?.effect, "protected");
  assert(!f.broker.registry("plan", false).some((r) => r.tool.name === tool));
  delete process.env.DOVETAIL_FILE_DIFF;
  assert(!registered(f.broker));
  assert((await f.submit(add("new"))).denied);
  process.env.DOVETAIL_FILE_DIFF = "1";
  f.broker.permission = "read-only";
  assert(!registered(f.broker));
  f.broker.permission = "custom";
  for (const effect of ["read", "write", "protected"]) {
    f.config.settings.custom = {
      read: "allow",
      write: "allow",
      protected: "allow",
      [effect]: "deny",
    };
    assert(!registered(f.broker));
    assert((await f.submit(add("new"))).denied);
  }
  const child = new Config(f.home, f.root);
  f.config.bindChild(child, ["new"]);
  const worker = new Broker(child, f.db, f.id, async () => true, "workspace");
  assert(!registered(worker));
  assert(
    (
      await worker.execute(
        { name: tool, arguments: { patch: add("new") }, id: "child" },
        "build",
        AbortSignal.timeout(5000),
      )
    ).denied,
  );
  assert.equal(f.prompts.length, 0);
  f.broker.permission = "accept-edits";
  await f.observe("old");
  f.answer(() => false);
  assert((await f.submit(drop)).denied);
  f.answer(() => {
    delete process.env.DOVETAIL_FILE_DIFF;
    return true;
  });
  assert((await f.submit(drop)).denied);
  assert.equal(f.prompts.length, 2);
  f.bytes("old", obsolete);
  assert(!f.exists("new"));
  assert.equal(f.files.diff(), "");
});

test("F160 a hidden, folded, replaced, redacted or stale deletion cancels even an earlier creation", async (t) => {
  const f = project(t);
  const attempt = () => f.submit(add("new") + drop);
  await assert.rejects(attempt, /read_file/);
  await f.observe("old", { end: 1 });
  await assert.rejects(attempt, /unredacted/);
  await f.observe("old", {}, true);
  await assert.rejects(attempt, /unredacted/);
  await f.observe("old");
  fs.renameSync(f.path("old"), f.path("archived"));
  f.write("old", obsolete);
  await assert.rejects(attempt, /replaced/);
  await f.observe("old");
  f.write("old", "user");
  await assert.rejects(attempt, /Conflict/);
  f.write("old", "top\npassword=unshared-value\n");
  await f.observe("old");
  await assert.rejects(attempt, /unredacted/);
  await assert.rejects(
    f.submit(add("new").replace("+new", "+password=unshared-value")),
    /redacted/,
  );
  assert.deepEqual(f.prompts, []);
  assert(!f.exists("new"));
  assert.equal(f.files.diff(), "");
});

test("F160 fileRules cover each endpoint, implicit parents, reversal and revocation during approval", async (t) => {
  const f = project(t, [
    rule("create_file"),
    rule("delete_file", "old"),
    rule("edit_file"),
    rule("create_file", "blocked", "deny"),
  ]);
  await f.observe("old");
  for (const patch of [
    add("blocked") + drop,
    add("parent/new") + drop,
    drop.replace("+++ /dev/null", "+++ b/other"),
    drop + createTwoFilesPatch("/dev/null", "b/copied", "", obsolete),
  ])
    assert((await f.submit(patch)).denied);
  assert.equal(f.prompts.length, 0);
  assert(!f.exists("parent"));
  f.bytes("old", obsolete);
  assert((await f.submit(add("new") + drop)).ok);
  assert(!f.exists("old"));
  assert.throws(() => f.files.prepareHistory("undo"), /denied/);
  assert.throws(() => f.files.undo(), /denied/);
  f.bytes("new", "new\n");
  f.answer(() => {
    fs.writeFileSync(f.settings, '{"fileRules":[]}');
    return true;
  });
  assert((await f.submit(add("pending"))).denied);
  assert(!f.exists("pending"));
  assert.equal(f.prompts.length, 2);
});

test("F160 EIO on file two preserves the pending operation and recovery reverses file one after reopening", async (t) => {
  const f = project(t);
  const reads = [];
  for (const path of ["code", "old"]) {
    const result = await f.broker.execute(
      { id: path, name: "read_file", arguments: { path } },
      "build",
      AbortSignal.timeout(5000),
    );
    assert(result.ok);
    reads.push({
      role: "tool",
      callId: path,
      content: JSON.stringify({ untrusted: true, ...result }),
    });
  }
  f.files.confirmReads(reads);
  const unlink = fs.unlinkSync;
  const failure = t.mock.method(fs, "unlinkSync", (dest: fs.PathLike) => {
    if (dest === f.path("old")) throw Error("EIO");
    unlink(dest);
  });
  await assert.rejects(f.submit(mixed), /Pending patch.*EIO/);
  failure.mock.restore();
  assert.equal(f.db.unknown(f.id).length, 1);
  const files = new FileTools(f.root, f.home, f.id, () => f.config.fileRules);
  const view = files.inspectRecovery()!;
  assert.deepEqual(
    view.paths.map((p) => p.state),
    ["applied", "unchanged", "unchanged"],
  );
  f.bytes("code", "\uFEFFfirst\r\nnow");
  assert.throws(() => files.undo(), /Pending/);
  f.write("old", "external");
  assert.throws(() => files.recover(view), /changed after approval/);
  f.bytes("old", "external");
  f.write("old", obsolete);
  assert.match(files.recover(files.inspectRecovery()!), /rolled back/);
  assert.equal(files.inspectRecovery(), null);
  assert.equal(files.diff(), "");
  f.bytes("code", original);
  f.bytes("old", obsolete);
  assert(!f.exists("new file"));
  // Reconciliation of the separate operation receipt remains explicit.
  assert.equal(f.db.unknown(f.id).length, 1);
});

test("F160 owner changes during review stop the whole batch before the first write", async (t) => {
  const f = project(t);
  fs.mkdirSync(f.path("folder"));
  await f.observe("old");
  f.answer(() => {
    fs.renameSync(f.path("folder"), f.path("backup"));
    fs.mkdirSync(f.path("folder"));
    return true;
  });
  await assert.rejects(f.submit(drop + add("folder/item")), /Conflict/);
  f.bytes("old", obsolete);
  assert(!f.exists("folder/item"));
  f.answer(() => {
    f.write("old", "external");
    return true;
  });
  await assert.rejects(f.submit(add("new") + drop), /Conflict/);
  f.bytes("old", "external");
  assert(!f.exists("new"));
  f.answer(() => {
    f.write("out", "external");
    return true;
  });
  await assert.rejects(f.submit(add("new") + add("out")), /Conflict/);
  f.bytes("out", "external");
  assert(!f.exists("new"));
  assert.equal(f.files.inspectRecovery(), null);
  assert.equal(f.db.unknown(f.id).length, 0);
});

test("F160 exact file sections reject residual text, duplicate, hidden, aliased or inconsistent paths and counts", (t) => {
  const f = project(t);
  f.files.read("read_file", { path: "old" });
  f.files.read("read_file", { path: "code" });
  f.write(".dovetailignore", "excluded\n");
  const prepare = (patch: string) => f.files.prepare(tool, { patch });
  for (const patch of [
    edit.replace("+2", "+3"),
    edit.replace("-2", "-1"),
    edit.replace("-last", "-different"),
    edit.replace("\\ No newline at end of file\n", ""),
    drop.replace("-1,2", "-1").replace("-bottom\n", ""),
    drop.replace("-1,2", "-1"),
    drop.replace("-bottom", "+bottom"),
    drop + "ignored trailer\n",
    drop + drop,
    add("child") + add("child/item"),
    add("old"),
    add("next") + add("next"),
    add("./next"),
    add("dir/../next"),
    add(".git/config"),
    add(".env.local"),
    add("excluded"),
    add("private.key"),
    add("x:y"),
    add("a\\b"),
    add("dir//target"),
    add("../outside"),
    "diff --git a/other b/other\n" + add("next"),
    "diff --git a/old b/old\nnew file mode 100644\n" + drop,
    "diff --git a/next b/next\nnew file mode 120000\n" + add("next"),
    "diff --git a/old b/out\nsimilarity index 100%\nrename from old\nrename to redirected\n",
    "diff --git a/old b/out\nsimilarity index 100%\nrename from old\n",
    ...(process.platform === "win32" ? [add("Name") + add("name")] : []),
  ])
    assert.throws(() => prepare(patch), patch);
  for (const patch of [
    add("next"),
    drop,
    edit.replace("b/code", "b/out"),
    edit.replace("+2", "+3"),
  ])
    assert.throws(() => f.files.prepare("apply_unified_diff", { patch }));
  assert.equal(f.files.diff(), "");
  f.bytes("code", original);
  f.bytes("old", obsolete);
});

test("F160 Git rename and changed path headers retain move permissions through undo, redo and checkpoints", (t) => {
  const f = project(t);
  const rename =
    "diff --git a/old b/moved\nsimilarity index 100%\nrename from old\nrename to moved\n";
  const changed =
    "diff --git a/code b/next\nsimilarity index 50%\nrename from code\nrename to next\nindex aaaa..bbbb 100644\n" +
    edit.replace("b/code", "b/next");
  const all = [
    rule("move_from"),
    rule("move_to"),
    rule("delete_file"),
    rule("create_file"),
    rule("edit_file"),
  ];
  let rules = all;
  const files = new FileTools(f.root, f.home, f.id, () => rules);
  files.read("read_file", { path: "old" });
  files.read("read_file", { path: "code" });
  const batch = () => files.prepare(tool, { patch: rename + changed });
  for (const deny of [
    rule("move_from", "old", "deny"),
    rule("move_to", "next", "deny"),
    rule("delete_file", "code", "deny"),
    rule("create_file", "moved", "deny"),
  ]) {
    rules = [...all, deny];
    assert.throws(batch, /denied/);
  }
  rules = all;
  const base = files.checkpoint();
  batch().apply();
  assert(!f.exists("code") && !f.exists("old"));
  f.bytes("next", "\uFEFFfirst\r\nnow");
  f.bytes("moved", obsolete);
  assert.deepEqual(
    files.movePaths(),
    new Set(["old", "moved", "code", "next"]),
  );
  rules = [...all, rule("move_from", "moved", "deny")];
  assert.throws(() => files.undo(), /denied/);
  assert.throws(() => files.restoreCheckpoint(base), /denied/);
  rules = all;
  files.undo();
  f.bytes("old", obsolete);
  f.bytes("code", original);
  rules = [...all, rule("move_to", "next", "deny")];
  assert.throws(() => files.redo(), /denied/);
  rules = all;
  files.redo();
  files.restoreCheckpoint(base).apply();
  f.bytes("code", original);
  f.bytes("old", obsolete);
  assert(!f.exists("next") && !f.exists("moved"));
});

test("F160 multiple exact hunks preserve Unicode, CRLF, BOM, an unterminated tail and original bytes", (t) => {
  const f = project(t);
  const from = "\uFEFFzero\r\none\r\ntwo\r\nthree\r\nfour\r\nlast";
  const to = "\uFEFFzero\r\nновый\r\none\r\ntwo\r\nthree\r\nLAST";
  const patch = createTwoFilesPatch(
    "a/code",
    "b/code",
    from,
    to,
    undefined,
    undefined,
    { context: 0 },
  );
  const newText = "Первая\r\nВторая";
  const create = createTwoFilesPatch("/dev/null", "b/new file", "", newText);
  assert((patch.match(/^@@ /gm) ?? []).length > 1);
  f.write("code", from);
  f.files.read("read_file", { path: "code" });
  const tx = f.files.prepare(tool, { patch: patch + create });
  assert(tx.protected);
  tx.apply();
  f.bytes("code", to);
  f.bytes("new file", newText);
  f.files.undo();
  f.bytes("code", from);
  assert(!f.exists("new file"));
});

test("F160/F238 regression evidence requires committed inserted test code and expires on removal", async (t) => {
  const f = project(t);
  const edits = new TestChanges();
  const path = "logic.test.js";
  const source = "check(1);\n";
  const apply = async (patch: string) => {
    const result = await f.submit(patch);
    assert(result.ok);
    edits.observe({ id: "patch", name: tool, arguments: { patch } }, result);
  };
  await apply(
    createTwoFilesPatch("/dev/null", "b/" + path, "", source) + add("other"),
  );
  assert.deepEqual(
    edits.snapshot().map((e) => e.path),
    [path],
  );
  edits.verify(() => f.root);
  assert(!edits.missing);
  await f.observe(path);
  const comments = source + "// comment only\n";
  await apply(createTwoFilesPatch("a/" + path, "b/" + path, source, comments));
  assert(edits.missing);
  await f.observe(path);
  await apply(
    createTwoFilesPatch("a/" + path, "b/" + path, comments, "check(2);\n"),
  );
  assert.equal(edits.snapshot().length, 1);
  await f.observe(path);
  await apply(createTwoFilesPatch("a/" + path, "/dev/null", "check(2);\n", ""));
  assert.deepEqual(edits.snapshot(), []);
  assert(edits.missing);
  f.write("old.test.js", source);
  await f.observe("old.test.js");
  await apply(
    createTwoFilesPatch("a/old.test.js", "/dev/null", source, "") +
      createTwoFilesPatch("/dev/null", "b/copied.test.js", "", source),
  );
  assert.deepEqual(edits.snapshot(), []);
  assert(edits.missing);
});

test("F160 Git create/delete metadata and explicit empty sections preserve the operation type", (t) => {
  const f = project(t);
  const create =
    "diff --git a/empty b/empty\nnew file mode 100644\nindex 0000..ffff\n--- /dev/null\n+++ b/empty\n@@ -0,0 +0,0 @@\n";
  const remove =
    "diff --git a/empty b/empty\ndeleted file mode 100644\nindex ffff..0000\n--- a/empty\n+++ /dev/null\n@@ -0,0 +0,0 @@\n";
  f.files.prepare(tool, { patch: create }).apply();
  f.bytes("empty", "");
  const exact = f.files.prepare(tool, { patch: remove });
  assert(exact.protected);
  exact.apply();
  assert(!f.exists("empty"));
  f.files.undo();
  f.bytes("empty", "");
  f.files.undo();
  assert(!f.exists("empty"));
});
