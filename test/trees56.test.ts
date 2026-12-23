import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { FileTools } from "../src/tools/index.js";
import { Journal, MAX, sha } from "../src/tools/files.js";
import type { FileRules } from "../src/security/file-rules.js";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { Terminal } from "../src/tui/index.js";
import { interactive } from "../src/interactive.js";

const binary = Buffer.from([255, 0, 7, 192, 175, 13, 10]);
const text = Buffer.from("\uFEFFпример\r\nlast");
const allowed = () => {};

function fixture(t: TestContext, rules: () => FileRules = () => undefined) {
  const temp = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "dt-tree56-")),
  );
  const home = join(temp, "home"),
    root = join(temp, "root");
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(root, { mode: 0o700 });
  t.after(() => {
    function cleanup(path: string) {
      assert(path === temp || path.startsWith(temp + sep));
      const stat = fs.lstatSync(path);
      if (stat.isDirectory()) {
        assert.equal(fs.realpathSync.native(path), path);
        for (const child of fs.readdirSync(path)) cleanup(join(path, child));
        fs.rmdirSync(path);
      } else fs.unlinkSync(path);
    }
    cleanup(temp);
  });
  const put = (path: string, content: Buffer | string) => {
    const file = join(root, path);
    assert(file.startsWith(root + sep));
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const get = (path: string) => fs.readFileSync(join(root, path));
  const open = (id = "test") => new FileTools(root, home, id, rules);
  const files = open();
  return { root, home, get, put, open, files };
}

test("F161 manifest and journal restore binary and text exactly across reopen, undo and redo", (t) => {
  const { files, open, put, get, root } = fixture(t);
  for (const [path, bytes] of [
    ["raw", binary],
    ["source", text],
    ["empty", Buffer.alloc(0)],
  ] as const) {
    put(path, bytes);
    const plan = files.prepareTree(["delete", path], allowed);
    assert(plan.protected && plan.askOnce);
    assert.deepEqual(plan.paths, [path]);
    assert(plan.diff.includes(sha(bytes)));
    assert(!plan.diff.includes("пример"));
    assert.deepEqual(get(path), bytes);
    plan.apply();
    assert(!fs.existsSync(join(root, path)));
    assert(open().diff().includes(sha(bytes)));
    const undo = open().prepareHistory("undo");
    assert(undo.diff.includes(sha(bytes)));
    undo.apply();
    assert.deepEqual(get(path), bytes);
    open().prepareHistory("redo").apply();
    assert(!fs.existsSync(join(root, path)));
    open().undo();
    assert.deepEqual(get(path), bytes);
  }
});

for (const action of ["move", "delete"]) {
  test(
    "F161 F163 " +
      action +
      " tree preserves nested contents, empty directories, modes and journal forks",
    (t) => {
      const { open, root, home, put, get } = fixture(t);
      const db = new Store(root, home);
      try {
        const session = db.create("demo", "build").id;
        put("old/a", text);
        put("old/deep/b", binary);
        fs.mkdirSync(join(root, "old", "empty"));
        fs.mkdirSync(join(root, "other"));
        const mode = fs.statSync(join(root, "old")).mode & 0o777;
        const files = open(session);
        const point = files.checkpoint();
        const moving = action === "move";
        const plan = files.prepareTree(
          moving ? ["move", "old", "other/new"] : ["delete", "old"],
          allowed,
        );
        const names = ["old", "old/a", "old/deep", "old/deep/b", "old/empty"];
        const paths = moving
          ? names.concat(names.map((n) => n.replace("old", "other/new")))
          : names;
        assert.deepEqual(plan.paths.toSorted(), paths.toSorted());
        for (const path of paths)
          assert(plan.diff.includes(JSON.stringify(path)));
        const result = JSON.parse(plan.apply());
        assert.deepEqual(
          result.changes.map((c: { path: string }) => c.path).sort(),
          paths.toSorted(),
        );
        assert(!fs.existsSync(join(root, "old")));
        const check = (prefix: string) => {
          assert.deepEqual(get(prefix + "/deep/b"), binary);
          assert.deepEqual(get(prefix + "/a"), text);
          assert.deepEqual(fs.readdirSync(join(root, prefix, "empty")), []);
          assert.equal(fs.statSync(join(root, prefix)).mode & 0o777, mode);
        };
        if (moving) check("other/new");
        const fork = open(db.fork(session).id);
        assert(fork.diff().includes(sha(binary)));
        assert.throws(() => fork.undo(), /Nothing/);
        open(session).prepareHistory("undo").apply();
        check("old");
        assert(!fs.existsSync(join(root, "other/new")));
        open(session).prepareHistory("redo").apply();
        open(session).restoreCheckpoint(point).apply();
        check("old");
        assert(!fs.existsSync(join(root, "other/new")));
      } finally {
        db.close();
      }
    },
  );
}

