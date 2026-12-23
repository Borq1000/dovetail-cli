import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { FileTools } from "../src/tools/index.js";

function project(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-git-read-")));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }));
  const root = join(base, "project");
  mkdirSync(root);
  const files = new FileTools(root, join(base, "state"), "fixture");
  const write = (p: string, value: string) =>
    writeFileSync(join(root, p), value);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.autocrlf=false",
        "-c",
        "user.name=Tests",
        "-c",
        "user.email=tests@localhost",
        ...args,
      ],
      {
        cwd: root,
        windowsHide: true,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
          GIT_ALLOW_PROTOCOL: "",
          GIT_OPTIONAL_LOCKS: "0",
        },
      },
    );
  git("init", "--template=", "-q");
  const index = () => readFileSync(join(root, ".git", "index"));
  return { root, files, write, git, index };
}

function pages(read: (offset: number) => string) {
  const rows: string[] = [];
  const offsets: number[] = [];
  let offset = 0;
  while (true) {
    offsets.push(offset);
    assert(offsets.length <= 100);
    const page = read(offset);
    rows.push(
      ...page.split("\n").filter((line) => line && !line.startsWith("…")),
    );
    const next = page.match(/next offset (\d+)/);
    if (!next) return { rows, offsets };
    assert(Number(next[1]) > offset);
    offset = Number(next[1]);
  }
}

test("F172 status pages match porcelain, including both rename endpoints and a changed submodule HEAD", (t) => {
  const { root, files, write, git, index } = project(t);
  git("init", "-q", "--template=", "module");
  const sub = (...args: string[]) => git("-C", "module", ...args);
  write("module/data", "first\n");
  sub("add", "data");
  sub("commit", "-qm", "module initial");
  write(
    ".gitmodules",
    '[submodule "module"]\n\tpath = module\n\turl = ./module\n',
  );
  write("old name", "rename\n");
  write("both", "initial\n");
  write("staged", "initial\n");
  write(".env", "private\n");
  git("add", ".gitmodules", "both", "old name", "staged", ".env");
  git(
    "update-index",
    "--add",
    "--cacheinfo",
    "160000",
    sub("rev-parse", "HEAD").trim(),
    "module",
  );
  git("commit", "-qm", "parent initial");
  git("mv", "old name", "new name");
  write("module/data", "second\n");
  sub("commit", "-qam", "module next");
  write("module/.gitattributes", "data filter=unsafe\n");
  sub("config", "filter.unsafe.clean", "echo ran > marker");
  write("module/data", "local change\n");
  write("staged", "changed\n");
  write("both", "staging\n");
  git("add", "both", "staged");
  write("both", "working\n");
  write("new", "added\n");
  write(".env", "changed private\n");
  write(".dovetailignore", "excluded/\n");
  mkdirSync(join(root, "excluded"));
  write("excluded/private", "do not show\n");
  const expected = git(
    "status",
    "--porcelain",
    "--no-renames",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=dirty",
  )
    .split("\0")
    .filter((row) => row && !/\.env|\.dovetailignore|excluded/.test(row));
  assert(expected.includes(" M module"));
  assert(expected.includes("D  old name") && expected.includes("A  new name"));
  const before = index();
  const subIndex = () => readFileSync(join(root, "module", ".git", "index"));
  const beforeSub = subIndex();
  const actual = pages((offset) => {
    const page = files.read("git_status_page", { limit: 2, offset });
    assert.doesNotMatch(page, /\.env|\.dovetailignore|excluded|private/);
    assert.match(page, /paths omitted/);
    assert.match(page, /submodule contents omitted/);
    return page;
  });
  assert.deepEqual(actual.rows, expected);
  assert.deepEqual(actual.offsets, [0, 2, 4]);
  assert.equal(files.read("git_status_page", { offset: expected.length }), "");
  const diff = files.read("git_diff", {});
  assert.match(diff, /Subproject commit/);
  assert.doesNotMatch(diff, /local change/);
  assert.equal(existsSync(join(root, "module", "marker")), false);
  assert.deepEqual(subIndex(), beforeSub);
  assert.deepEqual(index(), before);
});

test("F173 diff reports its source, preserves the index, redacts secrets and blocks filters", (t) => {
  const { root, files, write, git, index } = project(t);
  write("file", "base\n");
  write(".env", "private base\n");
  git("add", "file", ".env");
  git("commit", "-qm", "initial");
  write("file", "index\n");
  git("add", "file");
  write("file", "worktree\n");
  write(".env", "private new\n");
  write("new", "untracked text\nAPI_KEY=never_publish_this\n");
  const before = index();
  for (const [source, label, comparison] of [
    ["head", "HEAD → worktree", ["HEAD"]],
    ["staged", "HEAD → index", ["--cached", "HEAD"]],
    ["unstaged", "index → worktree", []],
  ] as const) {
    const diff = files.read("git_diff", { source });
    assert(diff.startsWith("Git diff • " + label), diff);
    assert(diff.includes(git("diff", ...comparison, "--", "file")));
    assert.equal(diff.includes("+untracked text"), source === "head");
    assert.doesNotMatch(diff, /never_publish_this|\.env|private/);
  }
  assert.match(files.read("git_diff", {}), /API_KEY=\[redacted\]/);
  assert.throws(() => files.read("git_diff", { path: ".env" }));
  assert.throws(() => files.read("git_diff", { source: "--no-index" }));
  write(".gitattributes", "file diff=unsafe\n");
  git("config", "diff.unsafe.textconv", "echo ran > marker");
  git("config", "diff.external", "echo ran > marker");
  assert.match(files.read("git_diff", { path: "file" }), /\+worktree/);
  write(".gitattributes", "file filter=unsafe\n");
  git("config", "filter.unsafe.clean", "echo ran > marker");
  for (const name of ["git_diff", "git_status", "git_status_page"]) {
    assert.throws(() => files.read(name, {}), /filter/);
  }
  assert.equal(existsSync(join(root, "marker")), false);
  assert.deepEqual(index(), before);
});

