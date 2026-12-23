import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Ajv } from "ajv";
const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const valid = new Ajv().compile(
  JSON.parse(
    readFileSync(new URL("../../schemas/event.json", import.meta.url), "utf8"),
  ),
);
function project(t: { after: (f: () => void) => void }) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "Dovetail "))),
    root = join(dir, "пример 1");
  mkdirSync(root);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  function run(args: string[], input = "") {
    const r = spawnSync(process.execPath, [cli, ...args], {
      env: {
        ...process.env,
        DOVETAIL_HOME: join(dir, "home"),
        NODE_OPTIONS: "--no-addons",
        NO_COLOR: "1",
      },
      cwd: root,
      timeout: 20000,
      encoding: "utf8",
      input,
    });
    assert.ifError(r.error);
    return r;
  }
  function json(args: string[], code: number, input = "") {
    const r = run(["exec", "--json", ...args], input);
    assert.equal(r.status, code, r.stderr + r.stdout.slice(-600));
    assert.doesNotMatch(r.stdout, /\x1b/);
    const events = r.stdout
      .trim()
      .split("\n")
      .map((line, i) => {
        const v = JSON.parse(line);
        assert.ok(valid(v), JSON.stringify(valid.errors));
        assert.equal((v as any).seq, i + 1);
        return v as any;
      });
    assert.equal(events.at(-1).type, "run.finished");
    assert.equal(events.at(-1).data.code, code);
    return events;
  }
  return { root, run, json, home: join(dir, "home") };
}
test("A01 A21 offline startup, no TTY, explicit trust and policy, exit 3 and final event", (t) => {
  const { run, json } = project(t);
  assert.match(
    run(["--plain"], "/sessions\n/status\n/exit\n").stdout,
    /offline demo/,
  );
  json(["--permissions", "workspace", "fix"], 3);
  assert.equal(run(["trust", "--root", "."]).status, 0);
  json(["fix"], 3);
  json(["--mode", "build", "--permissions", "ask", "fix"], 3);
  json(["--mode", "build", "--permissions", "read-only", "fix"], 3);
  json(["--mode", "plan", "--permissions", "read-only"], 0, "обзор");
  const capped = json(
    [
      "--mode",
      "plan",
      "--permissions",
      "read-only",
      "--max-cost",
      "0.25",
      "--currency",
      "USD",
      "review",
    ],
    0,
  );
  assert.deepEqual(capped.at(-1).data.budget, {
    maxCost: 0.25,
    currency: "USD",
    spentMicros: 0,
    reservedMicros: 0,
    remainingMicros: 250000,
  });
  json(["--mode", "wrong", "hello"], 2);
});
test("A02 A16 demo reproduces, repairs and checks with user bytes and Git index preserved, resume works", (t) => {
  const { root, run, json } = project(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  git("init", "-q");
  const path = join(root, "dovetail-demo.json");
  const raw =
    '\uFEFF{\r\n  "rates": {"student": 15, "standard": 15},\r\n  "note":"моя правка"\r\n}';
  writeFileSync(path, "{}");
  git("add", "--", "dovetail-demo.json");
  const index = readFileSync(join(root, ".git", "index"));
  writeFileSync(path, raw);
  assert.equal(run(["trust", "--root", "."]).status, 0);
  const events = json(
    ["--permissions", "workspace", "--mode", "build", "fix"],
    0,
  );
  assert.deepEqual(
    events.at(-1).data.checks.map((c: any) => c.exitCode),
    [1, 0],
  );
  assert.equal(
    readFileSync(path, "utf8"),
    raw.replace('"student": 15', '"student": 10'),
  );
  assert.deepEqual(readFileSync(join(root, ".git", "index")), index);
  const again = run(
    ["resume", "--last", "--plain"],
    "/diff\n/clear\n/resume --last\n/exit\n",
  );
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, new RegExp(events[0].sessionId));
  assert.match(again.stdout, /dovetail-demo\.json/);
  assert.deepEqual(readFileSync(join(root, ".git", "index")), index);
});

test("A13 resume reports a partial patch without rolling back before consent", async (t) => {
  const { root, home, run } = project(t);
  assert.equal(run(["trust", "--root", "."]).status, 0);
  const { Store } = await import("../src/store/index.js");
  const { FileTools } = await import("../src/tools/index.js");
  const fs = (await import("node:fs")).default;
  const db = new Store(root, home);
  const { id } = db.create("demo", "build");
  db.append(id, "message.user", { content: "change two files" });
  db.close();
  const files = new FileTools(root, home, id);
  const paths = ["one", "two"];
  for (const path of paths) {
    writeFileSync(join(root, path), path);
    files.read("read_file", { path });
  }
  const patch = files.prepare("apply_patch", {
    changes: paths.map((path) => ({ path, old: path, new: path + "2" })),
  });
  const rename = fs.renameSync;
  const fault = t.mock.method(
    fs,
    "renameSync",
    (...args: Parameters<typeof rename>) => {
      if (String(args[1]) === join(root, "two")) throw Error("EIO");
      rename(...args);
    },
  );
  assert.throws(() => patch.apply(), /EIO/);
  fault.mock.restore();
  const again = run(["resume", id, "--plain"], "/recover\n/exit\n");
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /applied/);
  assert.match(again.stdout, /unchanged/);
  assert.equal(readFileSync(join(root, "one"), "utf8"), "one2");
  assert.equal(readFileSync(join(root, "two"), "utf8"), "two");
  assert.ok(files.hasPending());
});

test("ephemeral exec honors preconfigured trust without retaining conversation or patch history", (t) => {
  const { home, run, json } = project(t);
  const task = [
    "--ephemeral",
    "--profile",
    "demo",
    "--mode",
    "build",
    "--permissions",
    "workspace",
    "fix",
  ];
  json(task, 3);
  assert.equal(run(["trust", "--root", "."]).status, 0);
  const before = readdirSync(home);
  json(task, 0);
  assert.deepEqual(readdirSync(home), before);
  assert.equal(run(["untrust", "--root", "."]).status, 0);
  json(task, 3);
});
