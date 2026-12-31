import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demoTool, runAgent, type AgentOptions } from "../src/core/index.js";
import type { ModelRequest } from "../src/providers/index.js";

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-report-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "note.txt");
  const requests: ModelRequest[] = [];
  let executions = 0;
  const options: AgentOptions = {
    task: "Create note.txt containing the exact text Hello",
    mode: "build",
    goal: { acceptanceChecks: ["node --test"], runLimits: { maxSteps: 2 } },
    tools: [{ ...demoTool, name: "test" }],
    signal: new AbortController().signal,
    currentRevision: () => "v1",
    verificationRoot: () => root,
    withEvidence: async (verify) => verify(),
    verifyObjective: true,
    emit() {},
    adapter: {
      async *generate(request) {
        requests.push(request);
        // Simulate an agent that will always repeat an optional test if able.
        if (request.tools?.length)
          yield {
            type: "tool.complete",
            call: { id: String(requests.length), name: "test", arguments: {} },
          };
        else
          yield { type: "text.delta", text: "Created note.txt and ran tests." };
        yield { type: "completed" };
      },
    },
    async execute() {
      executions++;
      writeFileSync(path, "Hello");
      return {
        ok: true,
        paths: ["note.txt"],
        content: "passed",
        check: {
          exitCode: 0,
          revision: "v1",
          summary: "passed",
          command: "node --test",
        },
      };
    },
  };
  return { options, requests, path, executions: () => executions };
}

test("Strict builds reserve the report after a fresh check at either limit", async (t) => {
  for (const runLimits of [
    { maxSteps: 2, maxActions: 8 },
    { maxSteps: 10, maxActions: 1 },
  ]) {
    const f = fixture(t);
    f.options.goal!.runLimits = runLimits;
    const out = await runAgent(f.options);
    assert.equal(out.status, "completed");
    assert.equal(f.executions(), 1);
    assert.equal(f.requests.length, 2);
    assert.deepEqual(f.requests[1].tools, []);
    assert.equal(f.requests[1].toolChoice, undefined);
    assert.match(out.answer, /Created note/);
    if (runLimits.maxSteps === 2)
      assert.match(f.requests[0].messages.at(-1)!.content, /8 tool calls left/);
  }
});

test("Turn reminders never mask required verification after a premature claim", async (t) => {
  for (const maxSteps of [3, 5]) {
    const f = fixture(t);
    f.options.goal!.runLimits = { maxSteps };
    let turns = 0;
    f.options.adapter.generate = async function* (request) {
      if (++turns === 2) {
        f.requests.push(request);
        yield {
          type: "tool.complete",
          call: { id: "check", name: "test", arguments: {} },
        };
      } else yield { type: "text.delta", text: "Done" };
      yield { type: "completed" };
    };
    const out = await runAgent(f.options);
    assert.equal(out.status, "completed");
    assert.equal(f.executions(), 1);
    assert.equal(f.requests[0].toolChoice, "required");
    assert.match(
      f.requests[0].messages.at(-1)!.content,
      /^Missing or failed verification:.*node --test/,
    );
  }
});

test("A final report cannot certify changed files or a model-declared blocker", async (t) => {
  for (const mode of ["change", "incomplete", "call"]) {
    const f = fixture(t);
    const generate = f.options.adapter.generate;
    f.options.adapter.generate = async function* (request, signal) {
      if (request.tools?.length) return yield* generate(request, signal);
      if (mode === "change") writeFileSync(f.path, "changed");
      if (mode === "call")
        yield {
          type: "tool.complete",
          call: { id: "extra", name: "test", arguments: {} },
        };
      else
        yield {
          type: "text.delta",
          text: mode === "change" ? "Done" : " [INCOMPLETE] more work needed",
        };
      yield { type: "completed" };
    };
    const out = await runAgent(f.options);
    assert.equal(f.executions(), 1);
    assert.equal(
      out.status,
      mode === "change" ? "blocked" : mode === "call" ? "failed" : "paused",
    );
    if (mode === "incomplete") assert.match(out.next, /continue/);
  }
});

test("Missing, stale, pending and newly steered work retains access to tools", async (t) => {
  for (const mode of ["missing", "stale", "pending", "steered"]) {
    const f = fixture(t);
    if (mode === "missing") f.options.goal!.acceptanceChecks!.push("pytest");
    if (mode === "stale") f.options.currentRevision = () => "v2";
    if (mode === "pending") f.options.pendingAssignments = () => true;
    if (mode === "steered")
      f.options.steer = () =>
        f.executions() === 1 ? { peers: "review" } : undefined;
    const out = await runAgent(f.options);
    assert.equal(f.executions(), 2, mode);
    assert.equal(out.status, "paused", mode);
  }
});
