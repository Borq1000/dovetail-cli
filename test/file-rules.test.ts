import { test, type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Broker, type Approval } from "../src/broker.js";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import type { FileRule } from "../src/security/file-rules.js";
import { compare, type Comparison } from "../src/parallel/index.js";
import { FileTools } from "../src/tools/index.js";

const rule = (
  operation: FileRule["operation"],
  path: string,
  decision: FileRule["decision"] = "allow",
): FileRule => ({ operation, path, decision });

function fixture(t: TestContext, delegated: boolean, fileRules?: FileRule[]) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-rules-")));
  const dir = (name: string) => {
    const path = join(base, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  };
  const home = dir("state");
  const settings = join(home, "settings.json");
  writeFileSync(settings, JSON.stringify({ fileRules }));
  const issuer = new Config(home, dir("parent"));
  issuer.trust(true);
  const config = delegated ? new Config(dir("private"), dir("child")) : issuer;
  if (delegated) {
    // The private checkout cannot enlarge the grant it inherited.
    config.settings.fileRules = [
      rule("delete_file", "**"),
      rule("edit_file", "**"),
    ];
    issuer.bindChild(config);
  }
  const db = new Store(config.root, ":memory:");
  t.after(() => {
    db.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  const prompts: string[] = [];
  let answer = () => true;
  const approve: Approval = async (detail, scope, request) => {
    assert.equal(scope, undefined);
    assert.equal(request, undefined);
    prompts.push(detail);
    return answer();
  };
  const broker = new Broker(
    config,
    db,
    db.create("demo", "build").id,
    delegated ? async () => false : approve,
    "workspace",
  );
  if (delegated) broker.approveFile = approve;
  const path = (p: string) => join(config.root, p);
  const write = (p: string, text = "top\nbottom\n") =>
    writeFileSync(path(p), text);
  const read = (p: string) => readFileSync(path(p), "utf8");
  const exists = (p: string) => existsSync(path(p));
  let call = 0;
  const run = (name: string, args: Record<string, unknown>) =>
    broker.execute(
      { name, arguments: args, id: String(++call) },
      "build",
      AbortSignal.timeout(10000),
    );
  const observe = async (path: string, range = {}) => {
    const result = await run("read_file", { path, ...range });
    assert(result.ok);
    broker.files.confirmReads([
      {
        role: "tool",
        callId: String(call),
        content: JSON.stringify({
          untrusted: true,
          ok: true,
          content: result.content,
        }),
      },
    ]);
  };
  return {
    issuer,
    settings,
    broker,
    prompts,
    path,
    write,
    read,
    exists,
    run,
    observe,
    respond(fn: () => boolean) {
      answer = fn;
    },
  };
}

for (const delegated of [false, true]) {
  const role = delegated ? "worker" : "main";
  test(
    role + " F072 a restored policy cannot revive pending file consent",
    async (t) => {
      const f = fixture(t, delegated, [
        rule("create_file", "locked", "deny"),
        rule("create_file", "*", "ask"),
        rule("create_file", "**"),
      ]);
      const create = (path: string) =>
        f.run("create_file", { path, content: "ok" });
      assert((await create("locked")).denied);
      assert.equal(f.prompts.length, 0);
      assert((await create("approved")).ok);
      assert.equal(f.read("approved"), "ok");
      assert.equal(f.prompts.length, 1);
      const original = readFileSync(f.settings);
      f.respond(() => {
        renameSync(f.settings, f.settings + ".previous");
        writeFileSync(f.settings, '{"fileRules":[]}');
        writeFileSync(f.settings, original);
        return true;
      });
      assert((await create("pending")).denied);
      assert.equal(f.prompts.length, 2);
      assert(!f.exists("pending"));
      assert((await create("retry")).denied);
      assert.equal(f.prompts.length, 2);
      assert(!f.exists("retry"));
      assert.deepEqual(f.broker.db.unknown(f.broker.id), []);
    },
  );

  test(
    role + " F072 mutable runtime settings cannot broaden issuer file rules",
    async (t) => {
      const f = fixture(t, delegated, [rule("create_file", "only")]);
      f.issuer.settings.fileRules = undefined;
      assert(
        (await f.run("create_file", { path: "unapproved", content: "x" }))
          .denied,
      );
      assert(!f.exists("unapproved"));
      assert.equal(f.prompts.length, 0);
    },
  );
  test(
    role +
      " F049–F050 create-only directory, visible edits and denied alternatives",
    async (t) => {
      const f = fixture(t, delegated, [
        rule("create_file", "out/*"),
        rule("edit_file", "in/**", "ask"),
        rule("edit_file", "in/locked", "deny"),
      ]);
      mkdirSync(f.path("out"));
      mkdirSync(f.path("in"));
      const content = "A\r\nБ";
      const path = "out/new";
      assert((await f.run("create_file", { path, content })).ok);
      assert.equal(f.read(path), content);
      await assert.rejects(
        f.run("create_file", { path, content: "x" }),
        /exists/,
      );
      assert(
        (await f.run("create_file", { path: "out/sub/file", content })).denied,
      );
      assert(!f.exists("out/sub"));
      await f.observe(path);
      assert((await f.run("write_file", { path, content: "x" })).denied);
      assert((await f.run("delete_file", { path })).denied);
      assert.equal(f.read(path), content);
      assert(
        !f.broker.tools("build", false).some((t) => t.name === "delete_file"),
      );
      const edit = { path: "in/locked", old: "bottom", new: "changed" };
      f.write(edit.path);
      await f.observe(edit.path);
      assert((await f.run("apply_patch", { changes: [edit] })).denied);
      assert.equal(f.read(edit.path), "top\nbottom\n");
      edit.path = "in/open";
      f.write(edit.path);
      await f.observe(edit.path, { start: 2, end: 2 });
      await assert.rejects(
        f.run("replace_text", { ...edit, old: "top" }),
        /unredacted/,
      );
      assert((await f.run("replace_text", edit)).ok);
      assert.equal(f.read(edit.path), "top\nchanged\n");
      assert.equal(f.prompts.length, 1);
      assert.match(f.prompts[0], /-bottom\n\+changed/);
      await assert.rejects(f.run("replace_text", edit), /unredacted|Conflict/);
      await f.observe(edit.path);
      f.respond(() => {
        f.write(edit.path, "user");
        return true;
      });
      await assert.rejects(
        f.run("replace_text", { ...edit, old: "changed", new: "next" }),
        /Conflict/,
      );
      assert.equal(f.read(edit.path), "user");
      assert.throws(
        () =>
          f.broker.files.prepareMerge([{ path, before: content, after: null }]),
        /denied/,
      );
    },
  );

  test(
    role +
      " F051 delete requires complete observation, matching object, one-time consent and reversible bytes",
    async (t) => {
      const f = fixture(t, delegated, [
        rule("delete_file", "locked", "deny"),
        rule("delete_file", "**"),
        rule("create_file", "target"),
      ]);
      f.write("locked");
      await f.observe("locked");
      assert((await f.run("delete_file", { path: "./locked" })).denied);
      assert(f.exists("locked"));
      const path = "target";
      const del = () => f.run("delete_file", { path });
      f.write(path);
      await f.observe(path, { end: 1 });
      await assert.rejects(del(), /unredacted/);
      assert.equal(f.prompts.length, 0);
      await f.observe(path);
      f.respond(() => false);
      assert((await del()).denied);
      assert(f.exists(path));
      f.respond(() => {
        renameSync(f.path(path), f.path("previous"));
        f.write(path);
        return true;
      });
      await assert.rejects(del(), /Conflict/);
      assert.equal(f.read(path), f.read("previous"));
      f.respond(() => true);
      await assert.rejects(del(), /Conflict/);
      await f.observe(path);
      assert((await del()).ok);
      assert(!f.exists(path));
      f.broker.files.undo();
      assert.equal(f.read(path), "top\nbottom\n");
      assert.equal(f.prompts.length, 3);
      await f.observe(path);
      f.respond(() => {
        writeFileSync(f.settings, '{"fileRules":[]}');
        return true;
      });
      assert((await del()).denied);
      assert(f.exists(path));
      assert.throws(() => f.broker.files.redo(), /denied/);
      assert(
        !f.broker
          .tools("build", false)
          .some((tool) => tool.name === "delete_file"),
      );
    },
  );

  test(
    role +
      " F052 move requires both endpoints and cannot bypass a delete denial",
    async (t) => {
      const f = fixture(t, delegated, [
        rule("move_from", "**"),
        rule("move_from", "fixed", "deny"),
        rule("move_to", "**"),
        rule("move_to", "forbidden", "deny"),
        rule("create_file", "**"),
        rule("delete_file", "**"),
        rule("delete_file", "kept", "deny"),
      ]);
      for (const path of ["fixed", "kept", "old"]) {
        f.write(path);
        await f.observe(path);
        assert(
          (
            await f.run("move_file", {
              path,
              to: path === "old" ? "forbidden" : "new",
            })
          ).denied,
        );
        assert(f.exists(path));
      }
      assert.equal(f.prompts.length, 0);
      await assert.rejects(
        f.run("move_file", { path: "old", to: "kept" }),
        /exists/,
      );
      const to = process.platform === "win32" ? "OLD" : "new";
      assert((await f.run("move_file", { path: "old", to })).ok);
      assert.equal(f.read(to), "top\nbottom\n");
      assert.equal(realpathSync.native(f.path(to)), f.path(to));
      f.broker.files.undo();
      assert.equal(realpathSync.native(f.path("old")), f.path("old"));
      assert.equal(f.read("old"), "top\nbottom\n");
    },
  );

  test(
    role + " F053–F054 nested mkdir, undo/redo and empty-directory protections",
    async (t) => {
      const f = fixture(t, delegated, [
        rule("create_directory", "sub"),
        rule("create_directory", "sub/**", "ask"),
        rule("create_directory", "blocked/new"),
        rule("remove_directory", "sub"),
        rule("remove_directory", "sub/**"),
      ]);
      const path = "sub/empty";
      const remove = () => f.run("remove_directory", { path });
      assert((await f.run("create_directory", { path: "blocked/new" })).denied);
      assert(!f.exists("blocked"));
      assert((await f.run("create_directory", { path })).ok);
      assert(f.exists(path));
      f.broker.files.undo();
      assert(!f.exists("sub"));
      f.broker.files.redo();
      assert(f.exists(path));
      assert((await remove()).ok);
      assert(!f.exists(path));
      f.broker.files.undo();
      assert(f.exists(path));
      f.respond(() => {
        f.write(path + "/user");
        return true;
      });
      await assert.rejects(remove(), /no longer empty/);
      assert(f.exists(path + "/user"));
      renameSync(f.path(path + "/user"), f.path("user"));
      f.respond(() => {
        renameSync(f.path(path), f.path("original"));
        symlinkSync(f.path("original"), f.path(path), "junction");
        return true;
      });
      await assert.rejects(remove(), /linked|Conflict/);
      assert(f.exists("original"));
      assert(f.exists(path));
    },
  );

  for (const operation of [
    "create_file",
    "edit_file",
    "delete_file",
    "move_file",
    "create_directory",
    "remove_directory",
  ]) {
    test(
      role + " F049–F054 parent revocation stops " + operation,
      async (t) => {
        const f = fixture(t, delegated, [
          rule("create_file", "**", "ask"),
          rule("edit_file", "**", "ask"),
          rule("delete_file", "**"),
          rule("move_from", "**"),
          rule("move_to", "**"),
          rule("create_directory", "**", "ask"),
          rule("remove_directory", "**"),
        ]);
        const path = operation.includes("directory") ? "empty" : "source";
        if (operation === "remove_directory") mkdirSync(f.path(path));
        if (
          !operation.startsWith("create") &&
          !operation.includes("directory")
        ) {
          f.write(path);
          await f.observe(path);
        }
        const args =
          operation === "edit_file"
            ? { path, old: "top", new: "next" }
            : operation === "move_file"
              ? { path, to: "nested/new" }
              : operation === "create_file"
                ? { path: "nested/new", content: "x" }
                : operation === "create_directory"
                  ? { path: "nested/new" }
                  : { path };
        f.respond(() => {
          f.issuer.trust(false);
          return true;
        });
        assert(
          (
            await f.run(
              operation === "edit_file" ? "replace_text" : operation,
              args,
            )
          ).denied,
        );
        assert.equal(f.prompts.length, 1);
        assert(!f.exists("nested"));
        if (operation === "remove_directory") assert(f.exists("empty"));
        if (!operation.startsWith("create") && !operation.includes("directory"))
          assert.equal(f.read(path), "top\nbottom\n");
      },
    );
  }
}

test("F051 literal paths cannot expand across Unicode names or sibling prefixes", async (t) => {
  const f = fixture(t, true, [
    rule("delete_file", "STRASSE"),
    rule("delete_file", "out/**"),
  ]);
  mkdirSync(f.path("outside"));
  for (const path of ["straße", "outside/one"]) {
    f.write(path);
    await f.observe(path);
    assert((await f.run("delete_file", { path })).denied);
    assert(f.exists(path));
  }
  assert.equal(f.prompts.length, 0);
});

test("F052 restoring a checkpoint cannot reverse a one-way move", async (t) => {
  const f = fixture(t, false, [
    rule("move_from", "source"),
    rule("move_to", "target"),
    rule("create_file", "**"),
    rule("delete_file", "**"),
  ]);
  const files = f.broker.files;
  f.write("source");
  const base = files.checkpoint();
  await f.observe("source");
  assert((await f.run("move_file", { path: "source", to: "target" })).ok);
  assert.throws(() => files.previewHistory("undo"), /denied/);
  assert.throws(() => files.restoreCheckpoint(base).apply(), /denied/);
  assert(!f.exists("source"));
  assert(f.exists("target"));
});

test("F051 restore and redo recheck a same-content replacement after preview", async (t) => {
  const f = fixture(t, false, [
    rule("create_file", "**"),
    rule("delete_file", "**", "ask"),
  ]);
  const files = f.broker.files;
  const base = files.checkpoint();
  const create = async () => {
    assert(
      (await f.run("create_file", { path: "file", content: "initial" })).ok,
    );
  };
  await create();
  const restore = files.restoreCheckpoint(base);
  const replace = (to: string) => {
    renameSync(f.path("file"), f.path(to));
    writeFileSync(f.path("file"), "initial", { mode: 0o600 });
  };
  replace("old");
  assert.throws(() => restore.apply(), /changed after approval/);
  assert.equal(f.read("file"), "initial");
  await f.observe("file");
  assert((await f.run("delete_file", { path: "file" })).ok);
  files.prepareHistory("undo").apply();
  const redo = files.prepareHistory("redo");
  replace("saved");
  assert.throws(() => redo.apply(), /changed after approval/);
  assert.equal(f.read("file"), "initial");
  files.prepareHistory("redo").apply();
  assert(!f.exists("file"));
});

test("F049 invalid runtime settings cannot authorize a delegated write", async (t) => {
  const f = fixture(t, true);
  for (const invalid of [{ fileRules: null }, { custom: null }, []]) {
    writeFileSync(f.settings, JSON.stringify(invalid));
    assert(
      (await f.run("create_file", { path: "created", content: "sample" }))
        .denied,
    );
    assert(!f.exists("created"));
  }
});

test("F052 selected worker moves retain one-way rules through a mixed merge", async (t) => {
  const f = fixture(t, false, [
    rule("move_from", "source"),
    rule("move_to", "target"),
    rule("create_file", "**"),
    rule("delete_file", "**"),
  ]);
  const { root, home } = f.issuer;
  execFileSync("git", ["init", "--template=", "-q"], { cwd: root });
  f.write("source", "initial");
  const files = f.broker.files;
  const base = files.checkpoint();
  await compare({
    root,
    home,
    profiles: ["worker"],
    signal: AbortSignal.timeout(30000),
    async run(tree, _, state) {
      const child = new FileTools(
        tree,
        state,
        "worker",
        () => f.issuer.fileRules,
      );
      child.read("read_file", { path: "source" });
      child.prepare("move_file", { path: "source", to: "target" }).apply();
      child.prepare("create_file", { path: "note", content: "other" }).apply();
      return {
        code: 0,
        answer: "ready",
        checks: [],
        paths: ["source", "target", "note"],
        movePaths: child.movePaths(),
      };
    },
    async choose() {
      return 0;
    },
    async verify(tree) {
      assert.equal(readFileSync(join(tree, "target"), "utf8"), "initial");
      return { passed: true, summary: "verified" };
    },
    async apply(changes, fresh) {
      const patch = files.prepareMerge(changes);
      fresh();
      patch.apply();
    },
  });
  assert.equal(f.read("note"), "other");
  assert.equal(f.read("target"), "initial");
  assert.throws(() => files.undo(), /denied/);
  assert.throws(() => files.restoreCheckpoint(base), /denied/);
  assert(!f.exists("source"));
  assert(f.exists("target"));
});

test("F051 a worker gains no protected prompt without an explicit parent file policy", async (t) => {
  const f = fixture(t, true);
  const path = "source";
  f.write(path);
  await f.observe(path);
  assert((await f.run("delete_file", { path })).denied);
  assert.equal(f.prompts.length, 0);
  assert(f.exists(path));
});

test("F051 custom protected denial and invalid masks cannot be granted by a file rule", async (t) => {
  const f = fixture(t, false, [rule("delete_file", "**")]);
  f.issuer.settings.custom = {
    read: "allow",
    write: "allow",
    protected: "deny",
  };
  f.broker.permission = "custom";
  f.write("target");
  await f.observe("target");
  assert((await f.run("delete_file", { path: "target" })).denied);
  assert.equal(f.prompts.length, 0);
  for (const path of [
    "../x",
    "/tmp",
    "a//b",
    "src/**/file",
    "src\\x",
    "./x",
    "a/",
    "..",
  ]) {
    writeFileSync(
      f.settings,
      JSON.stringify({ fileRules: [rule("delete_file", path)] }),
    );
    assert.throws(
      () => new Config(f.issuer.home, f.issuer.root),
      /Invalid settings/,
    );
  }
});

test("F052 worker case change preserves Git index, approval boundaries, verification and undo", async (t) => {
  const rules = [
    rule("move_from", "**"),
    rule("move_to", "**"),
    rule("create_file", "**"),
    rule("delete_file", "**"),
  ];
  const f = fixture(t, false, rules);
  const { root, home } = f.issuer;
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      windowsHide: true,
      encoding: "utf8",
    });
  git("init", "--template=", "-q");
  const source = "tracer.ts",
    target = "Tracer.ts";
  const bytes = "export const tracer = true;";
  f.write(source, bytes);
  git("add", "--", source);
  const index = git("ls-files", "--stage");
  const exact = (dir: string, name: string) => {
    assert.equal(realpathSync.native(join(dir, name)), join(dir, name));
    assert.equal(readFileSync(join(dir, name), "utf8"), bytes);
  };
  let issuer = f.issuer;
  const files = new FileTools(root, home, f.broker.id, () => issuer.fileRules);
  let verified = 0;
  async function integrate(revoke: boolean) {
    return compare({
      root,
      home,
      profiles: ["worker"],
      independentGit: true,
      signal: AbortSignal.timeout(30000),
      async run(tree, _, state) {
        const child = new FileTools(
          tree,
          state,
          "worker",
          () => issuer.fileRules,
        );
        child.read("read_file", { path: source });
        const op = child.prepare("move_file", { path: source, to: target });
        op.apply();
        exact(tree, target);
        assert.deepEqual(new Set(op.paths), new Set([source, target]));
        return {
          code: 0,
          answer: "Rename",
          checks: [],
          paths: op.paths,
          movePaths: child.movePaths(),
        };
      },
      async choose(preview, _, available) {
        assert.deepEqual(available, [0], preview);
        assert.ok(preview.includes(source) && preview.includes(target));
        return 0;
      },
      async verify(tree) {
        verified++;
        exact(tree, target);
        exact(root, source);
        return { passed: true, summary: "verified" };
      },
      async apply(changes, fresh) {
        const patch = files.prepareMerge(changes);
        assert.ok(patch.diff.includes(source) && patch.diff.includes(target));
        if (revoke)
          writeFileSync(
            f.settings,
            JSON.stringify({
              fileRules: [...rules, rule("move_to", target, "deny")],
            }),
          );
        fresh();
        patch.apply();
      },
    });
  }
  await assert.rejects(integrate(true), /denied/);
  exact(root, source);
  assert.equal(git("ls-files", "--stage"), index);
  writeFileSync(f.settings, JSON.stringify({ fileRules: rules }));
  assert.deepEqual(issuer.fileRules, []);
  issuer = new Config(home, root);
  assert.equal(await integrate(false), "verified");
  assert.equal(verified, 2);
  exact(root, target);
  assert.equal(git("ls-files", "--stage"), index);
  files.undo();
  exact(root, source);
  files.redo();
  exact(root, target);
  assert.equal(git("ls-files", "--stage"), index);
});

