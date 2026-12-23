import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { dirname, join, relative, isAbsolute, delimiter, sep } from "node:path";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { current, normalize, preview } from "../tools/files.js";
import { redact, sensitive, safePath } from "../security/path.js";
import { ownsPath } from "../runtime/board.js";
import { composer, type Change } from "./compose.js";

export interface Candidate {
  paths: string[];
  movePaths?: ReadonlySet<string>;
  checks: unknown[];
  code: number;
  answer: string;
  metrics?: unknown;
  /** Only the interactive caller, with a separate user decision and replay,
   * can propose a pending worker for integration. It is not a success. */
  confirmation?: string[];
}
export interface PatchReview {
  /** Prepared from the private tree, separate from the author's answer. */
  diff: string;
  conflicts: string[];
  combined: string[];
}
export interface Comparison {
  root: string;
  home: string;
  profiles: string[];
  /** One entry per profile. Undefined inherits the permitted snapshot. [] grants no paths. */
  readPaths?: (string[] | undefined)[];
  /** No candidate patches. Only capture working bytes needed by this batch. */
  readOnly?: boolean;
  /** Git writers cannot share refs, objects or metadata with siblings. */
  independentGit?: boolean;
  signal: AbortSignal;
  run: (
    root: string,
    profile: string,
    privateState: string,
  ) => Promise<Candidate>;
  choose: (
    previews: string,
    drafts: (string | null)[],
    /** Zero-based indices with a successful report and a non-empty patch. */
    available: number[],
    /** Redacted paths requiring a narrower selection. */
    conflicts: (indices: number[]) => string[],
    /** One redacted review per proposal. Empty or unavailable patches have no review. */
    reviews: (PatchReview | null)[],
  ) => Promise<number | number[]>;
  /** During the final write only the caller's own merge may be outstanding. */
  authorize?: (operation?: string) => void;
  applyPending?: (
    changes: Change[],
    assertFresh: (operation?: string) => void,
    pending: string[],
  ) => Promise<void>;
  /** Must call assertFresh after any await and immediately before the write. */
  apply: (
    changes: Change[],
    assertFresh: (operation?: string) => void,
    pending?: string[],
  ) => Promise<void>;
  /** Must reject a negative or missing check. Receives the combined tree before any root change. */
  verify: (
    integration: string,
    selected: Candidate[],
    privateState: string,
  ) => Promise<{ passed: boolean; summary: string }>;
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
    // check-ignore rejects --literal-pathspecs. Feed only normalized file
    // names over NUL-delimited stdin, never options or pathspec arguments.
    const checking = args[0] === "check-ignore";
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
          ...(checking ? [] : ["--literal-pathspecs"]),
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
          ...(checking ? ["check-ignore", "-z", "--stdin"] : args),
        ],
        {
          env,
          cwd,
          windowsHide: true,
          stdio: [checking ? "pipe" : "ignore", "pipe", "pipe"],
          input: checking ? args.slice(1).join("\0") + "\0" : undefined,
          encoding: "utf8",
          timeout: 15000,
          maxBuffer: 2 ** 21,
        },
      );
    } catch (error) {
      // Exit 1 specifically means no supplied path was ignored.
      if (checking && (error as { status?: number }).status === 1) return "";
      throw Error(
        "Git snapshot unavailable. Use a single author or read-only review.",
      );
    }
  };
}
type Snapshot = Map<string, { mode: number; text: string }>;
function readScopes(input: Comparison["readPaths"], count: number) {
  if (input === undefined) return;
  if (!Array.isArray(input) || input.length !== count)
    throw Error("Expected one read scope per worker");
  return Array.from({ length: count }, (_, index) => {
    if (!Object.hasOwn(input, index)) throw Error("Missing worker read scope");
    const entry = input[index];
    if (entry === undefined) return;
    if (!Array.isArray(entry) || entry.length > 64)
      throw Error("Invalid worker read scope");
    // Copy before invoking callbacks. A sparse grant must never become
    // unrestricted, and Windows ownership folding must not widen a read.
    const owners = [...entry];
    if (
      new Set(owners).size !== owners.length ||
      owners.some((path) => !ownsPath([path], path) || sensitive(path))
    )
      throw Error("Invalid worker read scope");
    return (path: string) =>
      ownsPath(owners, path) &&
      owners.some((owner) => path === owner || path.startsWith(owner + "/"));
  });
}
function caseChange(from: string, to: string) {
  return (
    process.platform === "win32" &&
    from !== to &&
    dirname(from) === dirname(to) &&
    from.toLowerCase() === to.toLowerCase()
  );
}
function snapshot(
  root: string,
  signal: AbortSignal,
  git: ReturnType<typeof gitRunner>,
  include?: (path: string) => boolean,
) {
  const paths = git(
    root,
    "ls-files",
    "--cached",
    "-t",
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
  const tracked = new Map<string, string>();
  const aliases = new Set<string>();
  let size = 0,
    omitted = 0;
  const capture = (path: string) => {
    // Both ordinary paths and case-only aliases arrive here after checking
    // the actual on-disk spelling. Never open an unrelated working file.
    if (include && !include(path)) {
      omitted++;
      return;
    }
    const { version, text } = current(root, path);
    if (!version) return;
    size += Buffer.byteLength(text);
    if (size > 32 * 1024 * 1024) throw Error("Snapshot exceeds 32 MiB");
    base.set(path, { mode: version.mode, text });
  };
  for (const entry of paths) {
    signal.throwIfAborted();
    const path = entry.slice(2); // ls-files -t prefixes untracked files with "? ".
    if (sensitive(path)) {
      omitted++;
      continue;
    }
    let actual: string;
    try {
      actual = normalize(root, path);
    } catch {
      omitted++;
      continue;
    }
    if (!entry.startsWith("? ")) {
      const prior = tracked.get(actual);
      if (prior !== undefined && prior !== path)
        throw Error("Git path collision in comparison snapshot");
      tracked.set(actual, path);
    }
    if (actual === path) capture(path);
    else if (caseChange(path, actual)) aliases.add(actual);
    else omitted++;
  }
  // With core.ignorecase=false an old index spelling can resolve to a
  // different, ignored file. Never copy those bytes into a seed or its Git
  // objects. A visible untracked spelling plus its cached alias is one file.
  if (aliases.size) {
    const ignored = new Set(git(root, "check-ignore", ...aliases).split("\0"));
    for (const path of aliases) {
      signal.throwIfAborted();
      if (ignored.has(path)) {
        base.delete(path);
        omitted++;
      } else if (!base.has(path)) {
        if (normalize(root, path) !== path) throw Error("Base changed");
        capture(path);
      }
    }
  }
  return { base, omitted };
}
// Include modes, tracked and untracked permitted bytes, and the staged index.
// Never rely solely on touched paths: a dependency can change during consent.
function witness(files: Snapshot) {
  const digest = createHash("sha256");
  for (const [path, { mode, text }] of [...files].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  ))
    digest.update(JSON.stringify([path, mode, text]));
  return digest.digest("hex");
}
function populate(dir: string, base: Snapshot) {
  for (const [path, { mode, text }] of base) {
    const file = safePath(dir, path, true);
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode, flag: "wx" });
    if ((fs.statSync(file).mode & 0o777) !== mode) fs.chmodSync(file, mode);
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
  const profiles = [...o.profiles];
  const scopes = readScopes(o.readPaths, profiles.length);
  const readOnly = o.readOnly === true;
  // Integration needs a complete witness. A roster of read-only workers
  // with explicit scopes needs only the union of their grants.
  const include =
    readOnly && scopes?.every((allows) => allows !== undefined)
      ? (path: string) => scopes.some((allows) => allows(path))
      : undefined;
  const guard = (operation?: string) => {
    o.signal.throwIfAborted();
    o.authorize?.(operation);
  };
  guard();
  const git = gitRunner(fs.realpathSync.native(o.root));
  // A branch switch at the same commit, or an empty commit on the same
  // branch, leaves both the index and the working files unchanged. On an
  // unborn branch --revs-only returns no revision, so bind its name too.
  const head = () =>
    git(
      o.root,
      "rev-parse",
      "--revs-only",
      "HEAD",
      "--symbolic-full-name",
      "HEAD",
    ) || "unborn:" + git(o.root, "branch", "--show-current");
  const startHead = head();
  const { base, omitted } = snapshot(o.root, o.signal, git, include);
  // Avoid introducing case or normalization aliases even on hosts where the
  // filesystem would treat them as new paths. Never use these keys to grant.
  const alias = (path: string) => path.normalize("NFC").toLowerCase();
  const originals = scopes?.some(Boolean)
    ? new Set(Array.from(base.keys(), alias))
    : undefined;
  const hiddenOriginal = (path: string) =>
    !base.has(path) &&
    (originals?.has(alias(path)) ||
      fs.lstatSync(safePath(o.root, path, true), { throwIfNoEntry: false }));
  // Keep the skip-worktree and assume-unchanged flags in the consent witness.
  // An index policy change can leave blob IDs, modes and staged paths intact.
  const staged = () => git(o.root, "ls-files", "--stage", "-v", "-z");
  const index = staged();
  const initial = witness(base);
  const assertRoot = (expected = initial, operation?: string) => {
    guard(operation);
    const now = snapshot(o.root, o.signal, git);
    if (
      witness(now.base) !== expected ||
      now.omitted !== omitted ||
      staged() !== index ||
      head() !== startHead
    )
      throw Error("Base changed during comparison");
    guard(operation);
  };
  const temp = fs.realpathSync.native(tmpdir());
  if (!outside(o.root, temp) || !outside(o.home, temp))
    throw Error(
      "A private temporary directory outside the workspace and state folder is required",
    );
  const scratch = fs.mkdtempSync(join(temp, "dovetail-compare-"));
  try {
    const createSeed = (dir: string, files: Snapshot) => {
      fs.mkdirSync(dir);
      git(dir, "init", "--template=", "-q");
      fs.mkdirSync(join(dir, ".git", "info"), { recursive: true });
      fs.writeFileSync(
        join(dir, ".git", "info", "attributes"),
        "* -text -filter -ident -working-tree-encoding\n",
      );
      populate(dir, files);
      git(dir, "add", "-f", "--", ".");
      git(dir, "commit", "--allow-empty", "-q", "-m", "Comparison base");
      return dir;
    };
    let seed: string | undefined;
    const fullSeed = () => (seed ??= createSeed(join(scratch, "seed"), base));
    const trees = profiles.map((_, i) => {
      guard();
      const tree = join(scratch, "worker-" + i);
      const allows = scopes?.[i];
      if (o.independentGit && !allows) return createSeed(tree, base);
      // Linked worktrees share objects, refs and sibling metadata. Start an
      // independent repository containing only this worker's permitted bytes.
      if (allows)
        return createSeed(
          tree,
          new Map([...base].filter(([path]) => allows(path))),
        );
      git(
        fullSeed(),
        "worktree",
        "add",
        "--detach",
        "--no-checkout",
        tree,
        "HEAD",
      );
      git(tree, "read-tree", "HEAD");
      populate(tree, base);
      return tree;
    });
    const reports = await Promise.allSettled(
      trees.map(async (tree, i) => {
        guard();
        const profile = profiles[i]!,
          start = Date.now();
        const result = await o.run(tree, profile, join(scratch, "state-" + i));
        guard();
        const changes: Change[] = [];
        const allows = scopes?.[i];
        const touched = new Set(result.paths);
        if (readOnly && touched.size)
          throw Error("Read-only workers cannot propose patches");
        for (const path of touched) {
          // Check before looking up the original or producing even a draft.
          // An ignored existing file is not an authorized new path.
          if (allows && (!allows(path) || hiddenOriginal(path)))
            throw Error("Proposal outside worker read scope");
          const physical = normalize(tree, path);
          const original = normalize(o.root, path, true);
          if (physical !== path || original !== path) {
            // Require both names in the journal and the same physical alias
            // in each workspace. Restricted snapshots cannot widen a grant.
            if (
              allows ||
              !caseChange(original, physical) ||
              (path !== physical && path !== original) ||
              !touched.has(original) ||
              !touched.has(physical) ||
              !result.movePaths?.has(original) ||
              !result.movePaths.has(physical) ||
              normalize(tree, original) !== physical ||
              normalize(o.root, physical, true) !== original ||
              !base.has(original) ||
              base.has(physical)
            )
              throw Error("Unsafe worker path");
            if (path !== original) continue;
            const source = base.get(original)!;
            const { text, version } = current(tree, physical);
            if (
              !version ||
              source.text !== text ||
              source.mode !== version.mode
            )
              throw Error("Separate case-only rename and content changes");
            changes.push({
              path,
              rename: physical,
              before: text,
              after: text,
              move: true,
            });
            continue;
          }
          const before = base.get(path)?.text ?? null;
          const { version, text } = current(tree, path);
          const after = version ? text : null;
          if (before !== after) {
            const change: Change = { path, before, after };
            if (
              (before === null || after === null) &&
              result.movePaths?.has(path)
            )
              change.move = true;
            changes.push(change);
          }
        }
        validate(o.root, base, changes);
        const diff = changes
          .map(({ path, rename, before, after }) =>
            rename
              ? "Rename " + path + " → " + rename
              : preview(path, before, after),
          )
          .join("\n");
        if (diff.length > 128 * 1024)
          throw Error("Patch too large for full preview");
        const summary = JSON.stringify({
          profile,
          exitCode: result.code,
          confirmation: result.confirmation,
          checks: result.checks,
          metrics: result.metrics,
          durationMs: Date.now() - start,
          diffBytes: Buffer.byteLength(diff),
        });
        return {
          result,
          diff: redact(diff),
          changes,
          text:
            (result.code === 0
              ? ""
              : result.confirmation?.length
                ? "Awaiting confirmation • "
                : "Draft only • ") +
            redact(summary + "\n" + result.answer + "\n" + diff),
        };
      }),
    );
    o.signal.throwIfAborted();
    const compose = composer();
    const proposals = reports.map((r) =>
      r.status === "fulfilled" ? r.value.changes : [],
    );
    const { conflicts, combined } = compose(proposals);
    const output = [
      "Restricted snapshot • files " + base.size + " • omitted " + omitted,
      ...conflicts.map((path) => "Conflict: " + redact(path)),
      ...combined.map((path) => "Compatible line edits: " + redact(path)),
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
    guard();
    const choice = await o.choose(
      output,
      reports.map((r) =>
        r.status === "fulfilled" && r.value.result.code !== 0 && r.value.diff
          ? r.value.diff
          : null,
      ),
      reports.flatMap((r, i) =>
        r.status === "fulfilled" &&
        (r.value.result.code === 0 ||
          (o.applyPending &&
            r.value.result.code === 6 &&
            r.value.result.confirmation?.length)) &&
        r.value.changes.length
          ? [i]
          : [],
      ),
      (indices) =>
        compose(indices.map((i) => proposals[i])).conflicts.map((path) =>
          redact(path),
        ),
      reports.map((report) => {
        if (report.status !== "fulfilled" || !report.value.diff) return null;
        const touched = new Set(report.value.changes.map((c) => c.path));
        return {
          diff: report.value.diff,
          conflicts: conflicts.filter((path) => touched.has(path)).map(redact),
          combined: combined.filter((path) => touched.has(path)).map(redact),
        };
      }),
    );
    guard();
    if (choice === -1) return "No patch applied";
    const selectedPatches: Change[][] = [];
    const candidates: Candidate[] = [];
    for (const index of Array.isArray(choice) ? choice : [choice]) {
      const selected = reports[index];
      if (!selected || selected.status === "rejected")
        throw Error("Unavailable selection");
      if (
        selected.value.result.code !== 0 &&
        !(
          o.applyPending &&
          selected.value.result.code === 6 &&
          selected.value.result.confirmation?.length
        )
      )
        throw Error(
          "Unavailable candidate: worker returned " +
            selected.value.result.code,
        );
      if (candidates.includes(selected.value.result))
        throw Error("Duplicate selection");
      candidates.push(selected.value.result);
      selectedPatches.push(selected.value.changes);
    }
    const { changes, conflicts: unresolved } = compose(selectedPatches);
    if (unresolved.length)
      throw Error("Conflicting selected patches: " + redact(unresolved[0]));
    if (!changes.length) return "No changes";
    const destinations = changes.flatMap((c) =>
      c.rename ? [c.rename] : c.before === null ? [c.path] : [],
    );
    validate(o.root, base, changes);
    assertRoot();
    const proposed = new Map(base);
    for (const { path, rename, after } of changes) {
      if (rename) {
        proposed.set(rename, base.get(path)!);
        proposed.delete(path);
      } else if (after === null) proposed.delete(path);
      else
        proposed.set(path, {
          text: after,
          mode:
            base.get(path)?.mode ??
            (process.platform === "win32" ? 0o666 : 0o600),
        });
    }
    const expected = witness(proposed);
    const integration = join(scratch, "integration");
    git(
      fullSeed(),
      "worktree",
      "add",
      "--detach",
      "--no-checkout",
      integration,
      "HEAD",
    );
    git(integration, "read-tree", "HEAD");
    populate(integration, proposed);
    const assertCandidate = (operation?: string) => {
      guard(operation);
      const verified = snapshot(integration, o.signal, git);
      if (verified.omitted || witness(verified.base) !== expected)
        throw Error("Integration changed or incomplete");
    };
    assertCandidate();
    const evidence = await o.verify(
      integration,
      candidates,
      join(scratch, "state-integration"),
    );
    if (evidence?.passed !== true || !evidence.summary?.trim())
      throw Error("Missing or failed integration verification");
    const assertFresh = (operation?: string) => {
      assertCandidate(operation);
      assertRoot(initial, operation);
      // An exclude rule can change during consent without changing the
      // current snapshot. Validate the future spelling before writing.
      if (destinations.length) {
        if (git(o.root, "check-ignore", ...destinations))
          throw Error("Patch destination ignored by Git");
        guard(operation);
      }
    };
    assertFresh();
    const pending = candidates.flatMap((c) => c.confirmation ?? []);
    if (pending.length) {
      if (!o.applyPending) throw Error("Manual decision required");
      await o.applyPending(changes, assertFresh, pending);
    } else await o.apply(changes, assertFresh);
    assertRoot(expected);
    return evidence.summary;
  } finally {
    if (
      dirname(scratch) === temp &&
      fs.lstatSync(scratch).isDirectory() &&
      fs.realpathSync.native(scratch) === scratch
    )
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}