test("F163 binary move never overwrites, including undo with a recreated source", (t) => {
  const { files, put, get, root, open } = fixture(t);
  put("a", binary);
  put("occupied", "keep");
  assert.throws(
    () => files.prepareTree(["move", "a", "occupied"], allowed),
    /exists/,
  );
  const plan = files.prepareTree(["move", "a", "target"], allowed);
  plan.apply();
  assert.deepEqual(get("target"), binary);
  assert(!fs.existsSync(join(root, "a")));
  const undo = open().prepareHistory("undo");
  put("a", "manual");
  assert.throws(() => undo.apply(), /Conflict/);
  assert.deepEqual(get("target"), binary);
  assert.equal(get("a").toString(), "manual");
  assert.equal(get("occupied").toString(), "keep");
  put("a", binary);
  assert.match(open().diff(), /External/);
});

for (const change of [
  "child",
  "parent",
  "identity",
  "data",
  "occupied",
  "revoked",
]) {
  test("F161 F163 revalidate after acquiring writer lock: " + change, (t) => {
    const { root, files, put, get } = fixture(t);
    put("old/item", binary);
    fs.mkdirSync(join(root, "other"));
    let revoked = false;
    const plan = files.prepareTree(["move", "old", "other/new"], () => {
      if (revoked) throw Error("revoked");
    });
    const lock = Journal.prototype.lock;
    t.mock.method(
      Journal.prototype,
      "lock",
      function (this: Journal, callback: Parameters<Journal["lock"]>[0]) {
        return lock.call(this, (h) => {
          if (change === "child") put("old/new", "added");
          if (change === "parent") {
            fs.renameSync(join(root, "other"), join(root, "previous"));
            fs.mkdirSync(join(root, "other"));
          }
          if (change === "identity") {
            fs.renameSync(join(root, "old/item"), join(root, "prev"));
            put("old/item", binary);
          }
          if (change === "data") put("old/item", "changed");
          if (change === "occupied") put("other/new", "reserved");
          if (change === "revoked") revoked = true;
          return callback(h);
        });
      },
    );
    assert.throws(() => plan.apply(), /Conflict|exists|revoked/);
    assert(!files.hasPending());
    assert.deepEqual(
      get("old/item"),
      change === "data" ? Buffer.from("changed") : binary,
    );
    if (change === "occupied")
      assert.equal(get("other/new").toString(), "reserved");
    else assert(!fs.existsSync(join(root, "other/new")));
    if (change === "child") assert.equal(get("old/new").toString(), "added");
  });
}

test("F161 reject sensitive, ignored, unreviewable and protected state paths anywhere in a tree", (t) => {
  const { root, files, put, get } = fixture(t);
  put(".dovetailignore", "ignored/child\nhidden/\n");
  const cases = [
    "env/.env.test",
    "git/.git/config",
    "keys/id_rsa",
    "data/private-key",
    "journal/.dovetail/history",
    "ignored/child",
    "invisible/evil\u202e",
    "gitmeta/.git-credentials",
    "bare/repo.git/objects/blob",
  ];
  for (const path of cases) {
    put(path, "value");
    assert.throws(() =>
      files.prepareTree(["delete", path.split("/")[0]], allowed),
    );
    assert.equal(get(path).toString(), "value");
  }
  put("plain/name", "TOKEN=opaque-value\r\n");
  put("embedded", Buffer.from("prefix\0sk-00000000000000000000"));
  assert.throws(
    () => files.prepareTree(["delete", "embedded"], allowed),
    /Sensitive/,
  );
  put(
    "private/profile",
    Buffer.concat([binary, Buffer.from("do-not-log-this")]),
  );
  assert.throws(
    () => files.prepareTree(["delete", "plain"], allowed),
    /Sensitive/,
  );
  assert.throws(
    () =>
      files.prepareTree(["delete", "private"], allowed, (text) =>
        text.replaceAll("do-not-log-this", "[secret]"),
      ),
    /Sensitive/,
  );
  fs.mkdirSync(join(root, "empty"));
  for (const argv of [
    ["move", "empty", "hidden"],
    ["move", "empty", ".git"],
    ["delete", "."],
    ["delete", "../home"],
    ["delete", root],
    ["move", "empty", "empty/nested"],
    ["delete", "empty", "other"],
    ["move", "empty", "missing/sub"],
  ])
    assert.throws(() => files.prepareTree(argv, allowed));
  assert.equal(files.diff(), "");
  assert(fs.existsSync(join(root, "empty")));
});

