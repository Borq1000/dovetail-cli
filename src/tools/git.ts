import { isAbsolute, join, delimiter, relative, sep } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { safePath, redact } from "../security/path.js";
import { normalize, current, preview } from "./files.js";
import type { Args } from "./schema.js";

class OutputLimit extends Error {}

// Leave space below the outer FileTools cap for provenance and continuation.
// Consume whole entries, except for a single entry too large for its own page.
const pageBudget = 31500;
class Page {
  body = "";
  consumed = 0;
  omitted = false;
  submodules = false;
  truncated = false;
  add(text: string, count = 1) {
    const row = redact(text);
    if (this.body.length + row.length > pageBudget) {
      if (this.body || count > 1) return false;
      this.truncated = true;
    }
    this.body += row.slice(0, pageBudget);
    this.consumed += count;
    return true;
  }
  render(offset: number, available: number, title = "") {
    const notes = [];
    if (this.omitted) notes.push("restricted or ambiguous paths omitted");
    if (this.submodules) notes.push("submodule contents omitted");
    if (this.truncated) notes.push("truncated");
    if (this.consumed < available)
      notes.push("next offset " + (offset + this.consumed));
    return [
      title,
      notes.length ? this.body.replace(/\n$/, "") : this.body,
      notes.length ? "… " + notes.join(" • ") : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
}

// Internal fixed-argv plumbing. Never forward a model-supplied argv or environment.
export function gitBytes(
  root: string,
  args: string[],
  input?: Buffer,
  excluded: readonly string[] = [],
) {
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_ATTR_NOSYSTEM: "1",
  };
  for (const key of ["PATH", "SystemRoot", "TEMP", "TMP"])
    env[key] = process.env[key];
  try {
    const binary = (env.PATH ?? "")
      .split(delimiter)
      .filter((p) => isAbsolute(p))
      .map((dir) => join(dir, process.platform === "win32" ? "git.exe" : "git"))
      .filter((p) => existsSync(p))
      .map((p) => realpathSync.native(p))
      .find((p) =>
        [root, ...excluded].every((base) => {
          const rel = relative(base, p);
          return isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep);
        }),
      );
    if (!binary) throw Error("Git not installed");
    return execFileSync(
      binary,
      [
        "--no-pager",
        "--literal-pathspecs",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.quotePath=false",
        "-c",
        "core.untrackedCache=false",
        "-c",
        "maintenance.auto=false",
        "-c",
        "gc.auto=0",
        ...args,
      ],
      {
        env,
        cwd: root,
        windowsHide: true,
        stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
        input,
        // Git for Windows can spend several seconds starting under I/O
        // pressure. Match the checkout snapshot deadline there and for
        // repository writes. Never replay a command after a timeout.
        timeout: process.platform === "win32" || args[0]?.startsWith("--git-dir=")
          ? 15000
          : 3000,
        maxBuffer: 2 ** 21,
      },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOBUFS")
      throw new OutputLimit("Git output exceeds 2 MiB. Narrow the request.");
    if ((error as NodeJS.ErrnoException).code === "ETIMEDOUT")
      throw Error("Git timed out. Check repository load and retry.");
    throw Error("Git unavailable or invalid repository or revision");
  }
}

export function git(
  root: string,
  name: string,
  a: Args,
  excluded: readonly string[] = [],
) {
  const run = (cwd: string, ...args: string[]) =>
    gitBytes(cwd, args, undefined, excluded).toString("utf8");
  safePath(root, ".");
  const allowed = (path: string) => {
    try {
      return normalize(root, path) === path;
    } catch {
      return false;
    }
  };
  const offset = Number(a.offset ?? 0);
  const page = new Page();
  // Commit messages are repository-wide. Expose one only when a permitted
  // path actually changed inside this workspace. Keep names and messages in
  // one Git response so moving HEAD cannot swap the validated commit.
  const historyArgs = [
    "--no-show-signature",
    "--no-color",
    "--no-notes",
    "--no-decorate",
    "--relative",
    "--name-only",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    "-z",
  ];
  function visible(record: string) {
    const [summary, ...paths] = record.split("\0");
    if (paths[0]?.startsWith("\n")) paths[0] = paths[0].slice(1);
    return { summary, paths: paths.filter((path) => path && allowed(path)) };
  }
  if (name === "git_log" || name === "git_log_page") {
    const limit = Number(a.limit ?? 20);
    const records = run(
      root,
      "log",
      "--format=%x00%H %s",
      ...historyArgs,
      "--skip=" + offset,
      "--max-count=" + (limit + 1),
      "--",
      ".",
    );
    if (!records) return "";
    const entries = records.replace(/^\0/, "").split("\0\0");
    for (const record of entries.slice(0, limit)) {
      const { summary, paths } = visible(record);
      if (!paths.length) page.omitted = true;
      // Git's skip counts all matching revisions, including hidden ones.
      if (!page.add(paths.length ? summary + "\n" : "")) break;
    }
    return page.render(offset, entries.length);
  }
  if (name === "git_show") {
    const commit = String(a.commit);
    if (!/^(HEAD|[0-9a-f]{4,64})$/i.test(commit))
      throw Error("Invalid revision");
    // git show also accepts blobs and tags. Resolve to a commit first.
    const oid = run(
      root,
      "rev-parse",
      "--verify",
      "--end-of-options",
      commit + "^{commit}",
    ).trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid))
      throw Error("Invalid commit");
    const { summary, paths } = visible(
      run(root, "show", "--format=%H%n%ad%n%B", ...historyArgs, oid, "--", "."),
    );
    if (!paths.length) throw Error("No permitted changes in this revision");
    return redact(summary + "\n" + paths.join("\n"));
  }
  // Git status and diff can invoke clean filters even without external diff.
  if (
    run(root, "config", "--name-only", "-z", "--list")
      .split("\0")
      .some((key) => /^filter\..+\.(clean|process)$/is.test(key))
  )
    throw Error("Unsafe Git filter configured");
  page.submodules =
    allowed(".gitmodules") && existsSync(join(root, ".gitmodules"));
  if (
    name === "git_status" ||
    name === "git_status_page" ||
    name === "summary"
  ) {
    const prefix = existsSync(join(root, ".git"))
      ? ""
      : run(root, "rev-parse", "--show-prefix").trimEnd();
    const rows = run(
      root,
      "status",
      "--porcelain",
      "--no-renames",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=dirty",
      "--",
      ".",
    )
      .split("\0")
      .filter((row) => row && row.slice(3).startsWith(prefix))
      .map((row) => row.slice(0, 3) + row.slice(3 + prefix.length));
    const summary = name === "summary";
    const permitted = rows.filter((row) => allowed(row.slice(3)));
    if (offset > 0 && offset >= permitted.length) return "";
    page.omitted = permitted.length !== rows.length;
    const limit = summary
      ? 8
      : Number(a.limit ?? (name === "git_status" ? 1000 : 100));
    for (const row of permitted.slice(offset, offset + limit))
      if (!page.add(row + "\n")) break;
    const title = summary ? "Git • " + rows.length + " changes" : "";
    return page.render(offset, permitted.length - offset, title);
  }
  if (name !== "git_diff") throw Error("Unknown Git tool");
  const source = a.source ?? "head";
  const args = [
    "diff",
    "--relative",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--submodule=short",
    "--ignore-submodules=dirty",
  ];
  const scope = a.path ? normalize(root, String(a.path)) : ".";
  const base: string[] = [];
  let label = "index → worktree";
  if (source !== "unstaged") {
    const head = run(root, "rev-parse", "--revs-only", "HEAD").trim();
    // hash-object without -w computes the repository's empty-tree ID without
    // writing it. --cached alone would lose unstaged edits before first commit.
    const tree =
      head || run(root, "hash-object", "-t", "tree", "--stdin").trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree))
      throw Error("Invalid Git revision");
    if (source === "staged") base.push("--cached");
    base.push(tree);
    label =
      (head ? "HEAD" : "empty tree") +
      (source === "staged" ? " → index" : " → worktree + untracked");
  }
  const names = (output: string) => output.split("\0").filter(Boolean);
  const tracked = names(
    run(root, ...args, "--name-only", "-z", ...base, "--", scope),
  );
  // Git treats even literal paths as prefixes. A file replaced by a directory
  // would otherwise expand a selected path to include unreviewed descendants.
  const parents = new Set<string>();
  for (const path of tracked)
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1))
      parents.add(path.slice(0, i));
  const paths = tracked.filter((path) => !parents.has(path) && allowed(path));
  const others =
    source === "head"
      ? names(
          run(
            root,
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            scope,
          ),
        )
      : [];
  const fresh = others.filter(allowed);
  const available = paths.length + fresh.length - offset;
  if (available <= 0) return "";
  page.omitted =
    tracked.length !== paths.length || others.length !== fresh.length;
  const limit = Number(a.limit ?? 100);
  let selected = paths.slice(offset, offset + limit);
  // Batch ordinary tracked diffs. Retry a smaller batch on overflow so that
  // continuation never skips a file whose patch was clipped by the budget.
  while (selected.length) {
    try {
      const patch = run(root, ...args, ...base, "--", ...selected);
      if (page.add(patch, selected.length)) break;
    } catch (error) {
      if (!(error instanceof OutputLimit)) throw error;
      if (selected.length === 1) {
        page.add("[skipped patch over 2 MiB]\n");
        page.truncated = true;
        break;
      }
    }
    selected = selected.slice(0, Math.ceil(selected.length / 2));
  }
  while (
    offset + page.consumed >= paths.length &&
    page.consumed < Math.min(limit, available) &&
    !page.truncated
  ) {
    const path = fresh[offset + page.consumed - paths.length];
    let patch = "[skipped binary, oversized or inaccessible file]\n";
    try {
      const data = current(root, path);
      if (data.version) patch = preview(path, null, data.text);
    } catch {
      // Only the generic omission is safe to show after a failed path check.
    }
    if (!page.add(patch)) break;
  }
  return page.render(offset, available, "Git diff • " + label);
}
