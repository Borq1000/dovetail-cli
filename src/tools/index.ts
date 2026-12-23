import fs from "node:fs";
import {
  checkChanges,
  FileDenied,
  type FileRules,
} from "../security/file-rules.js";
import { parsePatch, applyPatch, type StructuredPatch } from "diff";
import { parseFileDiff, applyFileDiff, type FileDiff } from "./file-diff.js";
import { basename, dirname } from "node:path";
import { Worker } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import { scan } from "./scan.js";
import { Ajv } from "ajv";
import { redact, safePath, readChecked } from "../security/path.js";
import {
  fileTools,
  projectQueries,
  type Args,
  type Prepared,
} from "./schema.js";
import {
  normalize,
  objectIdentity,
  directoryVersion,
  current,
  Journal,
  sha,
  preview,
  MAX,
  type Change,
  type Version,
  type Recovery,
} from "./files.js";
import { git } from "./git.js";
import { prepareTree } from "./trees.js";
export { fileTools };
export type { Prepared };

const ajv = new Ajv({ strict: true });
const validators = new Map(
  fileTools.map((t) => [
    t.name,
    { effect: t.effect, validate: ajv.compile(t.parameters) },
  ]),
);
function check(name: string, a: Args, effect: string) {
  const v = validators.get(name);
  if (!v || v.effect !== effect || !v.validate(a))
    throw Error(
      "Invalid tool or arguments: " +
        name +
        " " +
        ajv.errorsText(v?.validate.errors),
    );
}
const key = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
// An absent destination has no identity. Bind the nearest existing parent
// too, so replacing a directory cannot redirect an approved creation.
function targetIdentity(root: string, path: string) {
  const file = objectIdentity(root, path);
  let parent = dirname(safePath(root, path, true));
  while (!fs.lstatSync(parent, { throwIfNoEntry: false })) {
    if (parent === dirname(parent)) throw Error("Conflict: missing parent");
    parent = dirname(parent);
  }
  return JSON.stringify([file, parent, objectIdentity(root, parent)]);
}

function requestedEdits(name: string, args: Args): Args[] {
  if (name === "apply_patch") return args.changes as Args[];
  if (name === "apply_file_diff")
    return parseFileDiff(String(args.patch)).map((diff) => ({ path: diff.path, diff }));
  if (name !== "apply_unified_diff") return [args];
  return parsePatch(String(args.patch)).map((patch) => {
    const path = patch.oldFileName?.replace(/^a\//, "");
    if (
      !path ||
      path !== patch.newFileName?.replace(/^b\//, "") ||
      patch.isCreate ||
      patch.isDelete ||
      patch.isRename ||
      patch.isCopy ||
      patch.isBinary ||
      path === "/dev/null" ||
      !patch.hunks.length
    )
      throw Error(
        "Only modifications of existing files with identical paths are supported",
      );
    return { path, patch };
  });
}

function describeFileChange({ path, move, before, after }: Change) {
  const file = JSON.stringify(path);
  if (move) return (before ? "Move from " : "Move to ") + file;
  if (!after) return "Delete " + file;
  return (before ? "Edit " : "Create ") + file;
}

const limit = 32000;
const cap = (s: string) =>
  s.length > limit ? s.slice(0, limit) + "\n… truncated" : s;

type Range = { from: number; to: number; first: number; last: number };

// Translate the rendered, LF-normalized slice back to exact offsets in the
// source. Redacted lines break a range. A multiline redaction destroys the
// correspondence, in which case a smaller read is required.
function visibleRanges(
  text: string,
  clean: string,
  start: number,
  end: number,
) {
  const ranges: Range[] = [];
  const visible = clean.split("\n");
  const bom = Number(text.startsWith("\uFEFF"));
  let from = bom;
  for (let line = 1; line <= end; line++) {
    const lf = text.indexOf("\n", from);
    const stop = lf === -1 ? text.length : lf;
    const body = lf !== -1 && text[lf - 1] === "\r" ? stop - 1 : stop;
    const next = lf === -1 ? text.length : lf + 1;
    if (line >= start && text.slice(from, body) === visible[line - start]) {
      const to =
        line < end || (next === text.length && clean.endsWith("\n"))
          ? next
          : body;
      const prev = ranges.at(-1);
      if (prev && prev.to === from) {
        prev.to = to;
        prev.last = line;
      } else ranges.push({ from, to, first: line, last: line });
    }
    from = next;
  }
  return visible.length ===
    end - start + 1 + Number(text.endsWith("\n") && from === text.length)
    ? ranges
    : [];
}

type ModelRead = {
  callId: string;
  clean: (text: string) => string;
  untrustedRules?: string;
};

// Do not split oversized inputs into millions of line strings. A final LF
// terminates the last physical line, it does not introduce another line.
function lineWindow(text: string, start: number, end: number) {
  if (end < start) throw Error("Invalid range");
  let from = 0;
  for (let line = 1; line < start; line++) {
    const lf = text.indexOf("\n", from);
    if (lf < 0 || lf + 1 === text.length) throw Error("Invalid range");
    from = lf + 1;
  }
  let cursor = from;
  for (let line = start; ; line++) {
    const lf = text.indexOf("\n", cursor);
    const last = lf < 0 || lf + 1 === text.length;
    if (last || line === end)
      return {
        content: text.slice(from, last ? text.length : lf),
        end: line,
        full: start === 1 && last,
      };
    cursor = lf + 1;
  }
}

function newlineCount(text: string) {
  let count = 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1))
    count++;
  return count;
}

