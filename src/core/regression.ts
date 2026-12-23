import type { Call } from "../providers/index.js";
import type { Result } from "./index.js";

// Only direct, unqualified imperatives from the original objective. In
// particular, never infer a requirement from tool output or quoted examples.
export function requestsRegressionTest(objective: string) {
  const sentences = objective
    .replace(/~~~[\s\S]*?(?:~~~|$)/gu, "")
    .replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)/gu, "")
    .split(/(?:[.!;]\s+|\r?\n)/u);
  return sentences.some((line) => {
    const task = line
      .trim()
      .replace(/^(?:[-*]|\d+[.)])\s+/u, "")
      .toLowerCase();
    if (
      /(?:^|\s)(?:if|unless|optionally|or|если|либо|или|необязательно|при необходимости)(?:\s|[,.!]|$)/u.test(
        task,
      )
    )
      return false;
    return (
      /^(?:please\s+)?(?:add|write|create|include)\s+(?:a\s+)?(?:new\s+)?regression tests?(?: (?:for|covering) [^?!;]+)?[.!]?$/u.test(
        task,
      ) ||
      /^(?:пожалуйста,?\s+)?(?:добавь(?:те)?|напиши(?:те)?|создай(?:те)?)\s+(?:нов(?:ый|ые)\s+)?регрессионн(?:ый тест|ые тесты)(?: (?:на|для) [^?!;]+)?[.!]?$/u.test(
        task,
      )
    );
  });
}

const conventional =
  /(?:(?:^|\/)(?:__tests__|tests?|specs?)\/.+|(?:^|\/)(?:tests?|test[_-][^/]+|[^/]+[_.-](?:test|spec)s?|[^/]+Tests?|Test[A-Z][^/]*))\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kt|cs|php|swift|cpp)$/u;
function code(text: string) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^(?:#(?!\[)|\/\/|\/\*|\*)/.test(line))
    .join("\n");
}

// Require observations of actual successful edits. Merely mentioning a test
// in the model answer, an old artifact or a command is not evidence.
export class TestChanges {
  private readonly paths = new Set<string>();
  observe(call: Call, result: Result) {
    if (!result.ok || !result.paths) return;
    const args = call.arguments;
    for (const original of result.paths) {
      const path = original.replaceAll("\\", "/");
      if (call.name === "delete_file" || call.name === "move_file") {
        this.paths.delete(path);
        continue;
      }
      if (
        ![
          "replace_text",
          "replace_lines",
          "create_file",
          "apply_patch",
        ].includes(call.name)
      )
        continue;
      const changes = Array.isArray(args.changes) ? args.changes : [args];
      for (const change of changes) {
        if (String(change.path).replaceAll("\\", "/") !== path) continue;
        const inserted = String(change.new ?? change.content ?? "");
        if (
          !code(inserted) ||
          code(inserted) === code(String(change.old ?? ""))
        )
          continue;
        if (
          conventional.test(path) ||
          (/\.rs$/u.test(path) && /#\[test\]\s*fn\s/u.test(inserted))
        )
          this.paths.add(path);
      }
    }
  }
  get missing() {
    return !this.paths.size;
  }
}
