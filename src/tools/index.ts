import { basename, dirname } from "node:path";
import { Worker } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import { scan } from "./scan.js";
import { Ajv } from "ajv";
import { redact } from "../security/path.js";
import { fileTools, type Args, type Prepared } from "./schema.js";
import {
  normalize,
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
const limit = 32000;
const cap = (s: string) =>
  s.length > limit ? s.slice(0, limit) + "\n… truncated" : s;

type ModelRead = {
  callId: string;
  clean: (text: string) => string;
  untrustedRules?: string;
};

export class FileTools {
  private journal: Journal;
  private spans = new Map<
    string,
    {
      hash: string;
      start: number;
      end: number;
      callId: string;
      digest: string;
      visible: boolean;
    }
  >();
  private versions = new Map<string, Version>();
  constructor(
    readonly root: string,
    stateDir: string,
    sessionId: string,
  ) {
    this.journal = new Journal(root, stateDir, sessionId);
  }
  read(name: string, args: Args, model?: ModelRead): string {
    check(name, args, "read");
    if (name.startsWith("git_")) return cap(git(this.root, name, args));
    const path = normalize(this.root, String(args.path || "."));
    if (name === "read_file") {
      const { text, version } = current(this.root, path);
      if (!version) throw Error("File not found");
      this.versions.set(key(path), version);
      const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
      const terminalNewline = lines.length > 1 && lines.at(-1) === "";
      if (terminalNewline) lines.pop();
      const start = Number(args.start ?? 1),
        end = Math.min(Number(args.end ?? lines.length), lines.length);
      if (start > end) throw Error("Invalid range");
      const content =
        lines.slice(start - 1, end).join("\n") +
        (terminalNewline && end === lines.length ? "\n" : "");
      // Mask profile credentials before JSON escaping can change their spelling.
      const clean = model ? model.clean(content) : redact(content);
      const truncated = content.length > limit || clean.length > limit;
      const result = JSON.stringify({
        path: redact(path),
        hash: version.hash,
        start,
        end,
        content: cap(clean),
        truncated,
        untrustedRules: model?.untrustedRules || undefined,
      });
      if (!model) return result;
      this.spans.delete(key(path));
      const filtered = model.clean(result);
      if (!truncated && clean === content && filtered === result) {
        this.spans.set(key(path), {
          hash: version.hash,
          start,
          end,
          callId: model.callId,
          digest: sha(result),
          visible: false,
        });
      }
      return filtered;
    }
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
  search(name: string, args: Args, signal: AbortSignal) {
    if (name !== "complete") check(name, args, "read");
    if (
      ![
        "list_files",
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
  prepare(name: string, args: Args): Prepared {
    check(name, args, "write");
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
    for (const arg of name === "apply_patch"
      ? (args.changes as Args[])
      : [args]) {
      const path = normalize(this.root, String(arg.path), true);
      const { text, version } = current(this.root, path);
      const id = key(path);
      const prior = changes.get(id);
      if (name === "create_file") {
        if (version) throw Error("Destination exists");
        changes.set(id, {
          path,
          before: null,
          after: remember(
            String(arg.content),
            process.platform === "win32" ? 0o666 : 0o600,
          ),
        });
        continue;
      }
      if (
        !version ||
        version.hash !== (arg.hash ?? this.versions.get(id)?.hash)
      )
        throw Error("Conflict: read_file required on current version");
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
      if (name === "replace_lines") {
        const span = this.spans.get(id);
        const start = Number(arg.start),
          end = Number(arg.end);
        if (
          !span?.visible ||
          span.hash !== version.hash ||
          start < span.start ||
          end > span.end ||
          end < start
        )
          throw Error(
            "Read a smaller, complete unredacted range in a previous turn before replacing lines",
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
        if (pos < 0 || base.lastIndexOf(old) !== pos)
          throw Error("Expected exactly one match");
        after = remember(
          base.slice(0, pos) + replacement + base.slice(pos + old.length),
          version.mode,
        );
      }
      changes.set(id, { path, before: version, after });
    }
    return this.prepared(name, changes, blobs);
  }
  gitSummary() {
    return git(this.root, "summary", {});
  }
  prepareMerge(
    input: { path: string; before: string | null; after: string | null }[],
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
      const after =
        entry.after === null
          ? null
          : remember(
              entry.after,
              version?.mode ?? (process.platform === "win32" ? 0o666 : 0o600),
            );
      changes.set(key(path), { path, before: version, after });
    }
    return this.prepared("merge", changes, blobs);
  }
  private prepared(
    name: string,
    changes: Map<string, Change>,
    blobs: Map<string, string>,
  ): Prepared {
    const patch = [...changes.values()].filter(
      (c) => c.rename || c.before?.hash !== c.after?.hash,
    );
    if (!patch.length) throw Error("Patch has no effect");
    const paths = patch.flatMap((c) =>
      c.rename ? [c.path, c.rename] : [c.path],
    );
    const diff = patch
      .map((c) =>
        c.rename
          ? "Rename " + c.path + " → " + c.rename
          : preview(
              c.path,
              c.before ? blobs.get(c.before.hash)! : null,
              c.after ? blobs.get(c.after.hash)! : null,
            ),
      )
      .join("");
    if (diff.length > 120000) throw Error("Split oversized diff for review");
    return {
      diff,
      paths,
      protected:
        name === "merge" ||
        name === "delete_file" ||
        name === "move_file" ||
        patch.length > 1 ||
        diff.split("\n").length > 250,
      apply: () => {
        const result = this.journal.commit("edit", patch, blobs);
        for (const c of patch) this.versions.set(key(c.path), c.after);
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
    return this.journal.previewHistory(kind);
  }
  checkpoint() {
    return this.journal.checkpoint();
  }
  checkpoints() {
    return this.journal.checkpoints();
  }
  restoreCheckpoint(id: string): Prepared {
    const planned = this.journal.restoreCheckpoint(id);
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
  recover(expected?: Recovery) {
    const report = this.journal.recover(expected);
    this.versions.clear();
    return report;
  }
  diff(path?: string) {
    return this.journal.diff(path ? normalize(this.root, path) : undefined);
  }
}
