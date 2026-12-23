import { createHash, randomUUID } from "node:crypto";
import type {
  ModelEvent,
  ModelRequest,
  ProviderAdapter,
} from "../providers/index.js";
import type { Mode, Tool, Result } from "./index.js";

const dataPath = "dovetail-demo.json";
const testPath = "dovetail-demo.test.json";
const stringify = (value: object) => JSON.stringify(value, null, 2) + "\n";
const expected = { student: 10, standard: 15 };
export const demoFiles: Record<string, string> = {
  [dataPath]: stringify({ rates: { standard: 15, student: 15 } }),
  [testPath]: stringify(expected),
};
export const demoTool: Tool = {
  name: "demo_test",
  description:
    "Check the bundled discount fixture against two JSON assertions without executing project code.",
  parameters: { type: "object", additionalProperties: false, properties: {} },
};

function verifyCases(raw: string) {
  const cases = JSON.parse(raw);
  if (
    cases?.student !== expected.student ||
    cases?.standard !== expected.standard ||
    Object.keys(cases).length !== 2
  )
    throw new Error("Unexpected demo test cases");
  return cases;
}

// The runner only parses data. Never load a module or interpret a command
// supplied by the workspace, even if a fixture already exists.
export function demoTest(read: (path: string) => string): Result {
  const digest = createHash("sha256");
  function get(path: string) {
    const source = JSON.parse(read(path));
    digest.update(JSON.stringify([path, source.hash, source.content]));
    return source.content;
  }
  let summary: string, exitCode: number;
  try {
    const { rates } = JSON.parse(get(dataPath));
    const cases = verifyCases(get(testPath));
    const errors = Object.keys(cases)
      .filter((key) => rates[key] !== cases[key])
      .map(
        (key) =>
          key +
          ": expected " +
          cases[key] +
          ", got " +
          JSON.stringify(rates[key]),
      );
    summary = errors.join("\n") || "2/2 passed";
    exitCode = errors.length ? 1 : 0;
  } catch (error) {
    summary = String(error);
    exitCode = 2;
  }
  return {
    ok: !exitCode,
    content: summary,
    check: {
      command: demoTool.name,
      exitCode,
      revision: digest.digest("hex"),
      summary,
    },
  };
}

export function demoAdapter(
  mode: Mode = "build",
): Pick<ProviderAdapter, "generate"> {
  type Phase =
    | "inspect"
    | "create"
    | "inspectCases"
    | "createCases"
    | "baseline"
    | "patch"
    | "verify"
    | "done";
  const state: { phase: Phase; data?: string; hash?: string } = {
    phase: "inspect",
  };

  function next(request: ModelRequest): ModelEvent {
    const say = (text: string): ModelEvent => ({ type: "text.delta", text });
    function call(
      name: string,
      args: Record<string, unknown>,
      phase: Phase,
    ): ModelEvent {
      state.phase = phase;
      return {
        type: "tool.complete",
        call: { id: randomUUID(), name, arguments: args },
      };
    }
    const inspect = () => call("read_file", { path: dataPath }, "create");
    const test = (phase: Phase) => call(demoTool.name, {}, phase);
    if (mode !== "build" || !request.tools?.length)
      return say(
        "Демо без модели. В режиме build можно проверить скидки в dovetail-demo.json и исправить ставку студента с 15 до 10. Для произвольных задач выберите /model.",
      );
    if (state.phase === "inspect") return inspect();
    const previous = request.messages.findLast((m) => m.role === "tool");
    if (previous?.role !== "tool")
      throw new Error("Demo needs the last tool result");
    const { ok, content } = JSON.parse(previous.content);
    switch (state.phase) {
      case "create": {
        if (!ok)
          return call(
            "create_file",
            { path: dataPath, content: demoFiles[dataPath] },
            "inspectCases",
          );
        const { hash, content: data } = JSON.parse(content);
        state.data = data;
        state.hash = hash;
        return call("read_file", { path: testPath }, "createCases");
      }
      case "inspectCases":
        if (!ok) throw new Error("Cannot create " + dataPath + ": " + content);
        return inspect();
      case "createCases":
        if (!ok)
          return call(
            "create_file",
            { path: testPath, content: demoFiles[testPath] },
            "baseline",
          );
        verifyCases(JSON.parse(content).content);
        return test("patch");
      case "baseline":
        if (!ok) throw new Error("Cannot create " + testPath + ": " + content);
        return test("patch");
      case "patch": {
        if (ok)
          return say("Обе проверки скидок прошли. Исправление не требуется.");
        const data = state.data!;
        const rates = JSON.parse(data).rates;
        const old = /"student"\s*:\s*15\b/.exec(data)?.[0];
        if (rates?.standard !== 15 || rates?.student !== 15 || !old)
          throw new Error("Unexpected demo fixture. Leaving file unchanged.");
        return call(
          "replace_text",
          {
            path: dataPath,
            hash: state.hash,
            old,
            new: old.replace(/15$/, "10"),
          },
          "verify",
        );
      }
      case "verify":
        if (!ok) throw new Error("Demo patch failed: " + content);
        return test("done");
      case "done":
        return say(
          ok
            ? "В dovetail-demo.json исправлена ставка студента с 15 до 10. Пройдены обе проверки. /diff · /undo"
            : "Проверка не прошла: " + content,
        );
    }
  }
  return {
    async *generate(request, signal) {
      signal.throwIfAborted();
      // Fixture errors are local execution failures. No provider was called.
      let event: ModelEvent;
      try {
        event = next(request);
      } catch (error) {
        throw Object.assign(
          error instanceof Error ? error : Error(String(error)),
          { code: 1 },
        );
      }
      yield event;
      yield { type: "usage", usage: { input: 0, output: 0 } };
      yield { type: "completed" };
    },
  };
}
