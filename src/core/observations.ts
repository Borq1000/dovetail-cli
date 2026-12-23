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
    this.diagnosing = false;
    this.frequency.clear();
    this.pivot = undefined;
  }
  observe(tool: string, args: unknown, output: string) {
    if (!sources.has(tool)) {
      this.clear();
      return "fresh";
    }
    const key = createHash("sha256")
      .update(JSON.stringify([tool, args]))
      .update(output)
      .digest("hex");
    const exhausted = this.diagnosing && (this.frequency.get(key) ?? 0) >= 2;
    if (this.diagnosing && !this.frequency.has(key)) this.frequency.clear();
    this.diagnosing = false;
    const count = (this.frequency.get(key) ?? 0) + 1;
    this.frequency.set(key, count);
    if (this.frequency.size > 16)
      this.frequency.delete(this.frequency.keys().next().value!);
    this.pivot = count === 3 && !exhausted ? tool : undefined;
    // A -> B -> A -> B -> A must not get a fresh diagnostic budget
    // just because the next round starts with B.
    if (exhausted || count >= 4) return "pause";
    return count >= 2 ? "repeat" : "fresh";
  }
  next(available: Tool[]) {
    const repeated = this.pivot;
    this.pivot = undefined;
    if (!repeated) return;
    const tools = available.filter(
      (t) => sources.has(t.name) && t.name !== repeated,
    );
    this.diagnosing = tools.length > 0;
    return tools.length ? { repeated, tools } : undefined;
  }
}
