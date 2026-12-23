import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compare, type Comparison } from "../src/parallel/index.js";

test("A22 conflicting parallel workers, dirty base, explicit selection and real verification", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dovetail пример "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = "sum.cjs";
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
      cwd: root,
      stdio: "pipe",
    })
      .toString()
      .trim();
  git("init", "-q");
  writeFileSync(join(root, file), "module.exports=()=>0");
  git("add", file);
  const index = git("ls-files", "--stage");
  const dirty = "\uFEFF// пользователь\r\nmodule.exports=(a,b)=>a-b";
  writeFileSync(join(root, file), dirty);
  writeFileSync(
    join(root, "check.cjs"),
    "require('node:assert').equal(require('./sum.cjs')(2,3),5)",
  );
  writeFileSync(join(root, ".env"), "SECRET");
  writeFileSync(join(root, ".dovetailignore"), "private.txt");
  writeFileSync(join(root, "private.txt"), "confidential");
  const trees = new Set<string>();
  let verified = 0;
  const options: Comparison = {
    root,
    home: join(root, "state"),
    signal: new AbortController().signal,
    profiles: ["plus", "times"],
    async run(tree, profile) {
      trees.add(tree);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(trees.size, 2);
      assert.equal(readFileSync(join(tree, file), "utf8"), dirty);
      assert.ok(!existsSync(join(tree, ".env")));
      assert.ok(!existsSync(join(tree, "private.txt")));
      assert.ok(existsSync(join(tree, "check.cjs")));
      assert.match(
        execFileSync("git", ["worktree", "list"], { cwd: tree }).toString(),
        /worker-1/,
      );
      writeFileSync(
        join(tree, file),
        dirty.replace("a-b", profile === "plus" ? "a+b" : "a*b"),
      );
      return { code: 0, answer: profile, checks: [], paths: [file] };
    },
    async choose(output) {
      assert.match(output, /Conflict: sum.cjs/);
      assert.match(output, /a\+b/);
      assert.match(output, /a\*b/);
      return 0;
    },
    async apply(changes) {
      assert.equal(changes.length, 1);
      assert.equal(changes[0]!.before, dirty);
      writeFileSync(join(root, file), changes[0]!.after!);
    },
    async verify() {
      verified++;
      execFileSync(process.execPath, ["check.cjs"], { cwd: root });
      return "passed";
    },
  };
  assert.equal(await compare(options), "passed");
  assert.equal(verified, 1);
  assert.equal(git("ls-files", "--stage"), index);
  assert.equal(
    readFileSync(join(root, file), "utf8"),
    dirty.replace("a-b", "a+b"),
  );
  for (const tree of trees) assert.ok(!existsSync(tree));
  trees.clear();
  writeFileSync(join(root, file), dirty);
  await assert.rejects(
    compare({
      ...options,
      choose: async () => {
        writeFileSync(join(root, file), "late edit");
        return 1;
      },
    }),
    /Base changed/,
  );
  assert.equal(readFileSync(join(root, file), "utf8"), "late edit");
  assert.equal(verified, 1);
});
test("A22 repository-local Git must not be used, even as the only PATH entry", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "local-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    join(root, process.platform === "win32" ? "git.exe" : "git"),
    "not an executable",
  );
  const previous = process.env.PATH;
  try {
    process.env.PATH = root;
    await assert.rejects(
      compare({
        root,
        profiles: ["worker"],
        signal: new AbortController().signal,
      } as Comparison),
      /No Git outside/,
    );
  } finally {
    process.env.PATH = previous;
  }
});

test("A22 non-overlapping contributors merge once, conflicts stop before any writes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "two-authors-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  let overlapping = false,
    commits = 0;
  const o: Comparison = {
    root,
    home: join(root, "state"),
    profiles: ["a", "b"],
    signal: new AbortController().signal,
    async run(path, profile) {
      const file = overlapping ? "same" : profile;
      writeFileSync(join(path, file), profile);
      return { code: 0, answer: profile, checks: [], paths: [file] };
    },
    async choose() {
      return [0, 1];
    },
    async apply(changes) {
      commits++;
      for (const change of changes)
        writeFileSync(join(root, change.path), change.after!);
    },
    async verify() {
      assert.equal(
        readFileSync(join(root, "a"), "utf8") +
          readFileSync(join(root, "b"), "utf8"),
        "ab",
      );
      return "verified";
    },
  };
  assert.equal(await compare(o), "verified");
  overlapping = true;
  await assert.rejects(compare(o), /Conflicting selected patches/);
  assert.equal(commits, 1);
  assert.equal(existsSync(join(root, "same")), false);
});
