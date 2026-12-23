import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Broker, type Approval } from "../src/broker.js";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import type { GitPolicy } from "../src/tools/git-operations.js";
import { compare } from "../src/parallel/index.js";

const commit = { message: "Only reviewed file", paths: ["file.txt"] };
const branch = { branch: "feature/demo" };
function fixture(
  t: TestContext,
  worker: boolean,
  grants?: (dest: string) => GitPolicy,
  more = {},
) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-git-")));
  function dir(name: string) {
    const path = join(base, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  }
  const home = dir("home"),
    root = dir("root"),
    dest = dir("dovetail-test.git");
  const invoke = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Tester",
        "-c",
        "user.email=test@localhost",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      {
        cwd,
        encoding: "utf8",
        windowsHide: true,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
          GIT_ALLOW_PROTOCOL: "",
        },
      },
    ).trim();
  const git = (...args: string[]) => invoke(root, ...args);
  const remote = (...args: string[]) => invoke(dest, ...args);
  const write = (file: string, text: string) =>
    writeFileSync(join(root, file), text);
  const settings = join(home, "settings.json");
  const gitOperations = grants && {
    [worker ? "worker" : "main"]: grants(dest),
  };
  writeFileSync(settings, JSON.stringify({ gitOperations, ...more }));
  const owner = new Config(home, worker ? dir("parent") : root);
  owner.trust(true);
  const config = worker ? new Config(dir("private"), root, home) : owner;
  if (worker) owner.bindChild(config);
  const db = new Store(root, ":memory:");
  t.after(() => {
    db.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  const prompts: string[] = [];
  let answer = () => true;
  const approve: Approval = async (detail, scope, request, edit) => {
    assert.equal(scope, undefined);
    assert.equal(request, undefined);
    assert.equal(edit, undefined);
    prompts.push(detail);
    return answer();
  };
  const broker = new Broker(
    config,
    db,
    db.create("demo", "build").id,
    worker ? async () => false : approve,
    "workspace",
  );
  if (worker) broker.approveGit = approve;
  let call = 0;
  const run = (name: string, args: Record<string, unknown> = {}) =>
    broker.execute(
      { name, arguments: args, id: String(++call) },
      "build",
      AbortSignal.timeout(120000),
    );
  const index = () => readFileSync(join(root, ".git", "index"));
  const state = () => [
    index(),
    git("for-each-ref"),
    remote("for-each-ref"),
    git("symbolic-ref", "HEAD"),
  ];
  git("init", "-b", "main", "--template=", "-q");
  remote("init", "--bare", "--template=", "-b", "main", "-q");
  write("file.txt", "base text\n");
  write("other.txt", "another\n");
  git("add", "--", ".");
  git("commit", "-qm", "Initial");
  write("file.txt", "edited text\n");
  write("other.txt", "unrelated\n");
  return {
    owner,
    config,
    settings,
    root,
    dest,
    git,
    remote,
    write,
    run,
    state,
    broker,
    prompts,
    respond(fn: () => boolean) {
      answer = fn;
    },
  };
}
const all = (pushTo: string): GitPolicy => ({
  branch: "ask",
  commit: "ask",
  pushTo,
});
for (const worker of [false, true]) {
  const role = worker ? "worker" : "main";
  test(role + " F056 read-only Git and a branch-only grant", async (t) => {
    const f = fixture(t, worker, () => ({ branch: "ask" }));
    const { broker, run, state } = f;
    const before = state();
    for (const mode of ["plan", "review", "ask"] as const)
      assert(!broker.tools(mode, false).some((x) => x.name === "git_branch"));
    broker.permission = "read-only";
    assert((await run("git_branch", branch)).denied);
    for (const name of ["git_status", "git_diff", "git_log"])
      assert((await run(name)).ok);
    broker.permission = "workspace";
    assert.deepEqual(
      broker
        .registry("build", false)
        .filter((t) => t.tool.name === "git_branch")
        .map((t) => t.effect),
      ["protected"],
    );
    assert((await run("git_commit", commit)).denied);
    assert((await run("git_push_local", branch)).denied);
    assert.deepEqual(state(), before);
    assert.equal(f.prompts.length, 0);
    assert((await run("git_branch", branch)).ok);
    assert.equal(
      f.git("rev-parse", "feature/demo"),
      f.git("rev-parse", "HEAD"),
    );
    assert.deepEqual(state()[0], before[0]);
    assert.equal(f.git("symbolic-ref", "HEAD"), "refs/heads/main");
    assert.equal(f.prompts.length, 1);
    await assert.rejects(run("git_branch", branch));
    await assert.rejects(run("git_branch", { branch: "--force" }));
    await assert.rejects(run("git_branch", { ...branch, force: true }));
  });
  test(
    role +
      " F056 named commit, disabled hooks, one shallow local snapshot, no unrelated edits",
    async (t) => {
      const f = fixture(t, worker, all);
      const hooks = join(f.root, ".git", "hooks");
      mkdirSync(hooks, { recursive: true });
      for (const hook of [
        "pre-commit",
        "post-commit",
        "reference-transaction",
        "pre-push",
      ])
        writeFileSync(
          join(hooks, hook),
          "#!/bin/sh\necho invoked > hook-ran\nexit 1\n",
          { mode: 0o755 },
        );
      const old = f.git("rev-parse", "HEAD");
      assert((await f.run("git_commit", commit)).ok);
      const head = f.git("rev-parse", "HEAD");
      assert.notEqual(head, old);
      assert.equal(f.git("show", "HEAD:file.txt"), "edited text");
      assert.equal(f.git("show", "HEAD:other.txt"), "another");
      assert.equal(f.git("log", "-1", "--format=%an"), "Dovetail");
      assert.match(f.prompts[0], /\+edited text/);
      const before = f.state();
      assert((await f.run("git_push_local", branch)).ok);
      assert.equal(f.remote("rev-parse", "feature/demo"), head);
      assert.equal(f.remote("rev-list", "--count", "feature/demo"), "1");
      assert.equal(f.remote("show", "feature/demo:other.txt"), "another");
      assert.equal(f.state()[1], before[1]);
      assert.deepEqual(f.state()[0], before[0]);
      assert(!existsSync(join(f.root, "hook-ran")));
      assert.equal(f.prompts.length, 2);
      for (const value of [head, f.dest, "edited text", "another"])
        assert(f.prompts[1].includes(value));
      assert(!f.prompts[1].includes("unrelated"));
      await assert.rejects(f.run("git_push_local", { branch: "second" }));
    },
  );
  test(
    role +
      " F056 refusal, trust and settings revocation leave refs and index unchanged",
    async (t) => {
      const f = fixture(t, worker, all);
      const before = f.state();
      f.respond(() => false);
      assert((await f.run("git_branch", branch)).denied);
      assert((await f.run("git_commit", commit)).denied);
      assert((await f.run("git_push_local", branch)).denied);
      f.respond(() => {
        f.owner.trust(false);
        return true;
      });
      assert((await f.run("git_commit", commit)).denied);
      assert.deepEqual(f.state(), before);
      const g = fixture(t, worker, all);
      const initial = g.state();
      g.respond(() => {
        writeFileSync(g.settings, "{}");
        return true;
      });
      assert((await g.run("git_push_local", branch)).denied);
      assert((await g.run("git_branch", branch)).denied);
      assert.deepEqual(g.state(), initial);
      assert(!existsSync(join(g.dest, "shallow")));
    },
  );
  test(
    role +
      " F056 stale content, staged edits and hidden data never ride an approval",
    async (t) => {
      const f = fixture(t, worker, all);
      const before = f.state();
      f.respond(() => {
        f.write("file.txt", "changed again\n");
        return true;
      });
      await assert.rejects(
        f.run("git_commit", commit),
        /changed during approval/,
      );
      assert.deepEqual(f.state(), before);
      f.git("add", "--", "other.txt");
      const staged = f.state();
      await assert.rejects(f.run("git_commit", commit));
      assert.deepEqual(f.state(), staged);
      f.git("commit", "-qm", "other");
      f.write(".dovetailignore", "other.txt\n");
      const clean = f.state();
      await assert.rejects(f.run("git_push_local", branch));
      assert.deepEqual(f.state(), clean);
      assert.equal(f.prompts.length, 1);
    },
  );
}
test("F056 absence, file rules, custom deny, non-local destination and executable config", async (t) => {
  const off = fixture(t, true);
  off.config.settings.gitOperations = { worker: all(off.dest) };
  assert((await off.run("git_commit", commit)).denied);
  const file = fixture(t, true, all, { fileRules: [] });
  await assert.rejects(file.run("git_commit", commit));
  const custom = fixture(t, false, all, {
    custom: { read: "allow", write: "allow", protected: "deny" },
  });
  custom.broker.permission = "custom";
  assert((await custom.run("git_branch", branch)).denied);
  const remote = fixture(t, false, () => ({
    pushTo: "https://example.invalid/dovetail-test.git",
  }));
  await assert.rejects(remote.run("git_push_local", branch));
  const bad = fixture(t, false, all);
  bad.git("config", "filter.test.clean", "unused");
  await assert.rejects(bad.run("git_commit", commit));
  for (const f of [file, off, custom, remote, bad])
    assert.equal(f.prompts.length, 0);
});
test("F056 local publication rejects changed destination, tracked ignored files and redacted content", async (t) => {
  const f = fixture(t, false, all);
  const before = f.state();
  f.respond(() => {
    renameSync(f.dest, f.dest + "-old");
    mkdirSync(f.dest);
    f.remote("init", "--bare", "--template=", "-b", "main", "-q");
    return true;
  });
  await assert.rejects(
    f.run("git_push_local", branch),
    /changed during approval/,
  );
  assert.deepEqual(f.state(), before);
  f.write(".gitignore", "file.txt\n");
  await assert.rejects(f.run("git_push_local", branch));
  f.write(".gitignore", "");
  f.write("file.txt", "token=synthetic-fixture-only\n");
  f.git("commit", "-qm", "fixture", "--", "file.txt");
  await assert.rejects(f.run("git_push_local", branch));
  assert.equal(f.remote("for-each-ref"), "");
  assert.equal(f.prompts.length, 1);
});
test("F056 Git-enabled worker uses independent snapshot and never writes parent refs", async (t) => {
  const f = fixture(t, false, undefined, {
    gitOperations: { worker: { branch: "ask", commit: "ask" } },
  });
  assert((await f.run("git_branch", branch)).denied);
  const before = f.state();
  let created = false;
  await compare({
    root: f.root,
    home: f.owner.home,
    profiles: ["worker"],
    independentGit: true,
    signal: AbortSignal.timeout(120000),
    async run(root, profile, home) {
      const child = new Config(home, root, f.owner.home);
      f.owner.bindChild(child);
      assert.equal(child.gitPolicy()?.branch, "ask");
      assert(existsSync(join(root, ".git", "index")));
      const db = new Store(root, ":memory:");
      try {
        const broker = new Broker(
          child,
          db,
          db.create(profile, "build").id,
          async () => false,
          "workspace",
        );
        broker.approveGit = async () => true;
        const run = (name: string, args: Record<string, unknown>) =>
          broker.execute(
            { name, arguments: args, id: name },
            "build",
            AbortSignal.timeout(120000),
          );
        assert((await run("git_branch", branch)).ok);
        writeFileSync(join(root, "file.txt"), "independent change\n");
        assert((await run("git_commit", commit)).ok);
        created = true;
        return { code: 0, paths: ["file.txt"], checks: [], answer: "test" };
      } finally {
        db.close();
      }
    },
    async choose() {
      return -1;
    },
    async apply() {
      assert.fail();
    },
    async verify() {
      assert.fail();
    },
  });
  assert(created);
  assert.deepEqual(f.state(), before);
});