test("F163 reject hardlinks and junctions outside the workspace on source or destination", (t) => {
  const { root, home, files, put, get } = fixture(t);
  put("old/file", binary);
  const external = join(home, "external");
  fs.writeFileSync(external, "keep");
  fs.mkdirSync(join(root, "linked"));
  fs.linkSync(external, join(root, "linked/file"));
  fs.mkdirSync(join(root, "nested"));
  fs.symlinkSync(
    home,
    join(root, "nested/alias"),
    process.platform === "win32" ? "junction" : "dir",
  );
  for (const argv of [
    ["move", "linked", "target"],
    ["delete", "nested"],
    ["move", "old", "nested/alias/dest"],
    ["delete", "nested/alias/external"],
  ])
    assert.throws(() => files.prepareTree(argv, allowed));
  assert.equal(fs.readFileSync(external, "utf8"), "keep");
  assert.deepEqual(get("old/file"), binary);
  assert(!fs.existsSync(join(home, "dest")));
  assert(!files.hasPending());
});

test("F161 reject oversized source, aggregate and entry count without a partial journal", (t) => {
  const { files, put, root } = fixture(t);
  for (let i = 0; i < 50; i++) put("many/" + i, "");
  assert.throws(
    () => files.prepareTree(["delete", "many"], allowed),
    /entry limit/,
  );
  put("huge", Buffer.alloc(MAX + 1));
  assert.throws(() => files.prepareTree(["delete", "huge"], allowed));
  for (let i = 0; i < 5; i++) put("sum/" + i, Buffer.alloc(MAX));
  assert.throws(
    () => files.prepareTree(["delete", "sum"], allowed),
    /byte limit/,
  );
  assert.equal(fs.readdirSync(join(root, "many")).length, 50);
  assert.equal(files.diff(), "");
});

test("F161 F163 every move endpoint, deletion and inverse uses fresh file rules", (t) => {
  const grants = (
    [
      "move_from",
      "move_to",
      "create_file",
      "delete_file",
      "create_directory",
      "remove_directory",
    ] as const
  ).map((operation) => ({ operation, path: "**", decision: "allow" as const }));
  let rules: FileRules = grants;
  const { files, put, get } = fixture(t, () => rules);
  put("old/item", binary);
  const move = () => files.prepareTree(["move", "old", "new"], allowed);
  for (const { operation } of grants) {
    rules = grants.filter((g) => g.operation !== operation);
    assert.throws(move, /denied/);
  }
  rules = grants;
  const stale = move();
  rules = [
    ...grants,
    { operation: "move_to", path: "new/item", decision: "deny" },
  ];
  assert.throws(stale.apply, /denied/);
  assert.deepEqual(get("old/item"), binary);
  assert(!files.hasPending());
  rules = grants;
  move().apply();
  const undo = files.prepareHistory("undo");
  rules = [
    ...grants,
    { operation: "move_from", path: "new/item", decision: "deny" },
  ];
  assert.throws(undo.apply, /denied/);
  assert.deepEqual(get("new/item"), binary);
  assert(!files.hasPending());
});

test("F161 F163 newly added descendants veto undo before any write, a fresh review is required", (t) => {
  const { root, files, put, get } = fixture(t);
  put("old/item", binary);
  files.prepareTree(["move", "old", "new"], allowed).apply();
  const undo = files.prepareHistory("undo");
  put("new/added", "outside edit");
  assert.throws(undo.apply, /empty/);
  assert(!fs.existsSync(join(root, "old")));
  assert.deepEqual(get("new/item"), binary);
  assert.equal(get("new/added").toString(), "outside edit");
  assert(!files.hasPending());
});

