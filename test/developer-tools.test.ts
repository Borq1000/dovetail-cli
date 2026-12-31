import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  realpathSync,
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  existsSync,
  readFileSync,
} from "node:fs";
import { FileTools } from "../src/tools/index.js";
import { fileTools } from "../src/tools/schema.js";
import { createTwoFilesPatch } from "diff";
import { execFileSync } from "node:child_process";

function project(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-tools-")));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }));
  const root = join(base, "repo");
  mkdirSync(root);
  const files = new FileTools(root, join(base, "state"), "fixture");
  const write = (path: string, data: string) =>
    writeFileSync(join(root, path), data);
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  const has = (path: string) => existsSync(join(root, path));
  return { files, write, read, has, root };
}

test("F164–166 journal directories, copy without replacing destination, refuse stale source", (t) => {
  const { files, write, read, has } = project(t);
  files.prepare("create_directory", { path: "sub/empty" }).apply();
  assert(has("sub/empty"));
  const list = () =>
    JSON.parse(files.read("list_directory", { path: "sub", limit: 1 }));
  assert.equal(list().entries[0].kind, "directory");
  files.undo();
  assert(!has("sub"));
  files.redo();
  assert(has("sub/empty"));
  write("base", "original");
  files.read("read_file", { path: "base" });
  const copy = () => files.prepare("copy_file", { path: "base", to: "sub/a" });
  const stale = copy();
  write("base", "changed");
  assert.throws(() => stale.apply(), /Conflict/);
  files.read("read_file", { path: "base" });
  copy().apply();
  assert.equal(read("sub/a"), "changed");
  assert.throws(copy);
  assert.equal(list().next, 1);
  files.undo();
  assert(!has("sub/a"));
  files.prepare("remove_directory", { path: "sub/empty" }).apply();
  assert(!has("sub/empty"));
  files.undo();
  write("sub/empty/user", "keep");
  assert.throws(() => files.prepare("remove_directory", { path: "sub/empty" }));
  assert.equal(read("sub/empty/user"), "keep");
  for (const path of ["../out", ".git/a", ".env"]) {
    assert.throws(() => files.prepare("copy_file", { path: "base", to: path }));
    assert.throws(() => files.prepare("create_directory", { path }));
  }
});
test("F160 unified diff declares the multi-file approval boundary before dispatch", (t) => {
  const { files, write, read } = project(t);
  const patches = ["source.ts", "case.test.ts"].map((path) => {
    write(path, "old\n");
    files.read("read_file", { path });
    return createTwoFilesPatch("a/" + path, "b/" + path, "old\n", "new\n");
  });
  const tool = fileTools.find((tool) => tool.name === "apply_unified_diff")!;
  assert.match(tool.description, /multi-file.*approval/i);
  assert.equal(files.prepare(tool.name, { patch: patches[0] }).protected, false);
  assert.equal(files.prepare(tool.name, { patch: patches.join("") }).protected, true);
  assert.equal(read("source.ts"), "old\n");
  assert.equal(read("case.test.ts"), "old\n");
});
test("F157/F160 whole-file write and unified diff preserve G10, reject shifted and stale hunks", (t) => {
  const { files, write, read } = project(t);
  const path = "demo.ts";
  const before = "first\nsecond\n",
    after = "first\nchanged\n";
  write(path, before);
  const patch = createTwoFilesPatch("a/" + path, "b/" + path, before, after);
  const edit = () => files.prepare("apply_unified_diff", { patch });
  const overwrite = () =>
    files.prepare("write_file", { path, content: "replacement" });
  files.read("read_file", { path, end: 1 });
  assert.throws(overwrite);
  assert.throws(edit);
  files.read("read_file", { path });
  assert.throws(() =>
    files.prepare("apply_unified_diff", {
      patch: patch.replace("second", "notfound"),
    }),
  );
  edit().apply();
  assert.equal(read(path), after);
  files.undo();
  files.read("read_file", { path });
  overwrite().apply();
  assert.equal(read(path), "replacement");
  files.undo();
  assert.equal(read(path), before);
});
test("F168 regex grep shows context and late matches, reports missing coverage", async (t) => {
  const { files, write } = project(t);
  write("data", "before\n" + " ".repeat(600) + "needle345\nafter\n");
  write("blob", "\0binary");
  const text = await files.search(
    "grep",
    { query: "needle\\d+", context: 1 },
    AbortSignal.timeout(6000),
  );
  assert.match(text, /before/);
  assert.match(text, /after/);
  assert.match(text, /needle345/);
  assert.match(text, /skipped/);
});
test("F172–174 git pagination and untracked diff preserve index and filter hidden files", (t) => {
  const { root, files, write } = project(t);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Tools",
        "-c",
        "user.email=tools@localhost",
        ...args,
      ],
      { cwd: root, windowsHide: true },
    );
  git("init", "-q", "--template=");
  write("existing", "1");
  git("add", "existing");
  git("commit", "-qm", "first");
  write("existing", "2");
  git("add", "existing");
  git("commit", "-qm", "second");
  write("a", "first new");
  write("b", "next new");
  write(".env", "do not send");
  const index = git("ls-files", "-s");
  assert.match(files.read("git_log_page", { offset: 1, limit: 1 }), /first/);
  assert.match(files.read("git_status_page", { offset: 1, limit: 1 }), /b/);
  const diff = files.read("git_diff", {});
  assert.match(diff, /first new/);
  assert.match(diff, /next new/);
  assert.doesNotMatch(diff, /do not send/);
  assert.deepEqual(git("ls-files", "-s"), index);
});
test("F174 commit summaries require visible paths and a commit object in the selected workspace", (t) => {
  const { root, write } = project(t);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Tools",
        "-c",
        "user.email=tools@localhost",
        ...args,
      ],
      { cwd: root, windowsHide: true, encoding: "utf8" },
    ).trim();
  git("init", "-q", "--template=");
  const nested = join(root, "sub");
  mkdirSync(nested);
  write("sub/index.ts", "visible source");
  write("outside.txt", "private sibling contents");
  git("add", "--", "sub/index.ts", "outside.txt");
  git("commit", "-qm", "visible commit");
  const visible = git("rev-parse", "HEAD");
  write("sub/secrets.txt", "private contents");
  git("add", "--", "sub/secrets.txt");
  git("commit", "-qm", "hide this summary");
  const hidden = git("rev-parse", "HEAD");
  write("sub/.dovetailignore", "secrets.txt");
  write("outside.txt", "private sibling update");
  git("add", "--", "outside.txt");
  git("commit", "-qm", "sibling only");
  const blob = git("rev-parse", "HEAD:outside.txt");
  const files = new FileTools(nested, join(root, "sibling-state"), "fixture");
  const show = (commit: string) => files.read("git_show", { commit });
  assert.match(show(visible), /visible commit/);
  assert.match(show(visible), /index\.ts/);
  assert.doesNotMatch(show(visible), /outside\.txt/);
  assert.throws(() => show("HEAD"));
  assert.throws(() => show(blob));
  assert.throws(() => show(hidden));
  const log = files.read("git_log", {});
  assert.match(log, /visible commit/);
  assert.doesNotMatch(log, /sibling only|hide this summary/);
  write("outside.txt", "new sibling change");
  write("sub/index.ts", "new visible change");
  assert.match(files.read("git_status", {}), /index\.ts/);
  assert.doesNotMatch(files.read("git_status", {}), /outside/);
  assert.doesNotMatch(files.read("git_diff", {}), /new sibling change/);
});

test("F156 large UTF-8 window is read-only, end is bounded and secret is filtered", (t) => {
  const { write, files } = project(t);
  const path = "report.txt";
  write(
    path,
    "x".repeat(1048577) + "\nрусский\nAPI_KEY=fixture_private_string\n",
  );
  assert.throws(() => files.read("read_file", { path }));
  const s = files.read("read_file", { path, start: 2, end: 4 });
  assert.match(s, /русский/);
  assert.doesNotMatch(s, /fixture_private_string/);
  assert.equal(JSON.parse(s).readOnly, true);
  assert.throws(() => files.prepare("write_file", { path, content: "wrong" }));
});
