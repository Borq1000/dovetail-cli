import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "../src/core/index.js";
import { Observations } from "../src/core/observations.js";
import { fileTools } from "../src/tools/schema.js";

test("F236 explicit defaults preserve repeated read counts through restart", () => {
  const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
    ["read_file", { path: "secret.txt" }, { start: 1 }],
    ["list_files", {}, { path: "." }],
    ["list_directory", {}, { path: "", limit: 50, offset: 0 }],
    ["grep", { query: "needle" }, { context: 0, ignoreCase: false, path: "." }],
    ["git_status_page", {}, { limit: 100, offset: 0 }],
    ["git_diff", {}, { source: "head", limit: 100, offset: 0 }],
    ["git_show", { commit: "HEAD" }, {}],
  ];
  for (const [tool, base, defaults] of cases) {
    const first = new Observations();
    assert.equal(first.observe(tool, base, "sensitive"), "fresh", tool);
    const args = Object.freeze({ ...base, ...defaults });
    assert.equal(first.observe(tool, args, "sensitive"), "repeat", tool);
    assert.doesNotMatch(
      JSON.stringify(first.snapshot()),
      /secret|needle|sensitive/,
    );
    const resumed = new Observations(first.snapshot());
    assert.equal(resumed.observe(tool, base, "sensitive"), "repeat", tool);
    const pivot = resumed.next(fileTools, true)!;
    assert.equal(pivot.repeated, tool);
    assert.ok(
      pivot.tools.every((t) =>
        fileTools.some((f) => f.name === t.name && f.effect === "read"),
      ),
    );
    assert.doesNotMatch(pivot.guidance, /secret|needle|sensitive/);
    if (tool === "read_file") assert.match(pivot.guidance, /references/);
  }
});

test("F236 different scopes, pagination, ranges and changed data are independent", () => {
  const trail = new Observations();
  for (const source of ["head", "staged", "unstaged"])
    assert.equal(trail.observe("git_diff", { source }, ""), "fresh");
  for (const offset of [0, 20, 40])
    assert.equal(trail.observe("git_log_page", { offset }, ""), "fresh");
  for (const start of [1, 2, 3])
    assert.equal(trail.observe("read_file", { path: "a", start }, ""), "fresh");
  assert.equal(trail.observe("read_file", { path: "a" }, "new"), "fresh");
  assert.equal(trail.next(fileTools, true), undefined);
});

test("F236 status aliases share evidence only when the page is unchanged", () => {
  const trail = new Observations();
  assert.equal(trail.observe("git_status", {}, " M a"), "fresh");
  assert.equal(trail.observe("git_status_page", {}, " M a"), "repeat");
  assert.equal(trail.observe("git_status", {}, " M b"), "fresh");
  assert.equal(
    trail.observe("git_status_page", { offset: 100 }, " M a"),
    "fresh",
  );
});

test("F236 alternating log aliases trigger one targeted diagnostic and restore normal tools", async () => {
  let turn = 0;
  const offers: string[][] = [];
  const messages: string[] = [];
  const outcome = await runAgent({
    task: "Find the commit touching the booking form",
    mode: "plan",
    tools: fileTools.filter((t) =>
      ["git_log", "git_log_page", "git_show", "replace_text"].includes(t.name),
    ),
    signal: new AbortController().signal,
    emit() {},
    adapter: {
      async *generate(req) {
        offers.push((req.tools ?? []).map((t) => t.name));
        messages.push(req.messages.at(-1)!.content);
        const name = ["git_log", "git_log_page", "git_log", "git_show"][turn++];
        if (name)
          yield {
            type: "tool.complete",
            call: {
              id: String(turn),
              name,
              arguments:
                name === "git_log_page"
                  ? { offset: 0, limit: 20 }
                  : name === "git_show"
                    ? { commit: "abcd" }
                    : {},
            },
          };
        else yield { type: "text.delta", text: "The form changed in abcd." };
        yield { type: "completed" };
      },
    },
    async execute(call) {
      return {
        ok: true,
        content:
          call.name === "git_show" ? "abcd form.tsx" : "abcd booking form",
      };
    },
  });
  assert.equal(outcome.status, "completed");
  assert.deepEqual(offers[3], ["git_show"]);
  assert.match(messages[3], /Diagnostic turn.*git_show/);
  assert.deepEqual(offers[4], offers[0]);
});
