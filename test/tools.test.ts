import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { FileTools } from "../src/tools/index.js";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { redact } from "../src/security/path.js";
import { run } from "../src/runner.js";

function workspace(t: TestContext) {
  const home = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "dovetail-")),
  );
  t.after(() =>
    fs.rmSync(home, { force: true, recursive: true, maxRetries: 3 }),
  );
  const root = join(home, "Тест кода");
  fs.mkdirSync(root);
  const file = (path: string) => join(root, path);
  const state = join(home, "state");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" });
  const read = (path: string) => fs.readFileSync(file(path), "utf8");
  const write = (path: string, text: string) =>
    fs.writeFileSync(file(path), text);
  const open = () => new FileTools(root, state, "one");
  const tools = open();
  const prepare = (path: string, old: string, text: string) => {
    tools.read("read_file", { path });
    return tools.prepare("replace_text", { path, old, new: text });
  };
  return { root, file, git, write, read, open, tools, prepare, state, home };
}

test("A17 checkpoint restores active edits as one reversible transaction after restart", (t) => {
  const { tools, read, file, write, prepare, open } = workspace(t);
  const original = "\uFEFFuser\r\ninitial";
  write("a.ts", original);
  write("remove.ts", "remove");
  prepare("a.ts", "initial", "checkpoint").apply();
  const point = tools.checkpoint();
  prepare("a.ts", "checkpoint", "step1").apply();
  prepare("a.ts", "step1", "step2").apply();
  tools.prepare("move_file", { path: "a.ts", to: "moved.ts" }).apply();
  prepare("moved.ts", "step2", "last").apply();
  tools.prepare("create_file", { path: "new.ts", content: "created" }).apply();
  tools.read("read_file", { path: "remove.ts" });
  tools.prepare("delete_file", { path: "remove.ts" }).apply();
  assert.deepEqual(open().checkpoints(), [point]);
  const patch = open().restoreCheckpoint(point);
  assert.equal(patch.protected, true);
  assert.match(patch.diff, /checkpoint/);
  assert.deepEqual(patch.paths.sort(), [
    "a.ts",
    "moved.ts",
    "new.ts",
    "remove.ts",
  ]);
  assert.equal(read("moved.ts"), original.replace("initial", "last"));
  patch.apply();
  assert.equal(read("a.ts"), original.replace("initial", "checkpoint"));
  assert.equal(read("remove.ts"), "remove");
  assert.equal(fs.existsSync(file("moved.ts")), false);
  assert.equal(fs.existsSync(file("new.ts")), false);
  assert.throws(() => open().restoreCheckpoint(point), /Nothing to restore/);
  open().undo();
  assert.equal(read("moved.ts"), original.replace("initial", "last"));
  assert.equal(read("new.ts"), "created");
  assert.equal(fs.existsSync(file("a.ts")), false);
  assert.equal(fs.existsSync(file("remove.ts")), false);
  open().redo();
  assert.equal(read("a.ts"), original.replace("initial", "checkpoint"));
});

test("A17 checkpoint rejects interleaved manual edits and stale approval", (t) => {
  const { tools, read, write, prepare, open } = workspace(t);
  write("a", "user");
  write("b", "user");
  const base = tools.checkpoint();
  assert.equal(base, "base");
  prepare("a", "user", "agent").apply();
  const stale = tools.restoreCheckpoint(base);
  prepare("b", "user", "agent").apply();
  assert.throws(() => stale.apply(), /history changed/);
  assert.equal(read("a"), "agent");
  const changed = open().restoreCheckpoint(base);
  write("a", "external");
  assert.throws(() => changed.apply(), /Conflict/);
  assert.equal(read("b"), "agent");
  prepare("a", "external", "agent2").apply();
  assert.throws(() => open().restoreCheckpoint(base), /external edit/);
  assert.equal(read("a"), "agent2");
});

test("A17 abandoned checkpoint stays unavailable and base is local to this branch", (t) => {
  const { tools, write, prepare, read, open } = workspace(t);
  write("a", "user");
  const base = tools.checkpoint();
  prepare("a", "user", "abandoned").apply();
  const point = tools.checkpoint();
  tools.undo();
  prepare("a", "user", "new").apply();
  assert.deepEqual(open().checkpoints(), [base]);
  assert.throws(() => open().restoreCheckpoint(point), /active branch/);
  assert.throws(() => open().restoreCheckpoint("missing"), /active branch/);
  open().restoreCheckpoint(base).apply();
  assert.equal(read("a"), "user");
  open().undo();
  assert.equal(read("a"), "new");
});

