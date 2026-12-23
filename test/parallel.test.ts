import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  realpathSync,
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

function scopedRepo(t: test.TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-scope-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
      cwd,
      windowsHide: true,
      encoding: "utf8",
      stdio: "pipe",
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      },
    }).trim();
  git(root, "init", "--template=", "-q");
  mkdirSync(join(root, "Src"));
  const file = "Src/read.txt",
    other = "Src2.txt",
    hidden = "Src/hidden.txt";
  writeFileSync(join(root, ".gitignore"), hidden + "\n");
  writeFileSync(join(root, hidden), "HIDDEN_ORIGINAL");
  writeFileSync(join(root, file), "STAGED_VERSION");
  writeFileSync(join(root, other), "OTHER_ONLY");
  git(root, "add", "--", ".");
  const staged = git(root, "rev-parse", ":" + file);
  const denied = git(root, "rev-parse", ":" + other);
  writeFileSync(join(root, file), "permitted dirty file");
  writeFileSync(join(root, "README"), "extra allowed file");
  return {
    settings: {
      root,
      home: join(root, "state"),
      signal: new AbortController().signal,
    },
    git,
    file,
    other,
    hidden,
    staged,
    denied,
  };
}

test("F048 scoped read-only batches skip unrelated bytes and refuse candidate previews", async (t) => {
  const { settings, file, other, git } = scopedRepo(t);
  const binary = join(settings.root, other);
  writeFileSync(binary, Buffer.from([0, 1, 2]));
  const seen: string[] = [];
  const options = {
    ...settings,
    profiles: ["left", "right", "empty"],
    readOnly: true,
    readPaths: [[file], ["README"], []],
    async run(tree: string, profile: string) {
      seen.push(profile);
      assert.equal(
        git(tree, "ls-files"),
        profile === "left" ? file : profile === "right" ? "README" : "",
      );
      if (profile === "left") {
        writeFileSync(join(tree, file), "READ_ONLY_EDIT");
        return {
          code: 0,
          answer: "READ_ONLY_CLAIM",
          checks: [],
          paths: [file],
        };
      }
      return { code: 0, answer: profile, checks: [], paths: [] };
    },
    async choose(
      output: string,
      drafts: (string | null)[],
      available: number[],
    ) {
      assert.deepEqual(seen.sort(), ["empty", "left", "right"]);
      assert.match(output, /Unavailable: Error: .*read-only/i);
      assert.equal(output.match(/Unavailable:/g)?.length, 1, output);
      assert.doesNotMatch(output, /READ_ONLY_|permitted dirty file/);
      assert.deepEqual(drafts, [null, null, null]);
      assert.deepEqual(available, []);
      return 0;
    },
    async verify(): Promise<never> {
      throw Error("unexpected verification");
    },
    async apply() {
      throw Error("unexpected integration");
    },
  };
  await assert.rejects(compare(options), /Unavailable selection/);
  assert.equal(
    readFileSync(join(settings.root, file), "utf8"),
    "permitted dirty file",
  );
  // An authorized binary remains unsupported. A mixed roster containing a
  // full reader or a patch workflow still needs a complete snapshot.
  for (const extra of [
    { readPaths: [[other], [], []] },
    { readPaths: [[file], undefined, []] },
    { readOnly: false },
  ])
    await assert.rejects(compare({ ...options, ...extra }), /Binary/);
  assert.equal(seen.length, 3);
});

test("F048 each restricted worker has only its permitted files, Git objects and metadata, integration sees the full snapshot", async (t) => {
  const { settings, git, file, other, hidden, staged, denied } = scopedRepo(t);
  const { root } = settings;
  const trees = new Set<string>();
  const options = {
    ...settings,
    profiles: ["limited", "empty", "full"],
    readPaths: [["Src", "README"], [], undefined],
    async run(tree: string, profile: string) {
      trees.add(tree);
      const empty = profile === "empty";
      const full = profile === "full";
      const expected = empty
        ? []
        : full
          ? [".gitignore", "README", file, other]
          : ["README", file];
      assert.deepEqual(
        git(tree, "ls-files").split("\n").filter(Boolean),
        expected,
      );
      assert.deepEqual(
        git(tree, "ls-tree", "-r", "--name-only", "HEAD")
          .split("\n")
          .filter(Boolean),
        expected,
      );
      const objects = git(
        tree,
        "cat-file",
        "--batch-all-objects",
        "--batch-check=%(objectname)",
      ).split("\n");
      assert.equal(objects.includes(staged), false);
      assert.equal(objects.includes(denied), full);
      assert.equal(objects.includes(git(root, "hash-object", file)), !empty);
      assert.equal(git(tree, "remote"), "");
      assert.equal(existsSync(join(tree, hidden)), false);
      assert.equal(existsSync(join(tree, other)), full);
      if (!full) {
        assert.deepEqual(
          readdirSync(tree).sort(),
          empty ? [".git"] : [".git", "README", "Src"],
        );
        assert(statSync(join(tree, ".git")).isDirectory());
        assert(
          !existsSync(join(tree, ".git", "objects", "info", "alternates")),
        );
        assert.equal(git(tree, "rev-list", "--all", "--count"), "1");
        assert.equal(
          git(tree, "worktree", "list", "--porcelain").match(/^worktree /gm)
            ?.length,
          1,
        );
      }
      if (!empty)
        assert.equal(
          readFileSync(join(tree, file), "utf8"),
          "permitted dirty file",
        );
      if (profile === "limited") writeFileSync(join(tree, file), "revised");
      return {
        code: 0,
        answer: profile,
        checks: [],
        paths: profile === "limited" ? [file] : [],
      };
    },
    async choose(output: string) {
      assert.doesNotMatch(output, /Unavailable/);
      assert.equal(trees.size, 3);
      return 0;
    },
    async verify(tree: string) {
      assert.equal(readFileSync(join(tree, file), "utf8"), "revised");
      assert.equal(readFileSync(join(tree, other), "utf8"), "OTHER_ONLY");
      assert.equal(git(tree, "rev-parse", ":" + other), denied);
      return { passed: true, summary: "verified" };
    },
    async apply(
      changes: { path: string; after: string | null }[],
      fresh: () => void,
    ) {
      assert.deepEqual(
        changes.map((x) => x.path),
        [file],
      );
      fresh();
      writeFileSync(join(root, file), changes[0].after!);
    },
  };
  assert.equal(await compare(options), "verified");
  assert.equal(readFileSync(join(root, file), "utf8"), "revised");
  assert.equal(git(root, "rev-parse", ":" + file), staged);
  for (const tree of trees) assert(!existsSync(tree));
});

