import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

test("R04 CLI projects survive restart and explicit autostatus off without automatic workspace writes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dt-project-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const root = join(dir, "root"),
    home = join(dir, "state");
  mkdirSync(root);
  function cli(args: string[], commands: string[] = []) {
    const out = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args],
      {
        cwd: root,
        env: { ...process.env, DOVETAIL_HOME: home, NO_COLOR: "1" },
        encoding: "utf8",
        input: [...commands, "/exit", ""].join("\n"),
        timeout: 30000,
      },
    );
    assert.ifError(out.error);
    assert.equal(out.status, 0, out.stdout + out.stderr);
    return out.stdout;
  }
  cli(["trust", "--root", "."]);
  const first = cli(
    ["--plain"],
    [
      "/autostatus",
      "/autostatus on",
      "/project set architecture Event sourcing",
      "/project set next Verify replay",
      "/context",
    ],
  );
  assert.match(first, /"autostatus":\s*false/);
  assert.match(first, /"autostatus":\s*true/);
  assert.match(first, /"compactIn":/);
  const second = cli(
    ["resume", "--last", "--plain"],
    ["/project status", "/autostatus off", "/memory help"],
  );
  assert.match(second, /projectResume/);
  assert.match(second, /Event sourcing/);
  assert.match(second, /Verify replay/);
  assert.match(second, /"autostatus":\s*false/);
  assert.match(second, /memory pin|pin ID/);
  const paused = cli(
    ["resume", "--last", "--plain"],
    [
      "/autostatus",
      "/tasks add PRIVATE_WHILE_PAUSED",
      "/autostatus on",
      "/tasks add Tracked follow-up",
    ],
  );
  assert.doesNotMatch(paused, /projectResume/);
  assert.match(
    paused,
    /"autostatus":\s*false[\s\S]+PRIVATE_WHILE_PAUSED[\s\S]+"autostatus":\s*true/,
  );
  const resumed = cli(
    ["resume", "--last", "--plain"],
    ["/project", "/project status"],
  );
  assert.doesNotMatch(resumed, /PRIVATE_WHILE_PAUSED/);
  assert.equal(resumed.match(/Tracked follow-up/g)?.length, 3, resumed);
  assert.deepEqual(readdirSync(root), []);
});

import { realpathSync, readFileSync, writeFileSync } from "node:fs";
import { Store } from "../src/store/index.js";
import { Config } from "../src/config.js";
import { revision } from "../src/evidence.js";
import { GoalQueue } from "../src/queue.js";

test("F214 resume shows local goal and next action, pending receipt and changed revision before input", (t) => {
  const folder = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-overview-")),
  );
  t.after(() =>
    rmSync(folder, { recursive: true, force: true, maxRetries: 4 }),
  );
  const root = join(folder, "project"),
    home = join(folder, "state");
  mkdirSync(root);
  const file = join(root, "source.ts");
  writeFileSync(file, "v1");
  const db = new Store(root, home);
  const config = new Config(home, root);
  config.trust(true);
  const session = db.create("demo", "plan");
  try {
    db.knowledge.toggle(session.id, true);
    db.append(session.id, "project.note", {
      field: "goal",
      text: "Finish migration",
    });
    db.append(session.id, "project.note", {
      field: "next",
      text: "Recheck parser",
    });
    const queue = new GoalQueue(db, session.id);
    const original = queue.add("Original task");
    db.knowledge.toggle(session.id, false);
    queue.edit(original.id, "OFF_RECORD_CHANGE", [], []);
    queue.add("OFF_RECORD_NEW");
    db.knowledge.toggle(session.id, true);
    queue.add("Pending parser fix");
    db.append(session.id, "tool.result", {
      check: {
        command: "npm test",
        summary: "Initial run",
        revision: revision(root),
        exitCode: 0,
      },
    });
    db.begin(session.id, "receipt-42", {
      name: "replace_text",
      paths: ["source.ts"],
    });
  } finally {
    db.close();
  }
  writeFileSync(file, "external change");
  const invoke = () => {
    const p = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../src/cli.js", import.meta.url)),
        "resume",
        session.id,
        "--plain",
      ],
      {
        cwd: root,
        env: { ...process.env, DOVETAIL_HOME: home, NO_COLOR: "1" },
        encoding: "utf8",
        input: "/exit\n",
        timeout: 20000,
      },
    );
    assert.equal(p.status, 0, p.stdout + p.stderr);
    return p.stdout;
  };
  const out = invoke();
  assert.doesNotMatch(out, /OFF_RECORD|Original task/);
  for (const marker of [
    "projectResume",
    "Finish migration",
    "Recheck parser",
    "Pending parser fix",
    "receipt-42",
    "changed",
    '"exitCode": 0',
    "/continue",
  ])
    assert.ok(out.includes(marker), marker);
  assert.equal(readFileSync(file, "utf8"), "external change");
  assert.deepEqual(readdirSync(root), ["source.ts"]);
  const reopened = new Store(root, home);
  try {
    reopened.resume(session.id);
    reopened.finish(session.id, "receipt-42", { reconciled: true });
    reopened.append(session.id, "tool.result", {
      check: {
        command: "npm test",
        summary: "Failed after edit",
        revision: revision(root),
        exitCode: 1,
      },
    });
  } finally {
    reopened.close();
  }
  const afterFailure = invoke();
  assert.match(
    afterFailure,
    /"lastCheck"[\s\S]+"exitCode": 1[\s\S]+"revision": "same"/,
  );
  assert.match(afterFailure, /Rerun verification|Требуется новая проверка/);
  config.trust(false);
  assert.doesNotMatch(
    invoke(),
    /projectResume|Finish migration|Recheck parser/,
  );
});