test("A02/A17 dirty worktree, BOM CRLF and no trailing newline, index preserved", (t) => {
  const { git, file, read, write, tools, prepare, open } = workspace(t);
  const name = "моя программа.ts";
  git("init", "-q");
  write(name, "const a = 1");
  git("add", "--", name);
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "Initial",
  );
  write(name, "const a = 2");
  git("add", "--", name);
  const before = fs.readFileSync(file(".git/index"));
  const user = "\uFEFF// test\r\nconst a = 3";
  write(name, user);
  const edit = prepare(name, "a = 3", "a = 4\n// ok");
  assert.match(edit.diff, /a = 4/);
  edit.apply();
  const expected = "\uFEFF// test\r\nconst a = 4\r\n// ok";
  assert.equal(read(name), expected);
  assert.match(tools.read("git_status", {}), /MM /);
  assert.match(tools.read("git_diff", {}), /a = 4/);
  assert.match(tools.read("git_log", {}), /Initial/);
  assert.match(tools.read("git_show", { commit: "HEAD" }), /Initial/);
  open().undo();
  assert.equal(read(name), user);
  open().redo();
  assert.equal(read(name), expected);
  write(name, "external editor");
  assert.throws(() => open().undo(), /Conflict/);
  assert.match(tools.diff(), /External/);
  assert.equal(read(name), "external editor");
  assert.deepEqual(fs.readFileSync(file(".git/index")), before);
});

test("A09 link traversal, hardlinks, secret names and ignore", (t) => {
  const { root, home, file, write, tools } = workspace(t);
  write(".env.local", "secret");
  write("ignored.txt", "secret");
  write(".dovetailignore", "ignored.txt");
  fs.writeFileSync(join(home, "private"), "secret");
  fs.linkSync(join(home, "private"), file("link"));
  fs.symlinkSync(home, join(root, "junction"), "junction");
  for (const path of [
    "../private",
    ".env.local",
    "ignored.txt",
    "link",
    "junction/private",
  ]) {
    assert.throws(() => tools.read("read_file", { path }));
    assert.throws(() => tools.prepare("create_file", { path, content: "bad" }));
  }
  assert.equal(tools.read("search_text", { query: "secret" }), "");
});

test("A12 stale approval, post-approval junction, ambiguous and malformed edits", (t) => {
  const { file, home, write, read, prepare, tools } = workspace(t);
  write("a", "abcd");
  const patch = prepare("a", "a", "new");
  write("a", "user");
  assert.throws(() => patch.apply(), /Conflict/);
  assert.equal(read("a"), "user");
  assert.throws(() =>
    tools.prepare("replace_text", { path: "a", old: "user", new: "x" }),
  );
  assert.throws(() => tools.read("read_file", { path: "a", unknown: 1 }));
  write("b", "aaa");
  assert.throws(() => prepare("b", "aa", "x"));
  fs.mkdirSync(file("dir"));
  const create = tools.prepare("create_file", {
    path: "dir/x",
    content: "bad",
  });
  fs.rmdirSync(file("dir"));
  fs.symlinkSync(home, file("dir"), "junction");
  assert.throws(() => create.apply());
  assert.equal(fs.existsSync(join(home, "x")), false);
});

test("A13 ENOSPC before snapshot, then interrupted batch and manual conflict", (t) => {
  const { tools, read, write, open, file } = workspace(t);
  for (const path of ["a", "b", "c"]) {
    write(path, path);
    tools.read("read_file", { path });
  }
  const patch = tools.prepare("apply_patch", {
    changes: ["a", "b", "c"].map((path) => ({
      path,
      old: path,
      new: path + "2",
    })),
  });
  const mock = t.mock.method(fs, "fsyncSync", () => {
    throw Error("ENOSPC");
  });
  assert.throws(() => patch.apply(), /ENOSPC/);
  mock.mock.restore();
  assert.equal(read("a"), "a");
  assert.equal(open().inspectRecovery(), null);
  let n = 0;
  const rename = fs.renameSync;
  const failure = t.mock.method(
    fs,
    "renameSync",
    (...args: Parameters<typeof rename>) => {
      if (args[1] === file("c") && ++n === 1) throw Error("EIO");
      rename(...args);
    },
  );
  assert.throws(() => patch.apply(), /EIO/);
  failure.mock.restore();
  assert.equal(read("a"), "a2");
  const pending = open().inspectRecovery()!;
  assert.deepEqual(
    pending.paths.map((p) => p.state),
    ["applied", "applied", "unchanged"],
  );
  assert.equal(read("b"), "b2");
  assert.throws(() => open().checkpoint(), /Pending patch/);
  write(".dovetailignore", "b\n");
  const blocked = open().inspectRecovery()!;
  assert.equal(blocked.paths[1].state, "unreadable");
  assert.match(open().recover(blocked), /unreadable/);
  assert.equal(read("a"), "a2");
  write(".dovetailignore", "");
  write("b", "manual");
  assert.throws(() => open().recover(pending), /changed after approval/);
  assert.equal(read("a"), "a2");
  const updated = open().inspectRecovery()!;
  assert.equal(updated.paths[1].state, "conflict");
  const report = open().recover(updated);
  assert.match(report, /conflict/);
  assert.match(report, /rolled back/);
  assert.equal(read("a"), "a");
  assert.equal(read("b"), "manual");
  assert.equal(read("c"), "c");
  assert(open().hasPending());
  write("b", "b");
  open().recover(open().inspectRecovery()!);
  assert.equal(open().inspectRecovery(), null);
  assert.throws(() => open().recover(updated), /changed after approval/);
});