test("F048 reject sibling paths, case aliases and invisible originals before preview, even if a callback widens the input array", async (t) => {
  const { settings, file, other, hidden } = scopedRepo(t);
  const readPaths = [["Src"], ["src"], ["Src"]];
  let observed = false;
  const options = {
    ...settings,
    profiles: ["prefix", "alias", "ignored"],
    readPaths,
    async run(tree: string, profile: string) {
      readPaths[0].push(other);
      const path =
        profile === "prefix" ? other : profile === "alias" ? file : hidden;
      if (profile === "alias") {
        assert(!existsSync(join(tree, file)));
        mkdirSync(join(tree, "Src"), { recursive: true });
      }
      // The ignored original is absent from both this tree and its index.
      // Listing it alongside a real edit must invalidate the entire proposal.
      if (profile !== "ignored") writeFileSync(join(tree, path), "outside");
      else writeFileSync(join(tree, file), "approved edit");
      return {
        code: 0,
        answer: profile,
        checks: [],
        paths: profile === "ignored" ? [file, path] : [path],
      };
    },
    async choose(output: string, _drafts: unknown, available: number[]) {
      assert.deepEqual(available, []);
      assert.doesNotMatch(
        output,
        /OTHER_ONLY|HIDDEN_ORIGINAL|permitted dirty file|approved edit/,
      );
      assert.equal(
        output.match(/Unavailable: Error: .*read scope/g)?.length,
        3,
        output,
      );
      observed = true;
      return 0;
    },
    async verify(): Promise<never> {
      throw Error("unexpected verification");
    },
    async apply(): Promise<never> {
      throw Error("unexpected write");
    },
  };
  await assert.rejects(compare(options), /Unavailable selection/);
  assert(observed);
  assert.equal(readFileSync(join(settings.root, other), "utf8"), "OTHER_ONLY");
  assert.equal(
    readFileSync(join(settings.root, hidden), "utf8"),
    "HIDDEN_ORIGINAL",
  );
  assert.equal(
    readFileSync(join(settings.root, file), "utf8"),
    "permitted dirty file",
  );
});

test("F048 malformed, sparse or misaligned scope arrays fail before dispatch", async (t) => {
  const { settings } = scopedRepo(t);
  let launched = 0;
  for (const readPaths of [
    null,
    [],
    [undefined, undefined],
    [null],
    Array(1),
    [Array(1)],
    ["Src"],
    [["Src/../other"]],
    [[".git"]],
    [["Src/*"]],
    [[".env"]],
    [["Src", "Src"]],
    [Array.from({ length: 65 }, (_, i) => "a" + i)],
  ]) {
    await assert.rejects(
      compare({
        ...settings,
        profiles: ["worker"],
        readPaths,
        async run() {
          launched++;
          throw Error("unexpected worker");
        },
      } as unknown as Comparison),
      /read scope/,
    );
  }
  assert.equal(launched, 0);
});

test("F048 a case-only grant cannot create an alias of a hidden original", async (t) => {
  const { settings, file } = scopedRepo(t);
  const alias = file.toLowerCase();
  await assert.rejects(
    compare({
      ...settings,
      profiles: ["limited"],
      readPaths: [[alias]],
      async run(tree) {
        mkdirSync(join(tree, "src"));
        writeFileSync(join(tree, alias), "alias");
        return { code: 0, answer: "attempt", checks: [], paths: [alias] };
      },
      async choose(output, _drafts, available) {
        assert.deepEqual(available, []);
        assert.match(output, /Unavailable: Error: .*read scope/);
        assert.doesNotMatch(output, /permitted dirty file/);
        return 0;
      },
      async verify() {
        throw Error("unexpected verification");
      },
      async apply() {
        throw Error("unexpected write");
      },
    }),
    /Unavailable selection/,
  );
  assert.equal(
    readFileSync(join(settings.root, file), "utf8"),
    "permitted dirty file",
  );
});

test("F048 revocation during dispatch fences the next worker and preview and cleans up the private repository", async (t) => {
  const { settings, file } = scopedRepo(t);
  let revoked = false;
  const launched: string[] = [];
  await assert.rejects(
    compare({
      ...settings,
      profiles: ["first", "second"],
      readPaths: [[file], undefined],
      authorize() {
        if (revoked) throw Error("grant revoked");
      },
      async run(tree, profile) {
        launched.push(tree);
        revoked = true;
        return { code: 0, answer: profile, checks: [], paths: [] };
      },
      async choose() {
        throw Error("unexpected disclosure");
      },
      async verify() {
        throw Error("unexpected verification");
      },
      async apply() {
        throw Error("unexpected write");
      },
    }),
    /grant revoked/,
  );
  assert.equal(launched.length, 1);
  assert(!existsSync(launched[0]));
});
