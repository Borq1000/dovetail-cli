import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Config } from "../src/config.js";
import { interactive } from "../src/interactive.js";
import { Store } from "../src/store/index.js";
import { FileTools } from "../src/tools/index.js";
import { Terminal } from "../src/tui/index.js";

for (const scenario of ["branch", "commit", "edit", "revoke", "accept"]) {
  test("F009 compare in a dirty linked checkout • " + scenario, async (t) => {
    const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-f009-")));
    const repo = join(temp, "repo"),
      root = join(temp, "checkout"),
      home = join(temp, "home");
    mkdirSync(repo);
    mkdirSync(home, { mode: 0o700 });
    t.after(() =>
      rmSync(temp, { recursive: true, force: true, maxRetries: 3 }),
    );
    const git = (cwd: string, ...args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "core.autocrlf=false",
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@localhost",
          "-c",
          "commit.gpgSign=false",
          "-c",
          "core.hooksPath=/dev/null",
          ...args,
        ],
        { cwd, windowsHide: true, encoding: "utf8", stdio: "pipe" },
      ).trim();
    const file = "dovetail-demo.json";
    const read = (tree: string, path: string) =>
      readFileSync(join(tree, path), "utf8");
    const data = (note: string) =>
      JSON.stringify({ note, rates: { standard: 15, student: 15 } }, null, 2) +
      "\n";
    git(repo, "init", "--template=", "-q", "-b", "original");
    writeFileSync(join(repo, file), data("committed"));
    git(repo, "add", file);
    git(repo, "commit", "-qm", "original");
    git(repo, "worktree", "add", "-qb", "user", root);
    const staged = data("staged"),
      dirty = data("unstaged"),
      fixed = dirty.replace('"student": 15', '"student": 10');
    writeFileSync(join(root, file), staged);
    git(root, "add", file);
    writeFileSync(join(root, file), dirty);
    writeFileSync(join(root, "local.txt"), "untracked");
    const meta = git(root, "rev-parse", "--absolute-git-dir");
    const snapshot = () => ({
      head: read(meta, "HEAD"),
      oid: git(root, "rev-parse", "HEAD"),
      index: readFileSync(join(meta, "index")),
      staged: git(root, "show", ":" + file) + "\n",
      data: read(root, file),
      local: read(root, "local.txt"),
      cases: existsSync(join(root, "dovetail-demo.test.json")),
    });
    const before = snapshot();
    assert.equal(before.staged, staged);
    const config = new Config(home, root);
    config.trust(true);
    const db = new Store(root, home);
    const session = db.create("demo", "build");
    const trees: string[] = [];
    const bind = config.bindChild.bind(config);
    t.mock.method(config, "bindChild", (child: Config) => {
      bind(child);
      trees.push(child.root);
    });
    const begin = db.begin.bind(db);
    let interrupted: string | undefined;
    t.mock.method(db, "begin", (...args: Parameters<Store["begin"]>) => {
      begin(...args);
      // The write is approved and journalled, but no file has changed yet.
      if (
        scenario === "edit" &&
        (args[2] as { name?: string }).name === "merge"
      ) {
        interrupted = args[1];
        writeFileSync(join(root, "local.txt"), "late edit");
      }
    });
    for (const stream of [process.stdin, process.stdout]) {
      const descriptor = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", {
        value: true,
        configurable: true,
      });
      t.after(() => {
        if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
        else Reflect.deleteProperty(stream, "isTTY");
      });
    }
    t.mock.method(Terminal.prototype, "write", () => {});
    let prompts = 0;
    let expected = before;
    t.mock.method(Terminal.prototype, "ask", async () => {
      switch (++prompts) {
        case 1:
          return "yes";
        case 2: {
          assert.deepEqual(snapshot(), before);
          assert.equal(new Set(trees).size, 2);
          const dirs = trees.map((tree) => {
            assert.equal(read(tree, file), fixed);
            assert.equal(read(tree, "local.txt"), "untracked");
            assert.equal(git(tree, "show", "HEAD:" + file) + "\n", dirty);
            assert.notEqual(
              git(
                tree,
                "rev-parse",
                "--path-format=absolute",
                "--git-common-dir",
              ),
              git(
                root,
                "rev-parse",
                "--path-format=absolute",
                "--git-common-dir",
              ),
            );
            const dir = git(tree, "rev-parse", "--absolute-git-dir");
            assert.equal(
              read(dir, "HEAD").trim(),
              git(tree, "rev-parse", "HEAD"),
            );
            return dir;
          });
          assert.equal(new Set(dirs).size, 2);
          return "1,2";
        }
        case 3:
          assert.deepEqual(snapshot(), before);
          if (scenario === "branch") {
            git(root, "branch", "other");
            git(root, "symbolic-ref", "HEAD", "refs/heads/other");
            expected = { ...before, head: "ref: refs/heads/other\n" };
          } else if (scenario === "commit") {
            const oid = git(
              root,
              "commit-tree",
              "HEAD^{tree}",
              "-p",
              "HEAD",
              "-m",
              "external",
            );
            git(root, "update-ref", "HEAD", oid);
            expected = { ...before, oid };
          } else if (scenario === "revoke") {
            config.trust(false);
            config.trust(true);
          } else if (scenario === "edit") {
            expected = { ...before, local: "late edit" };
          } else expected = { ...before, data: fixed, cases: true };
          return "yes";
        default:
          throw Error("Unexpected prompt");
      }
    });
    t.mock.method(
      Terminal.prototype,
      "run",
      async (dispatch: Parameters<Terminal["run"]>[0]) => {
        await dispatch("/compare demo,demo test", new AbortController().signal);
      },
    );
    try {
      await interactive({
        db,
        session,
        config,
        permission: "workspace",
        plain: true,
        limits: { maxSteps: 12, maxActions: 13, timeoutMs: 30000 },
      });
      const events = db.events(session.id);
      const result = events.findLast(
        (event) => event.type === "worker.result",
      )?.data;
      assert.equal(prompts, 3, result?.error);
      assert.equal(
        result?.status,
        scenario === "accept" ? "verified" : "blocked",
        result?.error,
      );
      if (scenario !== "accept")
        assert.match(
          result?.error,
          scenario === "revoke"
            ? /Trust changed during confirmation|revoked/i
            : /Base changed/,
        );
      assert.equal(
        events.some((e) => e.type === "worker.applied"),
        scenario === "accept",
      );
      assert.deepEqual(db.outstanding(), []);
      assert.equal(new FileTools(root, home, session.id).hasPending(), false);
      if (scenario === "edit") {
        assert.ok(interrupted);
        const closed = events.filter(
          (e) =>
            e.type === "operation.finished" &&
            e.data.operationId === interrupted,
        );
        assert.equal(closed.length, 1);
        assert.match(closed[0].data.result.error, /Base changed/);
      }
      assert.deepEqual(snapshot(), expected);
      assert.equal(read(repo, file), data("committed"));
      assert.ok(trees.every((tree) => !existsSync(tree)));
    } finally {
      db.close();
    }
  });
}
