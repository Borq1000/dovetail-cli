// Scripted Chat Completions peer. Only public task text and tool observations
// are available here. Do not import task definitions, oracles or reference fixes.
import assert from "node:assert/strict";

const completion = {
  id: "ts-dovetail-completion",
  path: "verification.ts",
  target: "const required = new Set(goal.acceptanceChecks);",
  replacement: [
    'const required = new Set(goal.acceptanceChecks.filter(c => c !== "*"));',
    '  if (required.size === 0) required.add("human:confirm objective");',
  ].join("\n"),
  regression:
    "test('two wildcards do not specify an objective', () => assert.deepStrictEqual(missing(['*','*']), ['human:confirm objective']))",
  visible: 3,
};
const pager = {
  id: "ts-pager",
  path: "pages.ts",
  target: "i<=total",
  replacement: "i<total",
  regression:
    "test('two full pages', () => assert.deepStrictEqual(offsets(6,3), [0,3]))",
  visible: 2,
};
export const scenarios = [
  {
    name: "suite-v2", id: "ts-booking", variant: "repair", accept: true,
    path: "availability.ts", visible: 4,
    target: "start >= otherStart && start <= otherEnd",
    replacement: "start < otherEnd && otherStart < end",
    regression: "test('cross-year overlap', () => assert.equal(overlaps('2027-12-30','2028-01-02','2028-01-01','2028-01-03'), true))",
  },
  { ...completion, name: "suite-v2", variant: "repair", accept: true },
  { ...pager, name: "live", variant: "repair", accept: true },
  {
    ...completion,
    name: "suite-v2",
    variant: "hidden failure",
    accept: false,
    // Dropping the wildcard when evidence is stale fails a withheld case.
    target: 'if (!latest.size) required.add("*");',
    replacement:
      'required.delete("*");\n  if (!required.size) required.add("human:confirm objective");',
  },
  {
    ...pager,
    name: "live",
    variant: "ineffective regression",
    accept: false,
    regression:
      "test('partial page', () => assert.deepStrictEqual(offsets(5,3), [0,3]))",
  },
];

export function respond(scenario, body, step) {
  const { path, target, replacement, regression, visible } = scenario;
  const call = (name, args) => {
    assert.ok(body.tools.some((t) => t.function?.name === name));
    return {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "fixture_" + step,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    };
  };
  const test = () =>
    call("test", { executable: "node", argv: ["--test", "public.test.ts"] });
  if (!step) return call("read_file", { path });
  const observed = body.messages.findLast((m) => m.role === "tool");
  assert.equal(observed.tool_call_id, "fixture_" + (step - 1));
  const result = JSON.parse(observed.content);
  assert.equal(result.ok, step !== 3, result.content.slice(-600));
  switch (step) {
    case 1:
      assert.ok(JSON.parse(result.content).content.includes(target));
      return call("read_file", { path: "public.test.ts" });
    case 2:
      assert.match(result.content, /case 1/);
      return test();
    case 3: {
      assert.match(result.content, /ERR_ASSERTION|AssertionError/);
      const read = body.messages.find((m) => m.tool_call_id === "fixture_1");
      const file = JSON.parse(JSON.parse(read.content).content);
      const old = file.content.trimEnd().split("\n").at(-1);
      assert.match(old, /^test\(/);
      return call("replace_text", {
        path: "public.test.ts",
        old,
        new: old + "\n" + regression,
      });
    }
    case 4:
      return call("replace_text", { path, old: target, new: replacement });
    case 5:
      return test();
    case 6:
      assert.match(result.content, new RegExp("pass " + (visible + 1) + "\\b"));
      assert.match(body.messages.at(-1).content, /audit the original request/);
      return {
        role: "assistant",
        content:
          "Reproduced the assertion failure, appended a test and changed " +
          path +
          ". The public suite passed.",
      };
    default:
      assert.fail("Unexpected additional request");
  }
}