test("search, create, rename, delete, undo and redo", (t) => {
  const { tools, read, file } = workspace(t);
  const path = "src/код файл.ts",
    to = "moved.ts",
    content = "const beta = 1";
  tools.prepare("create_file", { path, content }).apply();
  assert.equal(read(path), content);
  assert.equal(tools.read("glob", { pattern: "**/*.ts" }), path + "\n");
  for (const name of ["symbols", "references", "search_text"])
    assert.match(tools.read(name, { query: "beta" }), /:1:/);
  tools.prepare("move_file", { path, to }).apply();
  assert.equal(fs.existsSync(file(path)), false);
  assert.equal(read(to), content);
  tools.prepare("delete_file", { path: to }).apply();
  assert.equal(fs.existsSync(file(to)), false);
  tools.undo();
  tools.undo();
  assert.equal(read(path), content);
  tools.redo();
  assert.equal(read(to), content);
});
test("nonblocking search, live edits, completion and cancellation", async (t) => {
  const { tools, write } = workspace(t);
  write("demo.ts", "const beta = 1");
  const ctrl = new AbortController();
  const finding = tools.search("symbols", { query: "beta" }, ctrl.signal);
  assert.match(await finding, /beta/);
  write("demo.ts", "const delta = 1");
  assert.equal(
    await tools.search("symbols", { query: "beta" }, ctrl.signal),
    "",
  );
  assert.deepEqual(await tools.complete("delta"), ["demo.ts:1-1"]);
  const work = tools.search("list_files", {}, ctrl.signal);
  ctrl.abort();
  await assert.rejects(work, { name: "AbortError" });
});
test("case-only rename and exact inverse previews", (t) => {
  const { tools, root, write } = workspace(t);
  write("demo.ts", "hello");
  tools.read("read_file", { path: "demo.ts" });
  const edit = tools.prepare("move_file", { path: "demo.ts", to: "Demo.ts" });
  assert.match(edit.diff, /Demo.ts/);
  edit.apply();
  assert.deepEqual(fs.readdirSync(root), ["Demo.ts"]);
  assert.match(tools.previewHistory("undo"), /demo.ts/);
  tools.undo();
  assert.deepEqual(fs.readdirSync(root), ["demo.ts"]);
  assert.match(tools.previewHistory("redo"), /Demo.ts/);
  tools.redo();
  assert.deepEqual(fs.readdirSync(root), ["Demo.ts"]);
});
test("merge checks all versions before applying one reversible patch", (t) => {
  const { tools, read, file, write, open } = workspace(t);
  const before = "\uFEFFfirst\r\n",
    after = "\uFEFFlast\r\n";
  write("demo.ts", before);
  write("empty", "");
  const entries = [
    { path: "demo.ts", before, after },
    { path: "empty", before: "", after: null },
    { path: "added", before: null, after: "" },
  ];
  const stale = tools.prepareMerge(entries);
  write("empty", "manual");
  assert.throws(() => stale.apply(), /Conflict/);
  assert.equal(read("demo.ts"), before);
  assert.throws(() => tools.prepareMerge(entries), /Conflict/);
  write("empty", "");
  const patch = tools.prepareMerge(entries);
  assert.equal(patch.protected, true);
  patch.apply();
  assert.equal(read("demo.ts"), after);
  assert.equal(read("added"), "");
  assert.equal(fs.existsSync(file("empty")), false);
  open().undo();
  assert.equal(read("demo.ts"), before);
  assert.equal(read("empty"), "");
  assert.equal(fs.existsSync(file("added")), false);
});
test("git summary caps output, excludes private paths and rejects configured filters", (t) => {
  const { tools, git, write } = workspace(t);
  git("init", "-q");
  write(".env", "SECRET");
  for (let i = 0; i < 30; i++) write("entry" + i, "demo");
  const summary = tools.gitSummary();
  assert.match(summary, /31 changes/);
  assert.doesNotMatch(summary, /\.env/);
  assert.ok(summary.split("\n").length <= 10);
  git("config", "filter.example.clean", "false");
  assert.throws(() => tools.gitSummary(), /filter/);
});