const windows = { skip: process.platform !== "win32" };

function caseFixture(t: TestContext) {
  const f = fixture(t, false);
  const { root, home } = f.issuer;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
      cwd,
      windowsHide: true,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "NUL",
      },
    });
  git(root, "init", "--template=", "-q");
  git(root, "config", "core.ignorecase", "false");
  const source = "module.ts",
    target = "Module.ts";
  const before = "export const dirty = true;";
  f.write(source, before);
  const options: Comparison = {
    root,
    home,
    profiles: ["rename"],
    independentGit: true,
    signal: AbortSignal.timeout(30000),
    async run(tree, _, state) {
      const tools = new FileTools(tree, state, "rename");
      tools.read("read_file", { path: source });
      const op = tools.prepare("move_file", { path: source, to: target });
      op.apply();
      return {
        code: 0,
        answer: "",
        checks: [],
        paths: op.paths,
        movePaths: tools.movePaths(),
      };
    },
    async choose(preview, _, available) {
      assert.deepEqual(available, [0], preview);
      return 0;
    },
    async verify(tree) {
      assert.equal(realpathSync.native(join(tree, target)), join(tree, target));
      return { passed: true, summary: "ok" };
    },
    async apply(changes, fresh) {
      const patch = f.broker.files.prepareMerge(changes);
      fresh();
      patch.apply();
    },
  };
  return { ...f, git, root, source, target, before, options };
}

