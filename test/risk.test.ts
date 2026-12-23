import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  readFileSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Broker, type Approval } from "../src/broker.js";
import { Store } from "../src/store/index.js";
import { Config } from "../src/config.js";
function fixture(t: TestContext, approve: Approval) {
  const base = mkdtempSync(join(tmpdir(), "dt-risk-")),
    root = join(base, "repo"),
    home = join(base, "private");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const db = new Store(root, home);
  const cfg = new Config(home, root);
  cfg.trust(true);
  const session = db.create("demo", "build");
  t.after(() => {
    db.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  const b = new Broker(cfg, db, session.id, approve, "auto");
  const create = (
    path = "old.txt",
    mode: "build" | "plan" = "build",
    requested?: () => boolean,
  ) =>
    b.execute(
      {
        id: "same-id",
        name: "create_file",
        arguments: { path, content: "UNIQUE_MARK_96" },
      },
      mode,
      AbortSignal.timeout(6000),
      () => {},
      false,
      requested,
    );
  const decisions = () =>
    db
      .events(session.id)
      .filter((e) => e.type === "permission.decision")
      .map((e) => e.data);
  return { root, create, cfg, b, decisions };
}
test("F045 auto levels, default refusal, private decision receipts and explicit reapproval for elevated paths", async (t) => {
  const previews: string[] = [],
    grants: boolean[] = [];
  const { b, create, root, decisions } = fixture(t, async (msg, _, grant) => {
    previews.push(msg);
    grants.push(!!grant);
    return false;
  });
  for (const path of ["notes.txt", "package.json"])
    assert((await create(path)).denied);
  assert((await create("forbidden.txt", "plan")).denied);
  assert(
    (
      await b.execute(
        { name: "git_status", id: "r", arguments: {} },
        "ask",
        new AbortController().signal,
      )
    ).denied,
  );
  const read = await b.execute(
    { name: "list_directory", id: "r", arguments: {} },
    "build",
    new AbortController().signal,
  );
  assert(read.ok);
  assert.deepEqual(grants, [true, false]);
  assert.match(previews[0], /Auto.*medium/);
  assert.match(previews[1], /Auto.*high/);
  assert.deepEqual(
    decisions().map((d) => d.decision),
    ["refused", "refused", "deny", "deny", "allow"],
  );
  assert.doesNotMatch(
    JSON.stringify(decisions()),
    /notes.txt|UNIQUE_MARK|package.json/,
  );
  assert(!existsSync(join(root, "notes.txt")));
});
test("F071 approved revision changes path and body and never reuses prior approval", async (t) => {
  const prompts: string[] = [];
  const { create, root, decisions } = fixture(
    t,
    async (msg, scope, grant, edit) => {
      prompts.push(msg);
      if (prompts.length === 1) {
        assert(edit);
        edit.update = JSON.stringify({
          path: "revised.txt",
          content: "replaced",
        });
        return false;
      }
      assert.equal(scope, undefined);
      assert.equal(grant, undefined);
      return true;
    },
  );
  const out = await create();
  assert(out.ok);
  assert.deepEqual(out.paths, ["revised.txt"]);
  assert(!existsSync(join(root, "old.txt")));
  assert.equal(readFileSync(join(root, "revised.txt"), "utf8"), "replaced");
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /revised.txt/);
  assert.doesNotMatch(prompts[1], /UNIQUE_MARK/);
  assert.deepEqual(
    decisions().map((d) => d.decision),
    ["revise", "approved"],
  );
  assert.notEqual(decisions()[0].request, decisions()[1].request);
  assert.doesNotMatch(JSON.stringify(decisions()), /replaced|revised.txt/);
});
for (const what of [
  "decline",
  "invalid",
  "outside",
  "revoked",
  "pending",
  "conflict",
  "same",
  "access",
  "redacted",
  "approved-and-edited",
]) {
  test("F071 no effects after " + what, async (t) => {
    let n = 0,
      requested = true;
    const { cfg, create, root, b } = fixture(
      t,
      async (msg, scope, grant, edit) => {
        n++;
        assert(edit);
        if (n === 1) {
          edit.update = JSON.stringify(
            what === "same"
              ? { path: "old.txt" }
              : what === "invalid"
                ? { extra: true }
                : what === "redacted"
                  ? { content: "Bearer REJECT_ME_707" }
                  : { path: what === "outside" ? "../outside.txt" : "new.txt" },
          );
          if (what === "pending") requested = false;
          if (what === "revoked") {
            cfg.trust(false);
            cfg.trust(true);
          }
          if (what === "access") b.permission = "workspace";
          return what === "approved-and-edited";
        }
        if (what === "conflict") writeFileSync(join(root, "new.txt"), "user");
        return what !== "decline";
      },
    );
    const out = await create("old.txt", "build", () => requested).catch(() => ({
      ok: false,
    }));
    assert.equal(out.ok, false);
    assert.equal(n, what === "decline" || what === "conflict" ? 2 : 1);
    assert(!existsSync(join(root, "old.txt")));
    assert(!existsSync(join(root, "../outside.txt")));
    if (what === "conflict")
      assert.equal(readFileSync(join(root, "new.txt"), "utf8"), "user");
    else assert(!existsSync(join(root, "new.txt")));
  });
}

import { assessRisk } from "../src/security/risk.js";
import { runAgent, revisedArguments } from "../src/core/index.js";
import { processSchema } from "../src/security/process.js";
test("F045 argument inspection cannot assume isolation or hide command and workspace hazards", () => {
  const spec = { executable: "node", argv: ["--test"] };
  const inspect = (args: Record<string, unknown>, sandbox = true) =>
    assessRisk({ name: "test", arguments: args, id: "id" }, "process", sandbox);
  assert.equal(inspect(spec).level, "medium");
  assert.equal(inspect(spec, false).level, "high");
  for (const data of [
    { ...spec, cwd: "pkg" },
    { ...spec, env: { CI: "EXAMPLE_773" } },
    { ...spec, timeout: 180000 },
    { executable: "pwsh", argv: [] },
    { executable: "npm", argv: ["install"] },
    { ...spec, argv: ["--eval", "EXAMPLE_773"] },
  ]) {
    const report = inspect(data);
    assert.equal(report.level, "high");
    assert.doesNotMatch(JSON.stringify(report), /EXAMPLE_773/);
  }
  const risk = assessRisk(
    {
      name: "apply_patch",
      id: "a",
      arguments: { changes: [{ path: "a.js" }, { path: "tests/b.js" }] },
    },
    "write",
    false,
  );
  assert.equal(risk.level, "high");
  assert.match(risk.reasons.join(";"), /verification/);
});
test("F071 revised argv cannot prove the original command, model receives an amendment notice without private arguments", async () => {
  let seq = 0,
    feedback = "";
  const events: unknown[] = [];
  const goal = await runAgent({
    mode: "build",
    task: "Verify the suite",
    goal: { acceptanceChecks: ["node --test"] },
    signal: AbortSignal.timeout(8000),
    tools: [
      {
        name: "test",
        description: "synthetic check",
        parameters: processSchema,
      },
    ],
    adapter: {
      async *generate(req) {
        if (seq++ === 0)
          yield {
            type: "tool.complete",
            call: {
              id: "t",
              name: "test",
              arguments: { executable: "node", argv: ["--test"] },
            },
          };
        else {
          feedback = JSON.stringify(req.messages);
          yield { type: "text.delta", text: "finished" };
        }
        yield { type: "completed" };
      },
    },
    emit(type, data) {
      if (type === "tool.result") events.push(data);
    },
    async execute() {
      return {
        ok: true,
        content: "summary",
        check: {
          command: "node --test",
          exitCode: 0,
          revision: "repo",
          summary: "passed",
        },
        [revisedArguments]: {
          executable: "node",
          argv: ["--test"],
          cwd: "sub",
          env: { CI: "PRIVATE_CI_VALUE" },
        },
      };
    },
  });
  assert.notEqual(goal.code, 0);
  assert.equal(JSON.parse(goal.checks[0].command).cwd, "sub");
  assert.match(feedback, /operatorRevised/);
  assert.doesNotMatch(feedback, /PRIVATE_CI_VALUE/);
  assert(!Object.getOwnPropertySymbols(events[0]!).includes(revisedArguments));
});