test("F163 interruption after first unlink is reversible after restart without touching unrelated data", (t) => {
  const { root, files, put, get, open } = fixture(t);
  put("old/a", text);
  put("old/b", binary);
  put("other", "keep");
  const plan = files.prepareTree(["move", "old", "new"], allowed);
  const unlink = fs.unlinkSync;
  const failure = t.mock.method(fs, "unlinkSync", (path: fs.PathLike) => {
    if (path === join(root, "old/a")) throw Error("test EIO");
    unlink(path);
  });
  assert.throws(plan.apply, /test EIO/);
  failure.mock.restore();
  assert(files.hasPending());
  assert.deepEqual(get("new/b"), binary);
  assert(!fs.existsSync(join(root, "old/b")));
  assert.throws(
    () => open().prepareTree(["delete", "other"], allowed),
    /Pending/,
  );
  const review = open().inspectRecovery()!;
  assert(review.paths.some((p) => p.state === "applied"));
  assert(review.paths.some((p) => p.state === "unchanged"));
  put("new/b", "manual");
  assert.throws(() => open().recover(review), /changed/);
  assert.equal(get("new/b").toString(), "manual");
  put("new/b", binary);
  const beforeReplacement = open().inspectRecovery()!;
  fs.renameSync(join(root, "new/b"), join(root, "saved"));
  put("new/b", binary);
  assert.throws(() => open().recover(beforeReplacement), /changed/);
  put("new/added", "outside edit");
  const extra = open().inspectRecovery()!;
  assert.match(open().recover(extra), /conflict/);
  assert.equal(get("new/added").toString(), "outside edit");
  assert.deepEqual(get("new/b"), binary);
  assert(!fs.existsSync(join(root, "old/b")));
  fs.renameSync(join(root, "new/added"), join(root, "added"));
  const again = open().inspectRecovery()!;
  assert.throws(
    () =>
      open().recover(again, () => {
        throw Error("revoked");
      }),
    /revoked/,
  );
  assert.match(open().recover(again), /rolled back/);
  assert(!files.hasPending());
  assert(!fs.existsSync(join(root, "new")));
  assert.deepEqual(get("old/a"), text);
  assert.deepEqual(get("old/b"), binary);
  assert.equal(get("other").toString(), "keep");
});

test("F161 corrupt binary snapshots fail closed before recreating any path", (t) => {
  const { root, home, files, put, open } = fixture(t);
  put("tree/original", binary);
  files.prepareTree(["delete", "tree"], allowed).apply();
  const project = fs.readdirSync(join(home, "patches"))[0];
  const snapshot = join(home, "patches", project, sha("test"), sha(binary));
  assert.deepEqual(fs.readFileSync(snapshot), binary);
  fs.writeFileSync(snapshot, "bad");
  assert.throws(() => open().undo(), /Invalid snapshot/);
  assert(!fs.existsSync(join(root, "tree")));
  assert(!files.hasPending());
});

