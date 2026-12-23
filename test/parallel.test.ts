import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  statSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileTools } from "../src/tools/index.js";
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
    async verify(integration: string) {
      verified++;
      assert.notEqual(root, integration);
      assert.equal(readFileSync(join(root, file), "utf8"), dirty);
      execFileSync(process.execPath, ["check.cjs"], { cwd: integration });
      return { passed: true, summary: "passed" };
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
  const home = mkdtempSync(join(tmpdir(), "two-authors-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const files = new FileTools(root, home, "two-authors");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  let overlapping = false,
    commits = 0;
  const o: Comparison = {
    root,
    home,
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
    async apply(changes, assertFresh) {
      // The production writer commits new paths privately even with umask 022.
      const patch = files.prepareMerge(changes);
      assertFresh();
      patch.apply();
      commits++;
      for (const change of changes) {
        const path = join(root, change.path);
        assert.equal(readFileSync(path, "utf8"), change.after);
        if (process.platform !== "win32")
          assert.equal(statSync(path).mode & 0o777, 0o600);
      }
    },
    async verify(integration: string) {
      assert.equal(
        readFileSync(join(integration, "a"), "utf8") +
          readFileSync(join(integration, "b"), "utf8"),
        "ab",
      );
      return { passed: true, summary: "verified" };
    },
  };
  assert.equal(await compare(o), "verified");
  overlapping = true;
  await assert.rejects(compare(o), /Conflicting selected patches/);
  assert.equal(commits, 1);
  assert.equal(existsSync(join(root, "same")), false);
});

test("G09 candidate failures, interrupted checks and user changes never cross the integration boundary", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dt-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  const file = join(root, "a");
  writeFileSync(file, "dirty");
  const dependency = join(root, "b");
  writeFileSync(dependency, "stable");
  execFileSync("git", ["add", "--", "b"], { cwd: root });
  const controller = new AbortController();
  let applies = 0,
    checks = 0,
    code = 6;
  const options = {
    root,
    home: join(root, "state"),
    signal: controller.signal,
    profiles: ["A"],
    async run(tree: string) {
      writeFileSync(join(tree, "a"), "patch");
      return { code, checks: [], paths: ["a"], answer: "attempt" };
    },
    async choose() {
      return 0;
    },
    async apply() {
      applies++;
      writeFileSync(file, "should never happen");
    },
    async verify(tree: string) {
      checks++;
      assert.notEqual(tree, root);
      assert.equal(readFileSync(join(tree, "a"), "utf8"), "patch");
      assert.equal(readFileSync(file, "utf8"), "dirty");
      throw Error("failed check");
    },
  };
  await assert.rejects(compare(options), /candidate|Unavailable/);
  assert.equal(checks, 0);
  code = 0;
  await assert.rejects(compare(options), /failed check/);
  assert.equal(checks, 1);
  await assert.rejects(
    compare({
      ...options,
      async verify() {
        return { passed: false, summary: "failure" };
      },
    }),
    /failed integration verification/,
  );
  await assert.rejects(
    compare({
      ...options,
      async verify() {
        return { passed: true, summary: " " };
      },
    }),
    /Missing/,
  );
  await assert.rejects(
    compare({
      ...options,
      async verify() {
        writeFileSync(dependency, "manual");
        return { passed: true, summary: "pass" };
      },
    }),
    /Base changed/,
  );
  assert.equal(readFileSync(dependency, "utf8"), "manual");
  await assert.rejects(
    compare({
      ...options,
      async verify() {
        execFileSync("git", ["add", "--", "b"], { cwd: root });
        return { passed: true, summary: "pass" };
      },
    }),
    /Base changed/,
  );
  await assert.rejects(
    compare({
      ...options,
      async verify(tree: string) {
        writeFileSync(join(tree, "a"), "tampered");
        return { passed: true, summary: "pass" };
      },
    }),
    /Integration changed/,
  );
  await assert.rejects(
    compare({
      ...options,
      async verify() {
        controller.abort();
        return { passed: true, summary: "pass" };
      },
    }),
    /abort/i,
  );
  assert.equal(applies, 0);
  assert.equal(readFileSync(file, "utf8"), "dirty");
});
