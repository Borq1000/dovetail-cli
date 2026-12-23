import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { FileTools } from "../src/tools/index.js";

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
  const { tools, read, write, open } = workspace(t);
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
  let n = 0;
  const rename = fs.renameSync;
  const failure = t.mock.method(
    fs,
    "renameSync",
    (...args: Parameters<typeof rename>) => {
      if (String(args[1]).endsWith("c") && ++n === 1) throw Error("EIO");
      rename(...args);
    },
  );
  assert.throws(() => patch.apply(), /EIO/);
  failure.mock.restore();
  assert.equal(read("a"), "a2");
  write("b", "manual");
  const report = open().recover();
  assert.match(report, /conflict/);
  assert.match(report, /rolled back/);
  assert.equal(read("a"), "a");
  assert.equal(read("b"), "manual");
  assert.equal(read("c"), "c");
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