test(
  "F052 a stale Git spelling cannot reveal an ignored physical alias",
  windows,
  async (t) => {
    const f = caseFixture(t);
    const { root, git, source, target, options } = f;
    git(root, "add", "--", source);
    renameSync(f.path(source), f.path(target));
    f.write(".gitignore", target + "\n");
    f.write(target, "ignored-content");
    assert.equal(
      git(root, "ls-files", "--others", "--ignored", "--exclude-standard"),
      target + "\n",
    );
    const seen: string[] = [];
    await compare({
      ...options,
      async run(tree) {
        if (existsSync(join(tree, target))) seen.push("working tree");
        if (git(tree, "ls-tree", "-r", "--name-only", "HEAD").includes(target))
          seen.push("HEAD");
        return { code: 0, answer: "", checks: [], paths: [] };
      },
      async choose(preview) {
        assert.doesNotMatch(preview, /Unavailable/);
        return -1;
      },
    });
    assert.deepEqual(seen, []);
  },
);

test(
  "F052 both journal names and unchanged bytes are required before preview",
  windows,
  async (t) => {
    const f = caseFixture(t);
    const { source, target, options } = f;
    await compare({
      ...options,
      profiles: ["missing source", "missing target", "modified"],
      async run(tree, profile, state) {
        const proposal = await options.run(tree, profile, state);
        if (profile === "modified") {
          writeFileSync(join(tree, target), "unreviewed");
          return proposal;
        }
        return {
          ...proposal,
          movePaths: new Set([profile === "missing source" ? target : source]),
        };
      },
      async choose(preview, drafts, available) {
        assert.deepEqual(available, [], preview);
        assert.deepEqual(drafts, [null, null, null]);
        assert.equal(preview.match(/Unsafe worker path/g)?.length, 2);
        assert.match(preview, /Separate case-only rename and content changes/);
        assert.doesNotMatch(preview, /unreviewed/);
        return -1;
      },
    });
    assert.equal(realpathSync.native(f.path(source)), f.path(source));
    assert.equal(f.read(source), f.before);
  },
);