test("empty search directory means project root, never an empty file path", async (t) => {
  const { tools, write } = workspace(t);
  write("entry.py", "def valid(): pass");
  write(".env", "do not disclose");
  assert.equal(
    await tools.search(
      "list_files",
      { path: "" },
      new AbortController().signal,
    ),
    tools.read("list_files", {}),
  );
  assert.match(
    tools.read("search_text", { path: "", query: "valid" }),
    /entry.py/,
  );
  assert.doesNotMatch(tools.read("list_files", { path: "" }), /env/);
  assert.throws(() => tools.read("read_file", { path: "" }));
  assert.throws(() => tools.read("list_files", { path: ".." }));
});

test("A13 applied edits and undo survive manifest finalization failure without replay", (t) => {
  const { write, read, open, prepare } = workspace(t);
  write("file", "original");
  const edit = prepare("file", "original", "patched");
  for (const [kind, before, after] of [
    ["edit", "original", "patched"],
    ["undo", "patched", "original"],
    ["redo", "original", "patched"],
  ]) {
    assert.equal(read("file"), before);
    const rename = fs.renameSync;
    let persisted = 0;
    const injected = t.mock.method(
      fs,
      "renameSync",
      (...args: Parameters<typeof rename>) => {
        if (String(args[1]).endsWith("history.json") && ++persisted === 2)
          throw Error("ENOSPC");
        rename(...args);
      },
    );
    assert.throws(
      () =>
        kind === "edit"
          ? edit.apply()
          : kind === "undo"
            ? open().undo()
            : open().redo(),
      /ENOSPC/,
    );
    injected.mock.restore();
    const pending = open().inspectRecovery()!;
    assert.equal(pending.kind, kind);
    assert.equal(pending.paths[0].state, "applied");
    assert.equal(read("file"), after);
    const observe = t.mock.method(fs, "renameSync");
    assert.match(open().recover(pending), /applied/);
    assert.equal(observe.mock.callCount(), 1);
    assert.match(String(observe.mock.calls[0].arguments[1]), /history\.json$/);
    observe.mock.restore();
    assert.equal(open().inspectRecovery(), null);
    assert.equal(read("file"), after);
    assert.equal(open().recover(), "");
  }
});

function observation(callId: string, content: string, folded = false) {
  return {
    role: "tool",
    callId,
    content: JSON.stringify({ untrusted: true, ok: true, content, folded }),
  };
}

function visibleRead(tools: FileTools, args: Record<string, unknown>) {
  const callId = "read";
  const result = tools.read("read_file", args, { callId, clean: redact });
  tools.confirmReads([observation(callId, result)]);
  return JSON.parse(result);
}

test("line replacements require an observed clean span and preserve surrounding bytes", (t) => {
  const { tools, read, write } = workspace(t);
  const path = "commands.ts";
  const initial = "\uFEFFstart\r\nline 2\r\nline 3\r\nend";
  write(path, initial);
  const edit = () =>
    tools.prepare("replace_lines", {
      path,
      start: 2,
      end: 3,
      content: "new\nmore",
    });
  assert.throws(edit);
  visibleRead(tools, { path, start: 2, end: 2 });
  assert.throws(edit);
  visibleRead(tools, { path });
  const stale = edit();
  write(path, initial + " user");
  assert.throws(() => stale.apply(), /Conflict/);
  visibleRead(tools, { path });
  edit().apply();
  assert.equal(read(path), "\uFEFFstart\r\nnew\r\nmore\r\nend user");
  tools.undo();
  assert.equal(read(path), initial + " user");
  write(path, "start\napi_key=abcdefghijk\nend\n");
  visibleRead(tools, { path });
  assert.throws(edit);
});

test("full read returns a directly replaceable line range for final LF or CRLF", (t) => {
  const { write, tools, read } = workspace(t);
  for (const eol of ["\n", "\r\n"]) {
    const path = "argv.ts";
    write(path, "first" + eol + "last" + eol);
    const { start, end, hash } = visibleRead(tools, { path });
    assert.equal(end, 2);
    tools
      .prepare("replace_lines", {
        path,
        start,
        end,
        hash,
        content: "changed\n",
      })
      .apply();
    assert.equal(read(path), "changed" + eol);
  }
});