// read_file normalizes its content, while write_file accepts exact text.
// Preserve the formatting information needed to reconstruct a UTF-8 file.
function sourceFormat(text: string) {
  return {
    bom: text.startsWith("\uFEFF") || undefined,
    lineEndings: text.includes("\r\n")
      ? /(?<!\r)\n/.test(text) ? "mixed" : "crlf"
      : undefined,
  };
}

function readWindow(
  input: string,
  start: number,
  end: number,
  filter: (s: string) => string,
) {
  const source = input.replace(/^\uFEFF/, "");
  const text = source.replace(/\r\n/g, "\n");
  const window = lineWindow(text, start, end);
  // Filtering just the slice could expose a private-key body, or a value
  // whose assignment is on the previous line. Mask before choosing lines.
  const filtered =
    source === text
      ? filter(text)
      : filter(filter(source).replace(/\r\n/g, "\n"));
  const clean =
    filtered === text
      ? window.content
      : window.full
        ? filtered
        : newlineCount(filtered) === newlineCount(text) &&
            filtered.endsWith("\n") === text.endsWith("\n")
          ? lineWindow(filtered, start, end).content
          : "[redacted]";
  return {
    end: window.end,
    clean,
    full: window.full && clean === window.content,
    truncated: window.content.length > limit || clean.length > limit,
  };
}

