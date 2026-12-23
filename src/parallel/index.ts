import { execFileSync } from "node:child_process";
import { dirname, join, relative, isAbsolute, delimiter, sep } from "node:path";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { current, normalize, preview } from "../tools/files.js";
import { redact, sensitive, safePath } from "../security/path.js";

interface Result {
  paths: string[];
  checks: unknown[];
  code: number;
  answer: string;
  metrics?: unknown;
}
interface Change {
  path: string;
  before: string | null;
  after: string | null;
}
export interface Comparison {
  root: string;
  home: string;
  profiles: string[];
  signal: AbortSignal;
  run: (root: string, profile: string) => Promise<Result>;
  choose: (previews: string) => Promise<number | number[]>;
  apply: (changes: Change[]) => Promise<void>;
  verify: () => Promise<string>;
}
function gitRunner(root: string) {
  // Resolve once, before any project or worktree content can influence process lookup.
  const path = (process.env.PATH ?? "").split(delimiter).flatMap((dir) => {
    if (!isAbsolute(dir)) return [];
    try {
      const resolved = fs.realpathSync.native(dir);
      return outside(root, resolved) ? [resolved] : [];
    } catch {
      return [];
    }
  });
  const exe = path
    .map((dir) => join(dir, process.platform === "win32" ? "git.exe" : "git"))
    .flatMap((file) => {
      try {
        const resolved = fs.realpathSync.native(file);
        return outside(root, resolved) && fs.statSync(resolved).isFile()
          ? [resolved]
          : [];
      } catch {
        return [];
      }
    })[0];
  if (!exe) throw Error("No Git outside the workspace");
  return function git(cwd: string, ...args: string[]) {
    const env: NodeJS.ProcessEnv = {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_ALLOW_PROTOCOL: "",
      GIT_NO_LAZY_FETCH: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_PAGER: "cat",
      GIT_ATTR_NOSYSTEM: "1",
    };
    for (const key of ["SystemRoot", "TEMP", "TMP"])
      env[key] = process.env[key];
    try {
      env.PATH = path.join(delimiter);
      return execFileSync(
        exe,
        [
          "--no-pager",
          "--literal-pathspecs",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.autocrlf=false",
          "-c",
          "user.name=Dovetail",
          "-c",
          "user.email=local@localhost",
          ...args,
        ],
        {
          env,
          cwd,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
          encoding: "utf8",
          timeout: 15000,
          maxBuffer: 2 ** 21,
        },
      );
    } catch {
      throw Error(
        "Git snapshot unavailable. Use a single author or read-only review.",
      );
    }
  };
}
type Snapshot = Map<string, { mode: number; text: string }>;
function snapshot(
  root: string,
  signal: AbortSignal,
  git: ReturnType<typeof gitRunner>,
) {
  const paths = git(
    root,
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    ".",
  )
    .split("\0")
    .filter(Boolean);
  if (paths.length > 10000) throw Error("Snapshot limit exceeded");
  const base: Snapshot = new Map();
  let size = 0,
    omitted = 0;
  for (const path of paths) {
    signal.throwIfAborted();
    if (sensitive(path)) {
      omitted++;
      continue;
    }
    try {
      if (normalize(root, path) !== path) throw Error("Noncanonical path");
    } catch {
      omitted++;
      continue;
    }
    const { version, text } = current(root, path);
    if (!version) continue;
    size += Buffer.byteLength(text);
    if (size > 32 * 1024 * 1024) throw Error("Snapshot exceeds 32 MiB");
    base.set(path, { mode: version.mode, text });
  }
  return { base, omitted };
}
function populate(dir: string, base: Snapshot) {
  for (const [path, { mode, text }] of base) {
    const file = safePath(dir, path, true);
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode, flag: "wx" });
  }
}
function outside(root: string, path: string) {
  const rel = relative(root, path);
  return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel);
}
function validate(root: string, base: Snapshot, changes: Change[]) {
  for (const { path, before } of changes) {
    if (normalize(root, path, true) !== path) throw Error("Unsafe patch path");
    const { version, text } = current(root, path);
    if (
      (version ? text : null) !== before ||
      version?.mode !== base.get(path)?.mode
    )
      throw Error("Base changed: " + path);
  }
}