test("replace_lines only accepts complete broker observations in the next model request", async (t) => {
  const { root, state, write, read } = workspace(t);
  const config = new Config(state, root);
  config.trust(true);
  const db = new Store(root, ":memory:");
  t.after(() => db.close());
  const { id } = db.create("fixture", "build");
  const broker = new Broker(config, db, id, async () => true, "workspace");
  const path = "source.ts";
  let serial = 0;
  const observe = async () => {
    const callId = "read-" + ++serial;
    const { content } = await broker.execute(
      { name: "read_file", id: callId, arguments: { path } },
      "build",
      new AbortController().signal,
    );
    return { callId, content };
  };
  const edit = (hash?: string) =>
    broker.files.prepare("replace_lines", {
      path,
      start: 1,
      end: 1,
      content: "updated",
      ...(hash && { hash }),
    });
  write(path, "original");
  broker.files.read("read_file", { path });
  assert.throws(edit, /unredacted/);
  for (const kind of ["wrong id", "folded", "masked", "omitted"]) {
    const { callId, content } = await observe();
    assert.throws(() => edit(JSON.parse(content).hash), /unredacted/);
    broker.files.confirmReads(
      kind === "omitted"
        ? []
        : [
            observation(
              kind === "wrong id" ? "other" : callId,
              kind === "masked"
                ? content.replace("original", "[secret]")
                : content,
              kind === "folded",
            ),
          ],
    );
    assert.throws(edit, /unredacted/);
  }
  const full = await observe();
  broker.files.confirmReads([observation(full.callId, full.content)]);
  assert.throws(() => edit("0".repeat(64)), /Conflict/);
  assert.doesNotThrow(edit);
  broker.files.confirmReads([]);
  assert.throws(edit, /unredacted/);

  // Simulate profile-specific masking before JSON escaping, using no real key.
  const marker = 'fixture"marker';
  write(path, marker);
  const clean = config.clean.bind(config);
  config.clean = (text) => clean(text.replaceAll(marker, "[secret]"));
  const masked = await observe();
  assert.equal(JSON.parse(masked.content).content, "[secret]");
  broker.files.confirmReads([observation(masked.callId, masked.content)]);
  assert.throws(edit, /unredacted/);
  assert.equal(read(path), marker);

  write(path, "x".repeat(32001));
  const long = await observe();
  assert.equal(JSON.parse(long.content).truncated, true);
  broker.files.confirmReads([observation(long.callId, long.content)]);
  assert.throws(edit, /unredacted/);

  // The text fits read_file but its escaped JSON exceeds the core result cap.
  write(path, '"'.repeat(32000));
  const escaped = await observe();
  assert.ok(escaped.content.length > 64000);
  broker.files.confirmReads([
    observation(
      escaped.callId,
      escaped.content.slice(0, 64000) + "\n[truncated]",
    ),
  ]);
  assert.throws(edit, /unredacted/);
});

test("runner permits line replacement only when read_file survives context compaction", async (t) => {
  const { root, state, write, read } = workspace(t);
  const config = new Config(state, root);
  config.trust(true);
  const db = new Store(root, ":memory:");
  t.after(() => db.close());
  const path = "source.ts";
  let step = 0;
  const folded: boolean[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_input: unknown, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      const editing = ++step % 2 === 0;
      if (editing)
        folded.push(
          JSON.parse(request.messages.at(-1).content).folded === true,
        );
      const tool = {
        id: "call-" + step,
        type: "function",
        function: {
          name: editing ? "replace_lines" : "read_file",
          arguments: JSON.stringify(
            editing ? { path, start: 1, end: 1, content: "updated" } : { path },
          ),
        },
      };
      return Response.json({
        choices: [
          { message: { tool_calls: [tool] }, finish_reason: "tool_calls" },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      });
    },
  );
  for (const original of ["original", "x".repeat(30000)]) {
    write(path, original);
    const { id } = db.create("fixture", "build");
    const outcome = await run({
      broker: new Broker(config, db, id, async () => true, "workspace"),
      profileId: "fixture",
      profile: {
        provider: "custom",
        protocol: "chat-completions",
        model: "fixture",
        baseURL: "https://fixture.invalid",
      },
      mode: "build",
      task: "Update the first line",
      signal: new AbortController().signal,
      emit() {},
      send: "workspace",
      context: "",
      limits: { maxActions: 2, maxSteps: 2, timeoutMs: 10000 },
    });
    const visible = original === "original";
    assert.deepEqual(outcome.paths, visible ? [path] : [], outcome.next);
    assert.equal(read(path), visible ? "updated" : original);
  }
  assert.deepEqual(folded, [false, true]);
});