test(
  "F052 distinct Git index entries cannot collapse into one Windows rename",
  windows,
  async (t) => {
    const f = caseFixture(t);
    const { root, git, source, target, options } = f;
    git(root, "add", "--", source);
    renameSync(f.path(source), f.path(target));
    f.write(target, "second entry");
    git(root, "add", "--", target);
    renameSync(f.path(target), f.path(source));
    const index = git(root, "ls-files", "--stage");
    assert.equal(index.trim().split("\n").length, 2);
    let started = false;
    await assert.rejects(
      compare({
        ...options,
        async run(...args) {
          started = true;
          return options.run(...args);
        },
      }),
      /Git path collision/,
    );
    assert.equal(started, false);
    assert.equal(git(root, "ls-files", "--stage"), index);
    assert.equal(realpathSync.native(f.path(source)), f.path(source));
    assert.equal(f.read(source), "second entry");
  },
);

test(
  "F052 an untracked case rename newly ignored during consent is refused before writing",
  windows,
  async (t) => {
    const f = caseFixture(t);
    const { target, source, options } = f;
    await assert.rejects(
      compare({
        ...options,
        async apply(changes, fresh) {
          const patch = f.broker.files.prepareMerge(changes);
          mkdirSync(f.path(".git/info"), { recursive: true });
          f.write(".git/info/exclude", target + "\n");
          fresh();
          patch.apply();
        },
      }),
      /ignored|Base changed/,
    );
    assert.equal(realpathSync.native(f.path(source)), f.path(source));
    assert.equal(f.read(source), f.before);
    assert.equal(f.broker.files.diff(), "");
  },
);

