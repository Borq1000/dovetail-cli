import type { Event } from "./context.js";

export type FocusNote = {
  seq: number;
  first: number;
  last: number;
  text: string;
};
export type Selection = { keep?: string; exclude?: string };

const limit = 64;
const usage =
  "Use /compact --keep SEQ[:LINE[-END]],FROM-TO --exclude SEQ --focus TOPIC";

export function parseCompact(arg: string): {
  focus: string;
  selection?: Selection;
} {
  if (!arg.startsWith("--")) {
    if (/\s--(?:keep|exclude|focus|sources)\b/.test(arg)) throw Error(usage);
    return { focus: arg };
  }
  const selection: Selection = {};
  while (arg) {
    const topic = /^--focus\s+([\s\S]+)$/.exec(arg);
    if (topic) {
      // Never silently treat a misplaced exclusion as literal focus text.
      if (/(^|\s)--(?:keep|exclude|focus|sources)\b/.test(topic[1]))
        throw Error(usage);
      return { focus: topic[1], selection };
    }
    const option = /^--(keep|exclude)\s+(\S+)(?:\s+|$)/.exec(arg);
    if (!option) throw Error(usage);
    const key = option[1] as keyof Selection;
    if (selection[key]) throw Error(usage);
    selection[key] = option[2];
    arg = arg.slice(option[0].length);
  }
  return { focus: "", selection };
}

// Only the public text of otherwise disposable observations. Never recover
// private tool arguments, receipts, memory, or native provider fields.
export function observation(
  event: Pick<Event, "type" | "data">,
): string | undefined {
  const d = event.data;
  if (
    event.type !== "tool.result" ||
    d?.ok !== true ||
    d.denied ||
    d.check ||
    d.paths?.length ||
    typeof d.content !== "string" ||
    !d.content
  )
    return;
  if (d.name === "read_file") {
    try {
      const read = JSON.parse(d.content);
      if (typeof read?.content === "string") return read.content;
    } catch {
      // Older observations may hold plain text.
    }
  }
  return d.content;
}

export function sourcePreview(
  rows: Iterable<{ seq: number; text: string }>,
  query: string,
) {
  const matches: { source: string; text: string }[] = [];
  const term = query.toLowerCase();
  for (const { seq, text } of rows) {
    for (const [index, line] of text.split(/\r\n?|\n/).entries()) {
      const offset = line.toLowerCase().indexOf(term);
      if (!line.trim() || offset < 0) continue;
      if (matches.length === 100) return { matches, partial: true };
      const start = Math.max(0, offset - 80);
      matches.push({
        source: seq + ":" + (index + 1),
        text:
          (start ? "…" : "") +
          line.slice(start, start + 240) +
          (line.length > start + 240 ? "…" : ""),
      });
    }
  }
  return { matches, partial: false };
}

type Fragment = { seq: number; first: number; last?: number };
function fragments(value: string | undefined, lines: boolean): Fragment[] {
  const result: Fragment[] = [];
  if (value === undefined) return result;
  for (const token of value.split(",")) {
    const m = /^([1-9]\d*)(?:-([1-9]\d*)|:([1-9]\d*)(?:-([1-9]\d*))?)?$/.exec(
      token,
    );
    if (!m || (!lines && m[3])) throw Error(usage);
    const start = Number(m[1]),
      end = Number(m[2] ?? start);
    const first = Number(m[3] ?? 1),
      last = m[3] ? Number(m[4] ?? first) : undefined;
    if (
      !Number.isSafeInteger(end) ||
      end < start ||
      end - start + 1 + result.length > limit ||
      (last !== undefined && (!Number.isSafeInteger(last) || last < first))
    )
      throw Error(usage);
    for (let seq = start; seq <= end; seq++) result.push({ seq, first, last });
  }
  return result;
}

export function selectNotes(
  prior: FocusNote[] | undefined,
  selection: Selection,
  load: (seq: number) => string | undefined,
): FocusNote[] {
  const notes = [...(prior ?? [])];
  const exclude = new Set(
    fragments(selection.exclude, false).map((x) => x.seq),
  );
  const cache = new Map<number, string[]>();
  const source = (seq: number) => {
    let rows = cache.get(seq);
    if (!rows) {
      const text = load(seq);
      if (!text)
        throw Error("Unknown or protected source. Use /compact --sources");
      rows = text.split(/\r\n?|\n/);
      cache.set(seq, rows);
    }
    return rows;
  };
  for (const seq of exclude) source(seq);
  for (const { seq, first, last } of fragments(selection.keep, true)) {
    if (exclude.has(seq)) continue;
    const rows = source(seq);
    const end = last ?? rows.length;
    if (end > rows.length) throw Error("Line outside selected observation");
    const text = rows.slice(first - 1, end).join("\n");
    if (!text.trim()) throw Error("Empty focus note");
    if (
      !notes.some((n) => n.seq === seq && n.first === first && n.last === end)
    )
      notes.push({ seq, first, last: end, text });
  }
  const selected = notes
    .filter((n) => !exclude.has(n.seq))
    .sort((a, b) => a.seq - b.seq || a.first - b.first);
  if (
    selected.length > limit ||
    Buffer.byteLength(JSON.stringify(selected)) > 16384
  )
    throw Error("Select at most 64 fragments and 16 KiB of focus notes");
  return selected;
}
