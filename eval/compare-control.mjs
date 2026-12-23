// Test-only preload. Never execute generated Python or connect to a provider.
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";
import assert from "node:assert/strict";

const scenario = process.env.SCENARIO;
const home = os.tmpdir();
assert.ok(["both", "ineffective", "smoke", "noReview"].includes(scenario));
assert.match(home, /[\\/]dt-compare-test-[^\\/]+$/);
os.userInfo = () => ({ homedir: home });
syncBuiltinESMExports();
const { initialize } = await import("./budget.mjs");
if (!existsSync(join(home, ".dovetail-eval"))) initialize(home, process.env);
registerHooks({
  load(url, context, next) {
    const mod = next(url, context);
    if (!url.endsWith("/dist/src/security/index.js")) return mod;
    return {
      ...mod,
      source:
        mod.source.toString() +
        `
      export const sandboxStatus = async () => ({ available: true, reason: "simulated" });
      export const runProcess = globalThis.fixtureSuite;
    `,
    };
  },
});
globalThis.fixtureSuite = async (dir, spec, signal, isolated) => {
  assert.ok(isolated);
  assert.deepEqual(
    [spec.executable, ...spec.argv],
    ["python", "-m", "unittest"],
  );
  const file = readFileSync(join(dir, "test_public.py"), "utf8");
  const source = readFileSync(join(dir, "orders.py"), "utf8");
  const count = file.match(/def test_/g).length;
  const failed =
    !source.includes("known.add(") &&
    (file.includes("test_case_1") || file.includes("test_repeated"));
  return {
    code: failed ? 1 : 0,
    stdout: "",
    stderr:
      (failed ? "FAIL: assertion\nAssertionError: repeated id\n" : "") +
      "Ran " +
      count +
      " tests in 0.001s\n" +
      (failed ? "FAILED" : "OK"),
  };
};
const turns = new Map();
globalThis.fetch = async (url, opts) => {
  assert.equal(url, "https://api.openai.com/v1/chat/completions");
  const { model, messages, tools } = JSON.parse(opts.body);
  assert.doesNotMatch(opts.body, /test_case_3|\(0, 3\), \(3, 2\)/);
  const required = JSON.parse(
    messages
      .find((m) => m.role === "system")
      .content.split("\n")
      .at(-1),
  ).required;
  const step = turns.get(model) ?? 0;
  turns.set(model, step + 1);
  const call = (name, args) => ({
    role: "assistant",
    content: null,
    tool_calls: [
      {
        type: "function",
        id: model + step,
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
  const answer = {
    role: "assistant",
    content: "Checked fixture. controlled-secret-value",
  };
  const source = "orders.py",
    tests = "test_public.py";
  function reply() {
    if (model === "critic") {
      assert.deepEqual(required, []);
      assert.ok(tools.every((t) => t.function.name === "read_file"));
      if (scenario === "noReview") return answer;
      if (step < 2)
        return call("read_file", { path: step === 0 ? source : tests });
      return answer;
    }
    assert.equal(required.length, 2);
    assert.equal(required[0], "regression:python -m unittest");
    assert.match(required[1], /^append:test_public\.py=[1-9]\d*:[a-f0-9]{64}$/);
    if (step < 2)
      return call("read_file", { path: step === 0 ? source : tests });
    const smoke = scenario === "smoke";
    if (step === 2 || step === (smoke ? 4 : 5))
      return call("test", { executable: "python", argv: ["-m", "unittest"] });
    if (step === 3 && !smoke) {
      const read = messages.find((m) => m.tool_call_id === model + "1");
      const old = JSON.parse(JSON.parse(read.content).content)
        .content.trimEnd()
        .split("\n")
        .at(-1);
      const regression =
        model === "left" && scenario === "ineffective"
          ? "    def test_empty(self):\n        self.assertEqual(import_orders([], []), [])"
          : "    def test_repeated(self):\n        self.assertEqual(import_orders([], [(6, 1), (6, 2)]), [(6, 1)])";
      return call("replace_text", {
        path: tests,
        old,
        new: old + "\n\n" + regression,
      });
    }
    if (step === (smoke ? 3 : 4))
      return call("replace_text", {
        path: source,
        old: "    return current + [row for row in incoming if row[0] not in known]",
        new: "    result = list(current)\n    for row in incoming:\n        if row[0] not in known:\n            known.add(row[0])\n            result.append(row)\n    return result",
      });
    if (smoke) return answer;
    assert.equal(step, 6);
    assert.match(messages.at(-1).content, /audit the original request/);
    return answer;
  }
  const message = reply();
  return Response.json({
    choices: [
      { message, finish_reason: message.tool_calls ? "tool_calls" : "stop" },
    ],
    usage: { prompt_tokens: 120, completion_tokens: 10 },
  });
};
