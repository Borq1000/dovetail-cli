import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "dovetail commands "));
  const home = join(dir, "state"),
    root = join(dir, "repo");
  mkdirSync(root);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  function cli(args: string[], commands: string[] = [], code = 0) {
    const res = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../src/cli.js", import.meta.url)), ...args],
      {
        cwd: root,
        env: { ...process.env, DOVETAIL_HOME: home, NO_COLOR: "1" },
        timeout: 45000,
        encoding: "utf8",
        input: commands.join("\n") + "\n",
      },
    );
    assert.ifError(res.error);
    assert.equal(res.status, code, res.stderr + res.stdout.slice(-500));
    assert.doesNotMatch(res.stdout, /\x1b/);
    return res.stdout;
  }
  cli(["trust", "--root", "."]);
  return { cli, root, home };
}

test("Restoring a paused exec keeps the session budget, all run limits and an explicit restrictive policy", (t) => {
  const { cli } = workspace(t);
  const lines = cli(
    [
      "exec",
      "--json",
      "--mode",
      "build",
      "--permissions",
      "workspace",
      "--max-steps",
      "1",
      "--max-actions",
      "9",
      "--max-minutes",
      "7",
      "--max-cost",
      "0",
      "--currency",
      "EUR",
      "paused objective",
    ],
    [],
    4,
  );
  const end = JSON.parse(lines.trim().split("\n").at(-1)!);
  assert.equal(end.data.status, "paused");
  const transcript = cli(
    ["resume", "--last", "--permissions", "read-only", "--plain"],
    ["/budget", "/limits", "/status", "/clear", "/permissions", "/exit"],
  );
  assert.ok(transcript.includes(end.sessionId));
  for (const [key, value] of Object.entries({
    maxSteps: 1,
    maxActions: 9,
    timeoutMs: 420000,
    maxCost: 0,
    currency: '"EUR"',
  })) {
    assert.match(
      transcript,
      new RegExp('"' + key + '": ' + value + "(?:,|\\s)"),
    );
  }
  const policies = [...transcript.matchAll(/"permission": "([^"]+)"/g)].map(
    (m) => m[1],
  );
  assert.ok(policies.length >= 2);
  assert.ok(
    policies.every((p) => p === "read-only"),
    policies.join(","),
  );
});

test("Read-only review keeps the active build objective for /tasks and /continue", (t) => {
  const { cli } = workspace(t);
  const transcript = cli(
    ["--plain", "--permissions", "workspace"],
    [
      "/build OriginalObjective",
      "/review",
      "/tasks",
      "/continue",
      "/tasks",
      "/exit",
    ],
  );
  assert.match(transcript, /"status": "completed"/);
  assert.equal(
    transcript.match(/"objective": "OriginalObjective"/g)?.length,
    2,
  );
  assert.doesNotMatch(transcript, /"objective": "Independent review/);
});

test("Ranged Unicode attachments, removal, custom policy and literal slash escape", (t) => {
  const { cli, root, home } = workspace(t);
  writeFileSync(
    join(root, "мой код.ts"),
    "excluded_before\nincluded_marker\nexcluded_after\n",
  );
  const name = "мой код.ts:2-2";
  const transcript = cli(
    ["--plain"],
    [
      "/add " + name,
      "/context",
      "/drop " + name,
      "/context",
      "//exit",
      "/tasks",
      "/exit",
    ],
  );
  assert.match(transcript, /included_marker/);
  assert.doesNotMatch(transcript, /excluded_before|excluded_after/);
  assert.match(transcript, /"attachments": \[\s*"мой код.ts:2-2"/);
  assert.match(transcript, /"attachments": \[\]/);
  assert.match(transcript, /"objective": "\/exit"/);
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({ custom: { read: "deny" } }),
  );
  const denied = cli(
    ["--plain", "--permissions", "custom"],
    ["/add " + name, "@" + name, "/clear", "/add " + name, "/exit"],
  );
  assert.doesNotMatch(denied, /included_marker/);
});

test("Queue explicit dispatch, side questions, resume limits and cancellation", (t) => {
  const { cli } = workspace(t);
  const initial = cli(
    ["--plain", "--permissions", "workspace"],
    ["/tasks add 修复 скидку", "/exit"],
  );
  const id = initial.match(/"id": "([a-f0-9-]{12})"/)?.[1];
  assert.ok(id, initial);
  const result = cli(
    ["resume", "--last", "--plain", "--max-steps", "1"],
    [
      "/build",
      "/permissions workspace",
      "/tasks next",
      "/ask side question",
      "/tasks",
      "/tasks cancel " + id,
      "/build",
      "/continue",
      "/exit",
    ],
  );
  assert.match(result, /"maxSteps": 1/);
  assert.match(result, /"state": "paused"/);
  assert.match(result, /Task already closed/);
  assert.match(result, /"objective": "修复 скидку"/);
});

test("A16 named checkpoints, budgets and routes remain explicit after clear", (t) => {
  const { cli } = workspace(t);
  const out = cli(
    ["--plain", "--permissions", "workspace"],
    [
      "/budget 0.1 USD",
      "/checkpoint baseline",
      "/checkpoint list",
      "/route editor demo",
      "/route review demo",
      "/clear",
      "/budget",
      "/agents",
      "/exit",
    ],
  );
  assert.match(out, /"name": "baseline"/);
  assert.match(out, /"active": true/);
  assert.match(out, /Unknown role/);
  assert.match(out, /"review": "demo"/);
  assert.match(out, /"routes": \{\}/);
  assert.ok((out.match(/"remainingMicros": 100000/g) || []).length >= 2, out);
});

test("A16/A18 a rejected /resume preserves the active session and CLI spending cap", (t) => {
  const { cli, root } = workspace(t);
  const old = cli([
    "exec",
    "--permissions",
    "read-only",
    "--json",
    "--max-cost",
    "50",
    "--currency",
    "EUR",
    "Other session",
  ]);
  const { sessionId } = JSON.parse(old.trim().split("\n").at(-1)!);
  writeFileSync(join(root, "active.txt"), "selected");
  const out = cli(
    ["--plain", "--max-cost", "0", "--currency", "USD"],
    [
      "/rename Active",
      "/add active.txt",
      "/route review demo",
      "/resume " + sessionId,
      "/budget",
      "/context",
      "/agents",
      "/status",
      "/exit",
    ],
  );
  const [, after] = out.split("Conflicting budget currencies");
  assert.ok(after, out);
  assert.match(after, /"name": "Active"/);
  assert.match(after, /"attachments": \[\s*"active\.txt"/);
  assert.match(after, /"review": "demo"/);
  assert.match(after, /"currency": "USD"/);
  assert.match(after, /"remainingMicros": 0/);
  assert.ok(!after.includes(sessionId));
  assert.doesNotMatch(after, /"EUR"|Other session/);
});
