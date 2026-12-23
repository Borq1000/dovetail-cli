import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  goalParts,
  parseProposal,
  proposalPrompt,
} from "../src/runtime/proposed-goal.js";
import { revision } from "../src/evidence.js";
import { evaluate } from "../src/obligations.js";
import { Store } from "../src/store/index.js";
import { GoalQueue } from "../src/queue.js";

const objective = "Сформируй A | добавь B | проверь контраст";
const proposal = [
  { part: 1, checks: ["file:a.txt=A"] },
  { part: 2, checks: ["contains:b.txt=B", "test:node --test suite.cjs"] },
  { part: 3, checks: ["review:контраст"] },
];

test("F234 each source clause must have explicit, well-formed checks", () => {
  assert.deepEqual(goalParts("a\nb | c"), ["a", "b", "c"]);
  assert.match(proposalPrompt(objective), /"part":3/);
  for (const name of ["", "a\n\nb", "x".repeat(2001), "x\n".repeat(13) + "x"])
    assert.throws(() => goalParts(name));
  for (const bad of [
    [],
    proposal.slice(1),
    [...proposal].reverse(),
    [...proposal, proposal[0]],
    [proposal[0], proposal[0], proposal[2]],
    [{ ...proposal[0], other: 1 }, ...proposal.slice(1)],
  ])
    assert.throws(() => parseProposal(objective, JSON.stringify(bad)));
  assert.throws(() =>
    parseProposal("a", '[{"part":2,"part":1,"checks":["file:a=A"]}]'),
  );
  for (const value of [
    "test:node --test ../x",
    "test:node --test -arg",
    "test:node --test suite;exit",
    "['x']",
    "file:../a.txt=A",
    "contains:.env=x",
    'contains:a.txt="\\u001b[0m"',
    "test:npm install example",
    "human:done",
    "review:one|two",
    "file:a.txt= ",
    "*",
    "",
    null,
    42,
    {},
  ])
    assert.throws(() =>
      parseProposal("a", JSON.stringify([{ part: 1, checks: [value] }])),
    );
});

test("F234 preserved proposal survives restart, rejects unrelated or stale suites, and never substitutes for user approval", (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-proposed-")));
  const root = join(dir, "repo"),
    home = join(dir, "home");
  mkdirSync(root);
  let db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const put = (name: string, text: string) =>
    writeFileSync(join(root, name), text);
  put("a.txt", "WRONG");
  put("b.txt", "B");
  put("smoke.cjs", "require('node:assert/strict').ok(true)");
  put(
    "suite.cjs",
    "require('node:assert/strict').equal(require('node:fs').readFileSync('a.txt','utf8'),'A')",
  );
  const { goal, mapping } = parseProposal(objective, JSON.stringify(proposal));
  const session = db.create("demo").id;
  const item = new GoalQueue(db, session, () => true).addProposal(
    objective,
    goal.acceptanceChecks,
    { revision: revision(root), mapping },
  );
  db.close();
  db = new Store(root, home);
  const queue = new GoalQueue(db, session, () => true);
  assert.throws(
    () => queue.edit(item.id, "changed", [], []),
    /Read-only session/,
  );
  assert.equal(db.resume(session).id, session);
  const [restored] = queue.list();
  assert.deepEqual(restored.proposal?.mapping, mapping);
  const run = (file: string) => {
    const before = revision(root);
    // A child inheriting NODE_TEST_CONTEXT silently skips nested Node test runs.
    const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH };
    execFileSync(process.execPath, ["--test", file], {
      env,
      cwd: root,
      timeout: 15000,
      windowsHide: true,
      stdio: "pipe",
    });
    assert.equal(revision(root), before);
    return {
      command: "node --test " + file,
      exitCode: 0,
      revision: before,
      summary: "ok",
    };
  };
  const evaluateWith = (file: string) =>
    evaluate(
      { ...restored, doneEvidence: [run(file)] },
      revision(root),
      () => root,
    );
  assert.throws(
    () => run("suite.cjs"),
    (failure: { status: number; stdout: Buffer }) => {
      assert.equal(failure.status, 1);
      assert.match(failure.stdout.toString(), /WRONG/);
      return true;
    },
  );
  const broken = evaluateWith("smoke.cjs");
  assert.ok(broken.missing.some((x) => x.includes("a.txt")));
  assert.ok(broken.missing.some((x) => x.includes("suite.cjs")));
  put("a.txt", "A");
  assert.equal(evaluateWith("smoke.cjs").missing.length, 1);
  const valid = run("suite.cjs");
  const check = () =>
    evaluate(
      { ...restored, doneEvidence: [valid] },
      revision(root),
      () => root,
    );
  assert.deepEqual(check().missing, []);
  assert.deepEqual(check().pending, [
    "review: контраст",
    "human: " + objective,
  ]);
  put("b.txt", "C");
  assert.equal(check().missing.length, 2);
  assert.equal(queue.edit(item.id, "changed", [], []).proposal, undefined);
});
