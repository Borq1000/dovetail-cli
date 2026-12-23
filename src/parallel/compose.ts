import { diffLines } from "diff";

export interface Change {
  path: string;
  move?: true;
  rename?: string;
  before: string | null;
  after: string | null;
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

// Keep exact offsets into the original text, including BOM, CR and final LF.
// Adjacent removed/added parts of the diff form a single replacement.
function edits({ before, after, move, rename }: Change): Edit[] | null {
  if (move || rename || before === null || after === null) return null;
  const parts = diffLines(before, after, { maxEditLength: 2000, timeout: 100 });
  if (!parts) return null;
  const result: Edit[] = [];
  let offset = 0;
  let edit: Edit | undefined;
  for (const part of parts) {
    if (!part.added && !part.removed) {
      edit = undefined;
    } else {
      if (!edit) {
        edit = { start: offset, end: offset, text: "" };
        result.push(edit);
      }
      if (part.added) edit.text += part.value;
      else edit.end += part.value.length;
    }
    if (!part.added) offset += part.value.length;
  }
  // A repeated line can let an insertion/deletion slide to another position.
  // The chosen alignment could hide an overlap with the other author.
  for (const { start, end, text } of result) {
    if (start !== end && text) continue;
    const block = text || before.slice(start, end);
    const first = block.slice(0, block.indexOf("\n") + 1 || block.length);
    const last = block.slice(0, -1).lastIndexOf("\n") + 1;
    const preceding =
      start === 0
        ? ""
        : before.slice(before.slice(0, start - 1).lastIndexOf("\n") + 1, start);
    if (preceding === block.slice(last) || before.startsWith(first, end))
      return null;
  }
  return result;
}

// Use the same plan for preview, interactive retry and enforcement. Cache
// bounded diff failures too, so no later selection can relax the preview.
export function composer() {
  const cache = new WeakMap<Change, Edit[] | null>();
  function combine(versions: Change[]): Change | undefined {
    const first = versions[0];
    if (versions.some((c) => c.before !== first.before)) return;
    if (
      versions.every(
        (c) => c.after === first.after && c.rename === first.rename,
      )
    )
      return versions.find((c) => c.move) ?? first;
    if (first.before === null) return;
    const all: Edit[] = [];
    for (const version of versions) {
      if (!cache.has(version)) cache.set(version, edits(version));
      const patch = cache.get(version);
      if (!patch) return;
      all.push(...patch);
    }
    all.sort((a, b) => a.start - b.start || a.end - b.end);
    const chunks: string[] = [];
    let previous: Edit | undefined;
    for (const edit of all) {
      if (previous) {
        if (
          previous.start === edit.start &&
          previous.end === edit.end &&
          previous.text === edit.text
        )
          continue;
        // A shared insertion point or an insertion touching a replacement
        // requires a choice. Adjacent whole-line replacements are disjoint.
        if (
          previous.end > edit.start ||
          (previous.end === edit.start &&
            (previous.start === previous.end || edit.start === edit.end))
        )
          return;
      }
      chunks.push(
        first.before.slice(previous?.end ?? 0, edit.start),
        edit.text,
      );
      previous = edit;
    }
    chunks.push(first.before.slice(previous?.end ?? 0));
    return { ...first, after: chunks.join("") };
  }
  return (selected: Change[][]) => {
    const groups = new Map<string, Change[]>();
    for (const changes of selected)
      for (const change of changes) {
        const group = groups.get(change.path) ?? [];
        group.push(change);
        groups.set(change.path, group);
      }
    const conflicts: string[] = [],
      combined: string[] = [],
      changes: Change[] = [];
    for (const [path, versions] of groups) {
      const change = combine(versions);
      if (!change) conflicts.push(path);
      else {
        changes.push(change);
        if (versions.some((c) => c.after !== change.after)) combined.push(path);
      }
    }
    return { changes, conflicts, combined };
  };
}