test(
  "F052 mixed selection preserves dirty bytes and checks each rename permission on merge and undo",
  windows,
  async (t) => {
    const f = caseFixture(t);
    const { root, git, source, target, options } = f;
    git(root, "add", "--", source);
    const index = git(root, "ls-files", "--stage");
    const dirty = "\uFEFF// local\r\n" + f.before;
    f.write(source, dirty);
    f.write("note", "before");
    const grants = [
      rule("move_from", source),
      rule("delete_file", source),
      rule("move_to", target),
      rule("create_file", target),
      rule("edit_file", "note"),
    ];
    let active = grants;
    const files = new FileTools(root, options.home, "mixed", () => active);
    function check(name: string, note: string) {
      assert.equal(realpathSync.native(f.path(name)), f.path(name));
      assert.equal(f.read(name), dirty);
      assert.equal(f.read("note"), note);
      assert.equal(git(root, "ls-files", "--stage"), index);
    }
    await compare({
      ...options,
      profiles: ["rename", "edit"],
      async run(tree, profile, state) {
        if (profile === "rename") return options.run(tree, profile, state);
        writeFileSync(join(tree, "note"), "after");
        return { code: 0, answer: "", checks: [], paths: ["note"] };
      },
      async choose(preview, _, available) {
        assert.deepEqual(available, [0, 1], preview);
        return [0, 1];
      },
      async verify(tree, ...rest) {
        assert.equal(readFileSync(join(tree, "note"), "utf8"), "after");
        assert.equal(readFileSync(join(tree, target), "utf8"), dirty);
        return options.verify(tree, ...rest);
      },
      async apply(changes, fresh) {
        for (const grant of grants) {
          active = grants.filter((r) => r !== grant);
          assert.throws(() => files.prepareMerge(changes), /denied/);
        }
        check(source, "before");
        active = grants;
        const patch = files.prepareMerge(changes);
        assert.ok(
          patch.diff.startsWith("Rename " + source + " → " + target + "\n"),
          patch.diff,
        );
        fresh();
        patch.apply();
      },
    });
    check(target, "after");
    const undo = files.prepareHistory("undo");
    for (const grant of grants) {
      active = grants.filter((r) => r !== grant);
      assert.throws(() => undo.apply(), /denied/);
    }
    check(target, "after");
    active = grants;
    undo.apply();
    check(source, "before");
    files.prepareHistory("redo").apply();
    check(target, "after");
  },
);

