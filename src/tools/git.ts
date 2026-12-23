import { isAbsolute, join, delimiter, relative, sep } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { safePath, redact } from "../security/path.js";
import { normalize, current, preview } from "./files.js";
import type { Args } from "./schema.js";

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
        // A killed writer can leave an ambiguous lock, index or ref. Use the
        // comparison runner's deadline for explicit repository operations.
        timeout: args[0]?.startsWith("--git-dir=") ? 15000 : 3000,
        maxBuffer: 2 ** 21,
      },
    );
  } catch {
    throw Error(
      "Git unavailable, invalid revision, timeout or excessive output",
    );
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
  // Commit messages are repository-wide. Expose one only when a permitted
  // path actually changed inside this workspace. Keep names and messages in
  // one Git response so moving HEAD cannot swap the validated commit.
  const historyArgs = [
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
    const records = run(
      root,
      "log",
      "--format=%x00%h %s",
      ...historyArgs,
      "--skip=" + offset,
      "-" + Number(a.limit ?? 20),
      "--",
      ".",
    );
    return redact(
      records
        .replace(/^\0/, "")
        .split("\0\0")
        .map(visible)
        .filter((item) => item.paths.length)
        .map((item) => item.summary + "\n")
        .join(""),
    );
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
  if (/^filter\..+\.(clean|process)=/im.test(run(root, "config", "--list")))
    throw Error("Unsafe Git filter configured");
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
      "--ignore-submodules=all",
      "--",
      ".",
    )
      .split("\0")
      .filter((row) => row && row.slice(3).startsWith(prefix))
      .map((row) => row.slice(0, 3) + row.slice(3 + prefix.length));
    const summary = name === "summary";
    const shown = rows
      .filter((row) => allowed(row.slice(3)))
      .slice(offset, offset + (summary ? 8 : Number(a.limit ?? 1000)));
    const title = summary ? "Git • " + rows.length + " changes\n" : "";
    return redact(
      title +
        shown.join("\n") +
        (rows.length > shown.length + offset ? "\n…" : ""),
    );
  }
  if (name !== "git_diff") throw Error("Unknown Git tool");
  const args = [
    "diff",
    "--relative",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--ignore-submodules=all",
  ];
  const scope = a.path ? normalize(root, String(a.path)) : ".";
  const fresh = run(
    root,
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    scope,
  )
    .split("\0")
    .filter((p) => p && allowed(p));
  const history = run(root, "rev-parse", "--revs-only", "HEAD").trim();
  const base = history === "HEAD" || !history ? ["--cached"] : ["HEAD"];
  const paths = run(root, ...args, "--name-only", "-z", ...base, "--", scope)
    .split("\0")
    .filter((path) => path && allowed(path));
  const limit = Number(a.limit ?? 100);
  const selected = paths.slice(offset, offset + limit);
  let result = selected.length
    ? run(root, ...args, ...base, "--", ...selected)
    : "";
  for (const path of fresh.slice(
    Math.max(0, offset - paths.length),
    Math.max(0, offset + limit - paths.length),
  )) {
    if (result.length >= 32000) break;
    try {
      const data = current(root, path);
      if (data.version) result += preview(path, null, data.text);
    } catch {
      result += "[skipped binary, oversized or inaccessible file]\n";
    }
  }
  return (
    redact(result) +
    (paths.length + fresh.length > offset + limit
      ? "\n… next offset " + (offset + limit)
      : "")
  );
}