test("F173 review distinguishes the Git fallback from journal changes", (t) => {
  const { files, write } = project(t);
  write("file", "before\n");
  assert.equal(files.diff(), "");
  assert.match(files.reviewDiff(), /^Git diff • empty tree → worktree/);
  files.read("read_file", { path: "file" });
  files
    .prepare("replace_text", { path: "file", old: "before", new: "after" })
    .apply();
  assert.match(files.diff(), /^Diff • session journal/);
  assert.equal(files.reviewDiff(), files.diff());
});

test("F173 bounded diffs advance by displayed files even across oversized patches and untracked files", (t) => {
  const { files, write, git, index } = project(t);
  write("a", "initial\n");
  write("b", "initial\n");
  git("add", "a", "b");
  git("commit", "-qm", "initial");
  write("a", "a".repeat(35000));
  write("b", "tracked second\n");
  write("c", "c".repeat(35000));
  write("d", "untracked last\n");
  const before = index();
  const seen = pages((offset) => {
    const page = files.read("git_diff", { offset });
    assert(page.length <= 32000);
    if (offset === 0 || offset === 2) assert.match(page, /truncated/);
    return page;
  });
  assert.deepEqual(seen.offsets, [0, 1, 2, 3]);
  assert(
    seen.rows.includes("+tracked second") &&
      seen.rows.includes("+untracked last"),
  );
  write("a", "a".repeat(2 ** 21 + 100));
  assert.match(
    files.read("git_diff", {}),
    /skipped patch over 2 MiB[\s\S]*truncated.*next offset 1/,
  );
  assert.deepEqual(index(), before);
});

test("F173 unborn HEAD compares the actual worktree and separately the staged file against an empty tree", (t) => {
  const { files, write, git, index } = project(t);
  write("file", "first staged\n");
  git("add", "file");
  write("file", "actual worktree\n");
  const before = index();
  assert.match(
    files.read("git_diff", {}),
    /empty tree → worktree[\s\S]*\+actual worktree/,
  );
  assert.match(
    files.read("git_diff", { source: "staged" }),
    /empty tree → index[\s\S]*\+first staged/,
  );
  assert.deepEqual(index(), before);
});

test("F173 literal pathspecs cannot include restricted descendants after a file becomes a directory", (t) => {
  const { root, files, write, git, index } = project(t);
  write("entry", "old file\n");
  git("add", "entry");
  git("commit", "-qm", "initial");
  git("mv", "entry", "moved");
  mkdirSync(join(root, "entry"));
  write("entry/.env", "private child content\n");
  write("entry/plain", "permitted child content\n");
  git("add", "entry");
  assert.match(
    git("diff", "--no-renames", "HEAD", "--", "entry"),
    /private child content/,
  );
  const before = index();
  for (const source of ["head", "staged"]) {
    const diff = files.read("git_diff", { source });
    assert.match(diff, /permitted child content/);
    assert.match(diff, /omitted/);
    assert.doesNotMatch(diff, /private child content|\.env/);
  }
  assert.deepEqual(index(), before);
});

test("F174 full IDs and subjects match Git across 34 commits including a filtered-only page", (t) => {
  const { files, write, git, index } = project(t);
  for (let i = 1; i <= 34; i++) {
    const path = i >= 14 && i <= 20 ? ".env" : "history";
    write(path, String(i));
    git("add", path);
    git("commit", "-qm", (path === ".env" ? "hidden " : "изменение ") + i);
  }
  const expected = git("log", "--format=%H %s", "--", "history")
    .trimEnd()
    .split("\n");
  const before = index();
  const actual = pages((offset) =>
    files.read("git_log_page", { offset, limit: 7 }),
  );
  assert.equal(expected.length, 27);
  assert.deepEqual(actual.offsets, [0, 7, 14, 21, 28]);
  assert.deepEqual(actual.rows, expected);
  assert.match(files.read("git_log", {}), /next offset 20/);
  const first = expected.at(-1)!.split(" ")[0];
  const show = files.read("git_show", { commit: first });
  assert(show.startsWith(first));
  assert.match(show, /изменение 1\n/);
  assert.match(show, /history/);
  assert.throws(() => files.read("git_show", { commit: "--output=forbidden" }));
  assert.deepEqual(index(), before);
});

test("F291 a failed Git read is distinct from an empty diff and never returns stderr", (t) => {
  const { files, write, git } = project(t);
  write("value.ts", "before");
  git("add", "value.ts");
  git("commit", "-qm", "base");
  assert.equal(files.reviewDiff("value.ts"), "");
  write("value.ts", "after");
  const path = process.env.PATH;
  try {
    process.env.PATH = "";
    assert.throws(() => files.reviewDiff("value.ts"), /^Error: Git unavailable/);
  } finally {
    process.env.PATH = path;
  }
  assert.match(files.reviewDiff("value.ts"), /\+after/);
});
