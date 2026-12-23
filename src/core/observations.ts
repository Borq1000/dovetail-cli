import { createHash } from "node:crypto";
import type { Tool } from "./index.js";

const sources = new Set([
  "list_files",
  "list_directory",
  "grep",
  "code_search",
  "semantic_search",
  "definition",
  "read_document",
  "glob",
  "search_text",
  "read_file",
  "symbols",
  "references",
  "git_status",
  "git_diff",
]);

export interface ReadProgress {
  frequency: [string, number][];
  pivot?: string;
}

// Patch journals return the versions actually committed to disk. Share the
// parser between recovery of test edits and the compacted file history.
export function patchVersions(content: string) {
  const known = new Map<string, string>();
  try {
    const { changes } = JSON.parse(content);
    if (Array.isArray(changes)) {
      for (const change of changes) {
        if (typeof change?.path !== "string") continue;
        if (change.hash === null) known.set(change.path, "deleted");
        else if (
          typeof change.hash === "string" &&
          /^[a-f0-9]{64}$/.test(change.hash)
        )
          known.set(change.path, change.hash);
      }
    }
  } catch {
    // Older and truncated observations do not necessarily contain JSON.
  }
  return known;
}

// Named arguments have no order. Keep array values (such as argv) intact.
export function orderedArguments(args: Record<string, unknown>) {
  return Object.fromEntries(
    Object.keys(args)
      .sort()
      .map((key) => [key, args[key]]),
  );
}

// Keep only bounded fingerprints. No file contents or arguments are logged.
// A repeated result on a different path is independent evidence.
export class Observations {
  private frequency = new Map<string, number>();
  private pivot?: string;
  private diagnosing = false;
  constructor(progress?: ReadProgress) {
    if (!Array.isArray(progress?.frequency)) return;
    for (const pair of progress.frequency.slice(-16)) {
      if (!Array.isArray(pair)) continue;
      const [key, count] = pair;
      if (
        typeof key === "string" &&
        /^[a-f0-9]{64}$/.test(key) &&
        Number.isSafeInteger(count) &&
        count > 0
      )
        this.frequency.set(key, count);
    }
    if (progress.pivot && sources.has(progress.pivot))
      this.pivot = progress.pivot;
  }
  snapshot(): ReadProgress | undefined {
    if (this.frequency.size)
      return {
        frequency: Array.from(this.frequency),
        ...(this.pivot ? { pivot: this.pivot } : {}),
      };
  }
  clear() {
    this.completeDiagnostic();
    this.frequency.clear();
  }
  completeDiagnostic() {
    this.diagnosing = false;
    this.pivot = undefined;
  }
  observe(tool: string, args: Record<string, unknown>, output: string) {
    if (!sources.has(tool)) {
      this.clear();
      return "fresh";
    }
    const key = createHash("sha256")
      .update(JSON.stringify([tool, orderedArguments(args)]))
      .update(output)
      .digest("hex");
    const count = (this.frequency.get(key) ?? 0) + 1;
    const exhausted = this.diagnosing && count >= 3;
    if (this.diagnosing) {
      if (count === 1) this.frequency.clear();
      this.completeDiagnostic();
    }
    this.frequency.set(key, count);
    if (this.frequency.size > 16)
      this.frequency.delete(this.frequency.keys().next().value!);
    // A -> B -> A -> B -> A must not get a fresh diagnostic budget
    // just because the next round starts with B.
    if (exhausted || count >= 4) {
      this.completeDiagnostic();
      return "pause";
    }
    // A further repeated call in the same batch does not resolve a pending pivot.
    if (count === 3) this.pivot ??= tool;
    if (count === 1) this.pivot = undefined;
    return count >= 2 ? "repeat" : "fresh";
  }
  next(available: Tool[], allowNew: boolean) {
    // Offering a diagnostic is not evidence. Preserve it through cancellation,
    // transport failure and schema correction until a valid answer or result.
    const repeated = this.pivot;
    if (!repeated || (!allowNew && !this.diagnosing)) return;
    const tools = available.filter(
      (t) => sources.has(t.name) && t.name !== repeated,
    );
    this.diagnosing = tools.length > 0;
    return tools.length ? { repeated, tools } : undefined;
  }
}
