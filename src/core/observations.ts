import { createHash } from "node:crypto";
import type { Tool } from "./index.js";

const sources = new Set([
  "list_files",
  "glob",
  "search_text",
  "read_file",
  "symbols",
  "references",
  "git_status",
  "git_diff",
]);

// Keep only bounded fingerprints. No file contents or arguments are logged.
// A repeated result on a different path is independent evidence.
export class Observations {
  private frequency = new Map<string, number>();
  private pivot?: string;
  private diagnosing = false;
  clear() {
    this.diagnosing = false;
    this.frequency.clear();
    this.pivot = undefined;
  }
  observe(tool: string, args: unknown, output: string) {
    if (!sources.has(tool)) {
      this.clear();
      return 0;
    }
    const key = createHash("sha256")
      .update(JSON.stringify([tool, args]))
      .update(output)
      .digest("hex");
    if (this.diagnosing && !this.frequency.has(key)) this.frequency.clear();
    this.diagnosing = false;
    const count = (this.frequency.get(key) ?? 0) + 1;
    this.frequency.set(key, count);
    if (this.frequency.size > 16)
      this.frequency.delete(this.frequency.keys().next().value!);
    this.pivot = count === 3 ? tool : undefined;
    return count;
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
