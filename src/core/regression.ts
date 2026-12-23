import { posix } from "node:path";
import { readArtifact } from "../obligations.js";
import { patchVersions } from "./observations.js";
import { parseFileDiff } from "../tools/file-diff.js";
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

export type TestEdit = { path: string; sha256: string };

// Context and removed lines are not newly authored tests. A successful
// deletion or move still invalidates prior evidence for both endpoints.
function testSections(input: unknown) {
  if (typeof input !== "string") return [];
  try {
    const sections = parseFileDiff(input).map(({ path, operation, hunks }) => {
      const lines = hunks.flatMap((h) => h.lines);
      const body = (op: string) =>
        lines
          .filter((l) => l.op === op)
          .map((l) => l.text)
          .join("\n");
      return { path, operation, old: body("-"), new: body("+") };
    });
    const removed = new Set(
      sections.filter((s) => s.operation === "delete").map((s) => code(s.old)),
    );
    return sections.filter(
      (s) =>
        s.operation === "edit" ||
        (s.operation === "create" && !removed.has(code(s.new))),
    );
  } catch {
    return [];
  }
}

// Only the patch journal's post-write hash can survive a restart. Never
// infer an edit from an existing file, a model answer or a command result.
export class TestChanges {
  private readonly paths = new Set<string>();
  private readonly edits = new Map<string, string>();
  constructor(previous: TestEdit[] = []) {
    for (const { path, sha256 } of previous) this.edits.set(path, sha256);
  }
  snapshot(): TestEdit[] {
    return [...this.edits].map(([path, sha256]) => ({ path, sha256 }));
  }
  // Recheck inside the same read grant and revision boundary as the other
  // criteria. A restored edit never restores a command's success.
  verify(root: () => string) {
    this.paths.clear();
    for (const [path, digest] of this.edits) {
      try {
        if (readArtifact(root, path).digest === digest) this.paths.add(path);
      } catch {
        // Missing, excluded or inaccessible files cannot witness an edit.
      }
    }
  }
  observe(call: Call, result: Result) {
    if (!result.ok || !result.paths) return;
    const removing = call.name === "delete_file" || call.name === "move_file";
    if (
      !removing &&
      ![
        "replace_text",
        "replace_lines",
        "create_file",
        "apply_patch",
        "apply_file_diff",
      ].includes(call.name)
    )
      return;
    const args = call.arguments;
    const hashes = removing ? undefined : patchVersions(result.content);
    const changes =
      call.name === "apply_file_diff"
        ? testSections(args.patch)
        : Array.isArray(args.changes)
          ? args.changes
          : [args];
    for (const original of result.paths) {
      const path = original.replaceAll("\\", "/");
      this.paths.delete(path);
      this.edits.delete(path);
      if (!hashes) continue;
      for (const change of changes) {
        if (posix.normalize(String(change.path).replaceAll("\\", "/")) !== path)
          continue;
        const inserted = String(change.new ?? change.content ?? "");
        if (
          !code(inserted) ||
          code(inserted) === code(String(change.old ?? ""))
        )
          continue;
        if (
          conventional.test(path) ||
          (/\.rs$/u.test(path) && /#\[test\]\s*fn\s/u.test(inserted))
        ) {
          const hash = hashes.get(path);
          if (call.name === "apply_file_diff" && (!hash || hash === "deleted"))
            continue;
          this.paths.add(path);
          if (hash && hash !== "deleted") this.edits.set(path, hash);
        }
      }
    }
  }
  get missing() {
    return !this.paths.size;
  }
}