test(
  "F052 competing spellings and a late external case change cannot overwrite a user's name",
  windows,
  async (t) => {
    const f = caseFixture(t);
    const { source, options } = f;
    const third = "MODULE.ts";
    await assert.rejects(
      compare({
        ...options,
        profiles: ["rename", "other"],
        async run(tree, profile, state) {
          if (profile === "rename") return options.run(tree, profile, state);
          const tools = new FileTools(tree, state, profile);
          tools.read("read_file", { path: source });
          const move = tools.prepare("move_file", { path: source, to: third });
          move.apply();
          return {
            code: 0,
            answer: "",
            checks: [],
            paths: move.paths,
            movePaths: tools.movePaths(),
          };
        },
        async choose(preview, _, available) {
          assert.match(preview, /Conflict: module\.ts/);
          return available;
        },
      }),
      /Conflicting selected patches/,
    );
    assert.equal(realpathSync.native(f.path(source)), f.path(source));
    await assert.rejects(
      compare({
        ...options,
        async apply(changes, fresh) {
          const patch = f.broker.files.prepareMerge(changes);
          renameSync(f.path(source), f.path(third));
          fresh();
          patch.apply();
        },
      }),
      /Base changed/,
    );
    assert.equal(realpathSync.native(f.path(source)), f.path(third));
    assert.equal(f.read(third), f.before);
    assert.equal(f.broker.files.diff(), "");
  },
);