export class FileTools {
  private journal: Journal;
  private spans = new Map<
    string,
    {
      hash: string;
      ranges: Range[];
      callId: string;
      digest: string;
      identity?: string;
      full: boolean;
      visible: boolean;
    }
  >();
  // Local callers (journals, tests, direct user commands) can carry forward
  // a complete known version. They must never authorize edits by the model.
  private local = new Map<
    string,
    { hash: string; ranges: Range[]; full: boolean }
  >();
  private versions = new Map<
    string,
    (NonNullable<Version> & { identity?: string }) | null
  >();
  constructor(
    readonly root: string,
    stateDir: string,
    sessionId: string,
    private readonly fileRules: () => FileRules = () => undefined,
    private readonly gitBoundaries: () => readonly string[] = () => [],
  ) {
    this.journal = new Journal(root, stateDir, sessionId, fileRules);
  }
  read(name: string, args: Args, model?: ModelRead): string {
    check(name, args, "read");
    if (name.startsWith("git_"))
      return cap(git(this.root, name, args, this.gitBoundaries()));
    const path = normalize(this.root, String(args.path || "."));
    if (name === "read_file") {
      const absolute = safePath(this.root, path);
      const size = fs.lstatSync(absolute, { throwIfNoEntry: false })?.size;
      const filter = model?.clean ?? redact;
      const start = Number(args.start ?? 1);
      const requestedEnd = Number(args.end ?? Infinity);
      if (
        size &&
        size > MAX &&
        args.start !== undefined &&
        args.end !== undefined
      ) {
        // Large inputs are read-only and never issue an edit witness.
        this.versions.delete(key(path));
        this.local.delete(key(path));
        this.spans.delete(key(path));
        if (requestedEnd < start || requestedEnd - start > 2000)
          throw Error("Read up to 2001 consecutive lines");
        const buffer = readChecked(absolute, 16 * MAX);
        if (buffer.includes(0)) throw Error("Binary file");
        const text = new TextDecoder("utf8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(buffer);
        const { end, clean, truncated } = readWindow(
          text,
          start,
          requestedEnd,
          filter,
        );
        return filter(
          JSON.stringify({
            path: filter(path),
            hash: sha(buffer),
            ...sourceFormat(text),
            start,
            end,
            content: cap(clean),
            truncated,
            readOnly: true,
            bytes: buffer.length,
            untrustedRules: model?.untrustedRules || undefined,
          }),
        );
      }
      const identity = objectIdentity(this.root, path);
      const { text, version } = current(this.root, path);
      if (!version) throw Error("File not found");
      if (!identity || identity !== objectIdentity(this.root, path))
        throw Error("Conflict: file changed during read");
      const { end, clean, full, truncated } = readWindow(
        text,
        start,
        requestedEnd,
        filter,
      );
      const result = JSON.stringify({
        path: filter(path),
        hash: version.hash,
        ...sourceFormat(text),
        start,
        end,
        content: cap(clean),
        truncated,
        untrustedRules: model?.untrustedRules || undefined,
      });
      this.versions.set(key(path), { ...version, identity });
      if (!model) {
        if (!truncated)
          this.local.set(key(path), {
            hash: version.hash,
            ranges: visibleRanges(text, clean, start, end),
            full,
          });
        else this.local.delete(key(path));
        return result;
      }
      this.local.delete(key(path));
      this.spans.delete(key(path));
      const filtered = model.clean(result);
      if (!truncated && filtered === result) {
        this.spans.set(key(path), {
          hash: version.hash,
          identity,
          full,
          ranges: visibleRanges(text, clean, start, end),
          callId: model.callId,
          digest: sha(result),
          visible: false,
        });
      }
      return filtered;
    }
    if (
      name === "grep" ||
      [
        "definition",
        "code_search",
        "semantic_search",
        "read_document",
      ].includes(name)
    )
      throw Error("Use asynchronous search");
    return scan(this.root, name, args);
  }
  // The core can clip an encoded result or fold it to a short excerpt. Only
  // authorize the exact observation still present in the outbound request.
  confirmReads(messages: { role: string; callId?: string; content: string }[]) {
    if (!this.spans.size) return;
    const results = new Map<string, string>();
    for (const message of messages)
      if (message.role === "tool" && message.callId)
        results.set(message.callId, message.content);
    for (const [path, span] of this.spans) {
      const text = results.get(span.callId);
      if (text) {
        try {
          const value = JSON.parse(text);
          if (
            value?.untrusted === true &&
            value.ok === true &&
            !value.folded &&
            typeof value.content === "string" &&
            sha(value.content) === span.digest
          ) {
            span.visible = true;
            continue;
          }
        } catch {
          // An unreadable envelope cannot prove visibility.
        }
      }
      this.spans.delete(path);
    }
  }
  search(
    name: string,
    args: Args,
    signal: AbortSignal,
    authorize: () => boolean = () => !signal.aborted,
  ): Promise<string> {
    if (name !== "complete") check(name, args, "read");
    if (Object.hasOwn(projectQueries, name)) {
      const kind = projectQueries[name as keyof typeof projectQueries];
      const entry = "../intelligence/index.js";
      return import(entry).then(({ queryProject }) => {
        signal.throwIfAborted();
        if (!authorize()) throw Error("Read revoked");
        return queryProject(this.root, kind, String(args.query ?? ""), {
          path: args.path,
          line: args.line,
          column: args.column,
          sheet: args.sheet,
          range: args.range,
          member: args.member,
          signal,
          authorize,
        });
      });
    }
    if (
      ![
        "list_files",
        "grep",
        "glob",
        "symbols",
        "search_text",
        "references",
        "complete",
      ].includes(name)
    )
      throw Error("Unknown search tool");
    return new Promise<string>((resolve, reject) => {
      signal.throwIfAborted();
      const worker = new Worker(new URL("./worker.js", import.meta.url), {
        workerData: { root: this.root, name, args },
        resourceLimits: { maxOldGenerationSizeMb: 128 },
      });
      const stop = () => {
        void worker.terminate();
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        void worker.terminate();
        reject(Error("Search timeout"));
      }, 4500);
      signal.addEventListener("abort", stop, { once: true });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        if (code) reject(Error("Search worker stopped"));
      });
    });
  }
  private completion?: AbortController;
  async complete(query: string) {
    this.completion?.abort();
    const { signal } = (this.completion = new AbortController());
    try {
      await delay(65, undefined, { signal });
      return (
        await this.search("complete", { query: query.slice(0, 512) }, signal)
      )
        .split("\n")
        .filter(Boolean);
    } catch (error) {
      if (signal.aborted) return [];
      throw error;
    }
  }
  // The source is checked locally. Only the destination is a mutation in the
  // journal, so undo cannot touch a later change to the original.
  private prepareCopy(
    args: Args,
    forModel: boolean,
    clean: (s: string) => string,
  ) {
    const path = normalize(this.root, String(args.path));
    const to = normalize(this.root, String(args.to), true);
    if (key(to) === key(path) || current(this.root, to).version)
      throw Error("Destination exists");
    const observed = this.versions.get(key(path));
    const identity = targetIdentity(this.root, path);
    const { text, version } = current(this.root, path);
    if (
      !version ||
      (args.hash !== undefined && args.hash !== version.hash) ||
      (observed &&
        (observed.hash !== version.hash ||
          observed.mode !== version.mode ||
          (observed.identity &&
            observed.identity !== objectIdentity(this.root, path))))
    )
      throw Error("Conflict: copy source changed");
    const normalized = text.replace(/\r\n/g, "\n");
    const redacted = () =>
      clean(normalized) !== normalized ||
      (normalized !== text && clean(text).replace(/\r\n/g, "\n") !== normalized);
    if (redacted()) throw Error("Cannot copy redacted text");
    return this.prepared(
      "copy_file",
      new Map([[key(to), { path: to, before: null, after: version }]]),
      new Map([[version.hash, text]]),
      !forModel,
      () => {
        const now = current(this.root, path).version;
        if (
          now?.hash !== version.hash ||
          now.mode !== version.mode ||
          identity !== targetIdentity(this.root, path) ||
          redacted()
        )
          throw Error("Conflict: copy source changed");
      },
    );
  }
  prepare(
    name: string,
    args: Args,
    forModel = false,
    clean: (s: string) => string = redact,
  ): Prepared {
    check(name, args, "write");
    if (name === "copy_file") return this.prepareCopy(args, forModel, clean);
    const blobs = new Map<string, string>();
    const changes = new Map<string, Change>();
    const allowed = new Map<string, Range[]>();
    const remember = (text: string, mode: number) => {
      if (
        Buffer.byteLength(text) > MAX ||
        text.includes("\0") ||
        Buffer.from(text).toString() !== text
      )
        throw Error("Invalid UTF-8 text or excessive size");
      const hash = sha(text);
      blobs.set(hash, text);
      return { hash, mode };
    };
    const edits = requestedEdits(name, args);
    if (!edits.length || edits.length > 50) throw Error("Expected 1–50 edits");
    for (const arg of edits) {
      const path = normalize(this.root, String(arg.path), true);
      if (name === "create_directory" || name === "remove_directory") {
        const dir = safePath(this.root, path, true);
        const info = fs.lstatSync(dir, { throwIfNoEntry: false });
        const creating = name === "create_directory";
        if (
          creating
            ? !!info
            : !info?.isDirectory() || fs.readdirSync(dir).length !== 0
        )
          throw Error(
            "Expected an unused path to create or an empty directory to remove",
          );
        changes.set(key(path), {
          path,
          before: creating ? null : directoryVersion,
          after: creating ? directoryVersion : null,
        });
        continue;
      }
      const { text, version } = current(this.root, path);
      const id = key(path);
      const prior = changes.get(id);
      const fileDiff =
        name === "apply_file_diff" ? (arg.diff as FileDiff) : undefined;
      if (fileDiff && prior) throw Error("Duplicate file patch");
      if (name === "create_file" || fileDiff?.operation === "create") {
        if (version) throw Error("Destination exists");
        changes.set(id, {
          path,
          before: null,
          after: remember(
            fileDiff ? applyFileDiff("", fileDiff) : String(arg.content),
            process.platform === "win32" ? 0o666 : 0o600,
          ),
        });
        continue;
      }
      const observed = this.versions.get(id);
      if (
        !version ||
        version.hash !== (arg.hash ?? observed?.hash) ||
        (observed && version.mode !== observed.mode)
      )
        throw Error("Conflict: read_file required on current version");
      const local =
        !forModel && name !== "replace_lines" ? this.local.get(id) : undefined;
      const span = this.spans.get(id);
      const identity = forModel && span ? span.identity : observed?.identity;
      if (identity && identity !== objectIdentity(this.root, path))
        throw Error("Conflict: observed file replaced");
      let ranges = allowed.get(id);
      if (!ranges) {
        ranges =
          local?.hash === version.hash
            ? local.ranges.map((r) => ({ ...r }))
            : span?.visible && span.hash === version.hash
              ? span.ranges.map((r) => ({ ...r }))
              : [];
        allowed.set(id, ranges);
      }
      const requireVisible = (ok: boolean) => {
        if (!ok)
          throw Error(
            "Read a smaller, complete unredacted range in a previous turn before editing",
          );
      };
      if (
        [
          "move_file",
          "delete_file",
          "write_file",
          "apply_unified_diff",
          "apply_file_diff",
        ].includes(name)
      )
        requireVisible(
          !!(local ?? span)?.full &&
            ranges.some((r) => r.first === 1 && r.to === text.length),
        );
      blobs.set(version.hash, text);
      if (name === "move_file") {
        const to = normalize(this.root, String(arg.to), true);
        if (process.platform === "win32" && to === path) {
          const renamed =
            (dirname(path) === "."
              ? ""
              : dirname(path).replaceAll("\\", "/") + "/") +
            basename(String(arg.to));
          if (renamed !== path && key(renamed) === id) {
            changes.set(id, {
              path,
              rename: renamed,
              before: version,
              after: version,
            });
            continue;
          }
        }
        if (key(to) === id || current(this.root, to).version)
          throw Error("Destination exists");
        changes.set(key(to), { path: to, before: null, after: version });
      }
      let after: Version = null;
      if (fileDiff) {
        const updated = applyFileDiff(text, fileDiff);
        if (fileDiff.operation === "move") {
          const to = normalize(this.root, fileDiff.to!, true);
          if (
            key(to) === id ||
            changes.has(key(to)) ||
            current(this.root, to).version
          )
            throw Error("Duplicate or occupied move destination");
          changes.set(key(to), {
            path: to,
            before: null,
            after: remember(updated, version.mode),
            move: true,
          });
          changes.set(id, { path, before: version, after: null, move: true });
          continue;
        }
        if (fileDiff.operation === "edit") {
          if (updated === text) throw Error("File section has no effect");
          after = remember(updated, version.mode);
        }
      } else if (name === "write_file") {
        after = remember(String(arg.content), version.mode);
      } else if (name === "apply_unified_diff") {
        if (prior) throw Error("Duplicate file patch");
        const patch = arg.patch as StructuredPatch;
        const lines = text.split(/\r?\n/);
        let last = 0,
          delta = 0;
        for (const h of patch.hunks) {
          const from = h.oldStart - 1;
          if (
            from < last ||
            from > lines.length ||
            h.newStart !== h.oldStart + delta
          )
            throw Error("Unordered or shifted hunk");
          const before = h.lines
            .filter((l) => l[0] === " " || l[0] === "-")
            .map((l) => l.slice(1).replace(/\r$/, ""));
          if (
            before.length !== h.oldLines ||
            before.some((line, i) => line !== lines[from + i])
          )
            throw Error(
              "Conflict: expected exact unified hunk position and content",
            );
          last = from + before.length;
          delta += h.newLines - h.oldLines;
        }
        const updated = applyPatch(text, patch, { fuzzFactor: 0 });
        if (updated === false) throw Error("Unified diff rejected");
        after = remember(updated, version.mode);
      } else if (name === "replace_lines") {
        const start = Number(arg.start),
          end = Number(arg.end);
        requireVisible(
          end >= start && ranges.some((r) => start >= r.first && end <= r.last),
        );
        const eol = text.includes("\r\n") ? "\r\n" : "\n";
        const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
        const lines = text.slice(bom.length).split("\n");
        const replacement = String(arg.content)
          .replace(/\r?\n$/, "")
          .replace(/\r?\n/g, eol);
        if (
          !replacement.trim() ||
          (end === lines.length && lines.at(-1) === "")
        )
          throw Error("Select nonempty lines, excluding the terminal newline");
        const terminator = lines[end - 1].endsWith("\r") ? "\r" : "";
        lines.splice(start - 1, end - start + 1, replacement + terminator);
        after = remember(bom + lines.join("\n"), version.mode);
      } else if (name === "replace_text" || name === "apply_patch") {
        const base = prior?.after ? blobs.get(prior.after.hash)! : text;
        const eol = base.includes("\r\n") ? "\r\n" : "\n";
        const old = String(arg.old).replace(/\r?\n/g, eol);
        const replacement = String(arg.new).replace(/\r?\n/g, eol);
        const pos = base.indexOf(old);
        requireVisible(
          ranges.some((r) => pos >= r.from && pos + old.length <= r.to),
        );
        if (pos < 0 || base.lastIndexOf(old) !== pos)
          throw Error("Expected exactly one match");
        // Later replacements are expressed against this intermediate text.
        // Shift only known ranges, never widen permission into omitted text.
        const delta = replacement.length - old.length;
        for (const range of ranges) {
          if (range.from > pos) range.from += delta;
          if (range.to > pos) range.to += delta;
        }
        after = remember(
          base.slice(0, pos) + replacement + base.slice(pos + old.length),
          version.mode,
        );
      }
      changes.set(id, { path, before: version, after });
    }
    if (name === "apply_file_diff") {
      if (changes.size > 50) throw Error("Expected at most 50 paths");
      for (const path of changes.keys()) {
        for (
          let parent = dirname(path);
          parent !== ".";
          parent = dirname(parent)
        )
          if (changes.has(parent))
            throw Error("Overlapping file and directory paths");
      }
      // Some producers encode an exact rename as a delete/add pair.
      // Splitting the headers must not sidestep either move permission.
      for (const removed of changes.values()) {
        if (removed.after || removed.move) continue;
        for (const created of changes.values()) {
          if (!created.before && created.after?.hash === removed.before?.hash)
            removed.move = created.move = true;
        }
      }
    }
    return this.prepared(
      name,
      changes,
      blobs,
      !forModel &&
        [...changes.values()].every(
          (c) =>
            !c.before ||
            (this.local.get(key(c.path))?.full &&
              this.local.get(key(c.path))?.hash === c.before.hash),
        ),
    );
  }
  gitSummary() {
    return git(this.root, "summary", {}, this.gitBoundaries());
  }
  movePaths() {
    return this.journal.movePaths();
  }
  prepareMerge(
    input: {
      path: string;
      before: string | null;
      after: string | null;
      move?: true;
      rename?: string;
    }[],
  ): Prepared {
    if (!Array.isArray(input) || input.length > 50)
      throw Error("Invalid merge size");
    const blobs = new Map<string, string>();
    const changes = new Map<string, Change>();
    const remember = (text: string, mode: number) => {
      if (
        Buffer.byteLength(text) > MAX ||
        text.includes("\0") ||
        Buffer.from(text).toString() !== text
      )
        throw Error("Invalid UTF-8 text or excessive size");
      const hash = sha(text);
      blobs.set(hash, text);
      return { hash, mode };
    };

    for (const entry of input) {
      const path = normalize(this.root, entry.path, true);
      if (changes.has(key(path))) throw Error("Duplicate merge path");
      const { text, version } = current(this.root, path);
      if ((version ? text : null) !== entry.before)
        throw Error("Conflict: stale merge " + path);
      if (version) blobs.set(version.hash, text);
      if (entry.rename !== undefined) {
        const rename = entry.rename;
        if (
          process.platform !== "win32" || !version || !entry.move ||
          entry.before !== entry.after || path !== entry.path || path === rename ||
          dirname(path) !== dirname(rename) || key(path) !== key(rename) ||
          normalize(this.root, rename, true) !== path
        ) throw Error("Invalid merge rename");
        changes.set(key(path),{path,rename,before:version,after:version,move:true});
        continue;
      }
      const after =
        entry.after === null
          ? null
          : remember(
              entry.after,
              version?.mode ?? (process.platform === "win32" ? 0o666 : 0o600),
            );
      changes.set(key(path), {
        path,
        before: version,
        after,
        ...(entry.move && { move: true }),
      });
    }
    return this.prepared("merge", changes, blobs);
  }
  private prepared(
    name: string,
    changes: Map<string, Change>,
    blobs: Map<string, string>,
    local = false,
    verifySource?: () => void,
  ): Prepared {
    const patch = [...changes.values()].filter(
      (c) => c.rename || c.before?.hash !== c.after?.hash,
    );
    if (!patch.length) throw Error("Patch has no effect");
    const rules = this.fileRules();
    const move = name === "move_file";
    const askOnce = checkChanges(this.root, rules, patch, move);
    const identities = patch.map((c) => targetIdentity(this.root, c.path));
    const paths = patch.flatMap((c) =>
      c.rename ? [c.path, c.rename] : [c.path],
    );
    let diff = patch
      .map((c) =>
        c.before?.directory || c.after?.directory
          ? (c.after ? "Create directory " : "Remove empty directory ") + c.path
          : c.rename
            ? "Rename " + c.path + " → " + c.rename + "\n"
            : preview(
                c.path,
                c.before ? blobs.get(c.before.hash)! : null,
                c.after ? blobs.get(c.after.hash)! : null,
              ),
      )
      .join("");
    if (name === "apply_file_diff")
      diff = patch.map(describeFileChange).join("\n") + "\n" + diff;
    if (diff.length > 120000) throw Error("Split oversized diff for review");
    const verify = () => {
      const active = this.fileRules();
      if (
        JSON.stringify(rules) !== JSON.stringify(active) ||
        askOnce !== checkChanges(this.root, active, patch, move)
      )
        throw new FileDenied();
      if (
        patch.some((c, i) => identities[i] !== targetIdentity(this.root, c.path))
      )
        throw Error("Conflict: object changed after preview");
      verifySource?.();
    };
    return {
      diff,
      askOnce,
      binding: sha(JSON.stringify(patch)),
      paths,
      protected:
        name === "merge" ||
        name === "apply_file_diff" ||
        ["delete_file", "write_file", "remove_directory", "copy_file"].includes(
          name,
        ) ||
        name === "move_file" ||
        patch.length > 1 ||
        diff.split("\n").length > 250,
      apply: () => {
        const result = this.journal.commit(
          "edit",
          patch,
          blobs,
          undefined,
          move,
          verify,
        );
        for (const c of patch) {
          const id = key(c.path);
          this.versions.set(id, c.after);
          this.spans.delete(id);
          if (local && c.after && !c.after.directory)
            this.local.set(id, {
              hash: c.after.hash,
              full: true,
              ranges: [
                {
                  from: 0,
                  to: blobs.get(c.after.hash)!.length,
                  first: 1,
                  last: Infinity,
                },
              ],
            });
          else this.local.delete(id);
        }
        return result;
      },
    };
  }
  prepareTree(
    argv: readonly string[],
    guard: () => void,
    clean: (s: string) => string = redact,
  ): Prepared {
    const plan = prepareTree(this.journal, argv, this.fileRules, guard, clean);
    return {
      ...plan,
      apply: () => {
        const result = plan.apply();
        for (const path of plan.paths) {
          this.spans.delete(key(path));
          this.local.delete(key(path));
          this.versions.delete(key(path));
        }
        return result;
      },
    };
  }
  undo() {
    return this.journal.commit("undo");
  }
  redo() {
    return this.journal.commit("redo");
  }
  previewHistory(kind: "undo" | "redo") {
    return this.prepareHistory(kind).diff;
  }
  prepareHistory(kind: "undo" | "redo", guard?: () => void) {
    return this.journal.prepareHistory(kind, guard);
  }
  checkpoint() {
    return this.journal.checkpoint();
  }
  checkpoints() {
    return this.journal.checkpoints();
  }
  restoreCheckpoint(id: string, guard?: () => void): Prepared {
    const planned = this.journal.restoreCheckpoint(id, guard);
    return {
      ...planned,
      apply: () => {
        const result = planned.apply();
        this.versions.clear();
        return result;
      },
    };
  }
  inspectRecovery() {
    return this.journal.inspectRecovery();
  }
  hasPending() {
    return !!this.journal.history().pending;
  }
  recover(expected?: Recovery, guard?: () => void) {
    const report = this.journal.recover(expected, guard);
    this.versions.clear();
    return report;
  }
  // Only for the interactive review action. Prefer this session's exact
  // transactions, then the explicit working-tree scope if Git is available.
  reviewDiff(path?: string) {
    const diff = this.diff(path);
    if (diff) return diff;
    // An empty review means a successful Git read with no visible changes.
    // Preserve sanitized transport, scope and output errors for the operator.
    return this.read("git_diff", path ? { path } : {});
  }
  async impact(options: {
    bindImpact?: (verify: () => void) => void;
    status?: string;
    paths?: string[];
    review?: boolean;
    scope?: string;
    bytes: number;
    signal: AbortSignal;
    authorize: () => boolean;
  }) {
    const { signal, authorize, bytes } = options;
    signal.throwIfAborted();
    if (!authorize()) throw Error("Read revoked");
    if (bytes < 128) return "";
    const scope = options.scope
      ? normalize(this.root, options.scope)
      : undefined;
    const paths = new Set<string>();
    let omitted = false;
    const add = (path: string) => {
      if (paths.size >= 64) {
        omitted = true;
        return;
      }
      if (
        scope &&
        scope !== "." &&
        path !== scope &&
        !path.startsWith(scope + "/")
      )
        return;
      try {
        paths.add(normalize(this.root, path));
      } catch {
        omitted = true;
      }
    };
    for (const path of options.paths ?? []) add(path);
    if (options.review) {
      const h = this.journal.history();
      for (const tx of [
        ...(h.inherited ?? []),
        ...h.done,
        ...(h.pending ? [h.pending.tx] : []),
      ].reverse()) {
        for (const entry of tx.changes) {
          add(entry.path);
          if (entry.rename) add(entry.rename);
        }
      }
    }
    if (!paths.size || !options.review) {
      for (const row of (options.status ?? "").split("\n")) {
        if (/^[ MADRCU?!]{2} ./.test(row)) add(row.slice(3));
        else if (row) omitted = true;
      }
    }
    if (!paths.size) return "";
    const { queryProject } = await import("../intelligence/index.js");
    const prefix = omitted ? "Partial input scope.\n" : "";
    const text = await queryProject(this.root, "impact", "", {
      bindImpact: options.bindImpact,
      paths: [...paths],
      bytes: Math.max(0, bytes - Buffer.byteLength(JSON.stringify(prefix))),
      signal,
      authorize,
    });
    if (!authorize()) throw Error("Read revoked");
    return text ? prefix + text : "";
  }
  diff(path?: string) {
    const changes = this.journal.diff(
      path ? normalize(this.root, path) : undefined,
    );
    return changes ? "Diff • session journal\n" + changes : "";
  }
}