test("F161 F163 foreground command is opt-in and asks once per manifest even in workspace mode", async (t) => {
  const { root, home, put, get } = fixture(t);
  const config = new Config(home, root),
    other = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  const session = db.create("demo", "build");
  put("old folder/item", binary);
  const original = process.env.DOVETAIL_TREE;
  delete process.env.DOVETAIL_TREE;
  t.after(() => {
    if (original === undefined) delete process.env.DOVETAIL_TREE;
    else process.env.DOVETAIL_TREE = original;
  });
  for (const stream of [process.stdin, process.stdout]) {
    const desc = Object.getOwnPropertyDescriptor(stream, "isTTY");
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
    t.after(() => {
      if (desc) Object.defineProperty(stream, "isTTY", desc);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
  const output: string[] = [];
  t.mock.method(Terminal.prototype, "write", (text: string) =>
    output.push(text),
  );
  let entered = false,
    finished = false;
  t.mock.method(
    Terminal.prototype,
    "run",
    async function (this: Terminal, dispatch: Parameters<Terminal["run"]>[0]) {
      entered = true;
      const run = (line: string) => dispatch(line, AbortSignal.timeout(10_000));
      let asks = 0;
      this.ask = async () => {
        asks++;
        if (asks === 1) return "no";
        if (asks === 4) {
          other.trust(false);
          other.trust(true);
        }
        return "yes";
      };
      const command = '/tree move "old folder" "new folder"';
      await run(command);
      assert.equal(asks, 0);
      assert.deepEqual(get("old folder/item"), binary);
      process.env.DOVETAIL_TREE = "1";
      await run(command);
      assert.equal(asks, 1);
      assert(
        output.some(
          (line) =>
            line.includes('"old folder/item"') &&
            line.includes('"new folder/item"') &&
            line.includes(sha(binary)),
        ),
      );
      assert.deepEqual(get("old folder/item"), binary);
      await run(command);
      assert.equal(asks, 2);
      assert.deepEqual(get("new folder/item"), binary);
      await run("/undo");
      assert.equal(asks, 3);
      assert.deepEqual(get("old folder/item"), binary);
      await run('/tree delete "old folder"');
      assert.equal(asks, 4);
      assert.deepEqual(get("old folder/item"), binary);
      assert.deepEqual(db.unknown(session.id), []);
      assert(!output.join("\n").includes(binary.toString("utf8")));
      finished = true;
    },
  );
  try {
    await interactive({
      db,
      session,
      config,
      permission: "workspace",
      plain: true,
      limits: { maxSteps: 1, maxActions: 1, timeoutMs: 1000 },
    });
    assert(entered && finished);
  } finally {
    db.close();
  }
});

test("F161 F163 undo and interrupted move recovery survive real Node process exits", (t) => {
  const { root, put, get, files } = fixture(t);
  put("old/a", text);
  put("old/b", binary);
  const api = new URL("../src/tools/index.js", import.meta.url).href;
  const startup = [
    "import fs from 'node:fs';",
    "import {join,dirname,basename} from 'node:path';",
    "import {FileTools} from " + JSON.stringify(api) + ";",
    "const root=fs.realpathSync.native(process.cwd());",
    "if(root!==process.argv[1] || !basename(dirname(root)).startsWith('dt-tree56-')) throw Error('invalid fixture');",
    "const files=new FileTools(root,join(dirname(root),'home'),'test');",
  ];
  const run = (script: string[], status = 0) => {
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        [...startup, ...script].join("\n"),
        root,
      ],
      { cwd: root, windowsHide: true, encoding: "utf8", timeout: 20_000 },
    );
    assert.ifError(child.error);
    assert.equal(child.signal, null, "Unexpected child signal " + child.signal);
    assert.equal(child.status, status, child.stderr);
  };
  run(["files.prepareTree(['delete','old'],()=>{}).apply();"]);
  assert(!fs.existsSync(join(root, "old")));
  run(["files.prepareHistory('undo').apply();"]);
  assert.deepEqual(get("old/b"), binary);
  run(
    [
      "const unlink=fs.unlinkSync;",
      "fs.unlinkSync=(path)=>{unlink(path);if(path===join(root,'old/b')) process.exit(88);};",
      "files.prepareTree(['move','old','new'],()=>{}).apply();",
    ],
    88,
  );
  assert(files.hasPending());
  assert(!fs.existsSync(join(root, "old/b")));
  assert.deepEqual(get("new/b"), binary);
  run(["files.recover(files.inspectRecovery());"]);
  assert(!files.hasPending());
  assert.deepEqual(get("old/a"), text);
  assert.deepEqual(get("old/b"), binary);
  assert(!fs.existsSync(join(root, "new")));
});

test("F163 exclusive publication never replaces a destination racing the final link", (t) => {
  const { files, root, put, get } = fixture(t);
  put("old", binary);
  const plan = files.prepareTree(["move", "old", "new"], allowed);
  const link = fs.linkSync;
  const race = t.mock.method(
    fs,
    "linkSync",
    (source: fs.PathLike, target: fs.PathLike) => {
      if (target === join(root, "new")) put("new", "reserved");
      link(source, target);
    },
  );
  assert.throws(plan.apply, /EEXIST/);
  race.mock.restore();
  assert.throws(plan.apply, /consumed/);
  assert.deepEqual(get("old"), binary);
  assert.equal(get("new").toString(), "reserved");
  assert.match(files.recover(files.inspectRecovery()!), /conflict/);
  assert.equal(get("new").toString(), "reserved");
});

test("F161 checkpoint refuses directory replacement without starting a partial inverse", (t) => {
  const { files, put, get } = fixture(t);
  put("old/item", binary);
  const base = files.checkpoint();
  files.prepareTree(["delete", "old"], allowed).apply();
  files.prepare("create_file", { path: "old", content: "new file" }).apply();
  assert.throws(() => files.restoreCheckpoint(base), /undo/);
  assert.equal(get("old").toString(), "new file");
  assert(!files.hasPending());
  files.undo();
  files.undo();
  assert.deepEqual(get("old/item"), binary);
});

test("F161 F163 ordinary text edits share snapshots safely with opaque tree operations", (t) => {
  const { files, open, get, put } = fixture(t);
  put("src/a", text);
  files.read("read_file", { path: "src/a" });
  files
    .prepare("replace_text", { path: "src/a", old: "last", new: "final" })
    .apply();
  const changed = Buffer.from("\uFEFFпример\r\nfinal");
  assert.deepEqual(get("src/a"), changed);
  files.prepareTree(["move", "src", "dst"], allowed).apply();
  open().prepareHistory("undo").apply();
  open().prepareHistory("undo").apply();
  assert.deepEqual(get("src/a"), text);
  open().prepareHistory("redo").apply();
  open().prepareHistory("redo").apply();
  assert.deepEqual(get("dst/a"), changed);
});

test("F163 a revoked grant between steps stops before deleting the source, then recovery removes the staged copy", (t) => {
  const { root, put, get, files, open } = fixture(t);
  put("source", binary);
  let live = true;
  const guard = () => {
    if (!live) throw Error("revoked");
  };
  const link = fs.linkSync;
  const revoke = t.mock.method(
    fs,
    "linkSync",
    (source: fs.PathLike, target: fs.PathLike) => {
      link(source, target);
      if (target === join(root, "dest")) live = false;
    },
  );
  const plan = files.prepareTree(["move", "source", "dest"], guard);
  assert.throws(plan.apply, /revoked/);
  revoke.mock.restore();
  assert.deepEqual(get("source"), binary);
  assert.deepEqual(get("dest"), binary);
  assert(files.hasPending());
  assert.match(open().recover(files.inspectRecovery()!), /rolled back/);
  assert(!fs.existsSync(join(root, "dest")));
  assert.deepEqual(get("source"), binary);
});

test("F161 undo rejects a replaced parent even when every destination remains absent", (t) => {
  const { root, put, get, files } = fixture(t);
  put("sub/file", binary);
  files.prepareTree(["delete", "sub/file"], allowed).apply();
  const plan = files.prepareHistory("undo");
  fs.renameSync(join(root, "sub"), join(root, "old-sub"));
  fs.mkdirSync(join(root, "sub"));
  assert.throws(plan.apply, /Conflict/);
  assert(!fs.existsSync(join(root, "sub/file")));
  assert(!files.hasPending());
  files.prepareHistory("undo").apply();
  assert.deepEqual(get("sub/file"), binary);
});

test("F161 F163 bare Git metadata blocks review and the old model tools stay restricted", (t) => {
  const { root, put, files } = fixture(t);
  put("repo/HEAD", "ref: refs/heads/main\n");
  fs.mkdirSync(join(root, "repo/refs"));
  fs.mkdirSync(join(root, "repo/objects"));
  assert.throws(
    () => files.prepareTree(["delete", "repo/HEAD"], allowed),
    /Git metadata/,
  );
  put("nested/.git", "gitdir: ../metadata");
  put("nested/item", "do not change");
  assert.throws(
    () => files.prepareTree(["delete", "nested/item"], allowed),
    /nested repository/,
  );
  put("source", text);
  assert.throws(
    () => files.prepareTree(["move", "source", "repo/item"], allowed),
    /Git metadata/,
  );
  put("clean/old", text);
  files.prepareTree(["delete", "clean/old"], allowed).apply();
  put("clean/.git", "gitdir: ../metadata");
  assert.throws(() => files.prepareHistory("undo"), /nested repository/);
  put("bin", binary);
  assert.throws(
    () => files.prepareTree(["delete", "repo"], allowed),
    /Git metadata/,
  );
  assert.throws(() =>
    files.prepare("delete_file", { path: "bin", hash: sha(binary) }, true),
  );
  assert.throws(
    () => files.prepare("remove_directory", { path: "repo" }, true),
    /empty/,
  );
  assert.throws(
    () => files.prepare("tree", { path: "bin" }, true),
    /Invalid tool/,
  );
  assert(!files.hasPending());
});
