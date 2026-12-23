import { setTimeout as delay } from "node:timers/promises";
import { sensitive } from "../security/path.js";
import { ownsPath } from "../runtime/board.js";

export type Completion = string | { ref: string; select: () => void };

export function inlineRefs(text: string) {
  const refs = new Set<string>();
  for (const match of text.matchAll(/(?:^|\s)@"([^"\r\n]+)"/gu)) {
    const ref = match[1];
    if (!safeRef(ref)) throw Error("Invalid @ attachment");
    refs.add(ref);
    if (refs.size > 8) throw Error("At most eight inline attachments");
  }
  return [...refs];
}

function safeRef(ref: string) {
  const path = ref.replace(/:\d+(?:-\d+)?$/, "");
  return (
    ownsPath([path], path) &&
    !sensitive(path) &&
    !/[\u202a-\u202e\u2066-\u2069]/u.test(path)
  );
}

// Tab binds a symbol to the actual indexed snapshot. A typed reference is
// always read and previewed at submission. Neither is a model edit grant.
export class MentionPicker {
  private request = new AbortController();
  private selected = new Map<string, { hash: string; generation: string }>();
  constructor(
    private root: string,
    private access: () => string,
    private files: (query: string) => Promise<string[]>,
    private clean: (value: string) => string,
  ) {}
  reset() {
    this.request.abort();
    this.selected.clear();
  }
  async complete(q: string): Promise<Completion[]> {
    this.request.abort();
    const generation = this.access();
    if (!generation || q.length > 512) return [];
    const { signal } = (this.request = new AbortController());
    const valid = () => !signal.aborted && this.access() === generation;
    if (!q.startsWith("#")) {
      const options = await this.files(q);
      return valid()
        ? options.filter((ref) => safeRef(ref) && this.clean(ref) === ref)
        : [];
    }
    const query = q.slice(1).trim();
    if (!query) return [];
    await delay(110, undefined, { signal });
    const { queryProject } = await import("../intelligence/index.js");
    if (!valid()) return [];
    const entries: { path: string; line: number; hash: string }[] = JSON.parse(
      await queryProject(this.root, "symbol", query, {
        locations: true,
        signal,
        authorize: valid,
      }),
    );
    if (!valid()) return [];
    const seen = new Set<string>();
    const options: Completion[] = [];
    for (const entry of entries) {
      const { path, line, hash } = entry;
      if (
        !Number.isSafeInteger(line) ||
        line < 1 ||
        !/^[a-f0-9]{64}$/.test(hash)
      )
        continue;
      const ref = path + ":" + line + "-" + line;
      if (seen.has(ref) || !safeRef(ref) || this.clean(ref) !== ref) continue;
      seen.add(ref);
      options.push({
        ref,
        select: () => {
          if (!valid()) throw Error("Stale symbol selection");
          if (this.selected.size >= 100 && !this.selected.has(ref))
            throw Error("Too many pending symbol selections");
          this.selected.set(ref, { hash, generation });
        },
      });
    }
    return options;
  }
  verify(ref: string, body: string) {
    const entry = this.selected.get(ref);
    if (!entry) return;
    const file = JSON.parse(body);
    if (
      this.access() !== entry.generation ||
      file.hash !== entry.hash ||
      file.truncated
    )
      throw Error("Stale symbol selection. Select again via @#");
  }
  release(ref: string) {
    this.selected.delete(ref);
  }
}