// Never attach workers to the user's object database, refs, index or hook configuration.
// The isolated repository contains only the permitted working bytes (including dirty files).
export async function compare(o: Comparison): Promise<string> {
  if (o.profiles.length < 1 || o.profiles.length > 3)
    throw Error("Select one to three workers");
  o.signal.throwIfAborted();
  const git = gitRunner(fs.realpathSync.native(o.root));
  const { base, omitted } = snapshot(o.root, o.signal, git);
  const temp = fs.realpathSync.native(tmpdir());
  if (!outside(o.root, temp) || !outside(o.home, temp))
    throw Error(
      "A private temporary directory outside the workspace and state folder is required",
    );
  const scratch = fs.mkdtempSync(join(temp, "dovetail-compare-"));
  try {
    const seed = join(scratch, "seed");
    fs.mkdirSync(seed);
    git(seed, "init", "--template=", "-q");
    fs.mkdirSync(join(seed, ".git", "info"), { recursive: true });
    fs.writeFileSync(
      join(seed, ".git", "info", "attributes"),
      "* -text -filter -ident -working-tree-encoding\n",
    );
    populate(seed, base);
    git(seed, "add", "-f", "--", ".");
    git(seed, "commit", "--allow-empty", "-q", "-m", "Comparison base");
    const trees = o.profiles.map((_, i) => {
      const tree = join(scratch, "worker-" + i);
      git(seed, "worktree", "add", "--detach", "--no-checkout", tree, "HEAD");
      git(tree, "read-tree", "HEAD");
      populate(tree, base);
      return tree;
    });
    const reports = await Promise.allSettled(
      trees.map(async (tree, i) => {
        o.signal.throwIfAborted();
        const profile = o.profiles[i]!,
          start = Date.now();
        const result = await o.run(tree, profile);
        const changes: Change[] = [];
        for (const path of new Set(result.paths)) {
          if (
            normalize(tree, path) !== path ||
            normalize(o.root, path, true) !== path
          )
            throw Error("Unsafe worker path");
          const before = base.get(path)?.text ?? null;
          const { version, text } = current(tree, path);
          const after = version ? text : null;
          if (before !== after) changes.push({ path, before, after });
        }
        validate(o.root, base, changes);
        const diff = changes
          .map(({ path, before, after }) => preview(path, before, after))
          .join("\n");
        if (diff.length > 128 * 1024)
          throw Error("Patch too large for full preview");
        const summary = JSON.stringify({
          profile,
          exitCode: result.code,
          checks: result.checks,
          metrics: result.metrics,
          durationMs: Date.now() - start,
          diffBytes: Buffer.byteLength(diff),
        });
        return {
          changes,
          text: redact(summary + "\n" + result.answer + "\n" + diff),
        };
      }),
    );
    o.signal.throwIfAborted();
    const variants = new Map<string, Set<string | null>>();
    for (const report of reports)
      if (report.status === "fulfilled")
        for (const { path, after } of report.value.changes) {
          const versions = variants.get(path) ?? new Set();
          versions.add(after);
          variants.set(path, versions);
        }
    const conflicts = [...variants]
      .filter(([, versions]) => versions.size > 1)
      .map(([path]) => path);
    const output = [
      "Restricted snapshot • files " + base.size + " • omitted " + omitted,
      ...conflicts.map((path) => "Conflict: " + redact(path)),
      ...reports.map(
        (r, i) =>
          "[" +
          (i + 1) +
          "] " +
          (r.status === "fulfilled"
            ? r.value.text
            : "Unavailable: " + redact(String(r.reason))),
      ),
    ].join("\n");
    const choice = await o.choose(output);
    if (choice === -1) return "No patch applied";
    const merged = new Map<string, Change>();
    for (const index of Array.isArray(choice) ? choice : [choice]) {
      const selected = reports[index];
      if (!selected || selected.status === "rejected")
        throw Error("Unavailable selection");
      for (const change of selected.value.changes) {
        const previous = merged.get(change.path);
        if (previous && previous.after !== change.after)
          throw Error("Conflicting selected patches: " + change.path);
        merged.set(change.path, change);
      }
    }
    const changes = [...merged.values()];
    if (!changes.length) return "No changes";
    o.signal.throwIfAborted();
    validate(o.root, base, changes);
    await o.apply(changes);
    o.signal.throwIfAborted();
    return await o.verify();
  } finally {
    if (
      dirname(scratch) === temp &&
      fs.lstatSync(scratch).isDirectory() &&
      fs.realpathSync.native(scratch) === scratch
    )
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}
