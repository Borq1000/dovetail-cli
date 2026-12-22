import { isAbsolute, join, delimiter, relative, sep } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { safePath, redact } from "../security/path.js";
import { normalize } from "./files.js";
import type { Args } from "./schema.js";

function run(root: string, ...args: string[]) {
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_PAGER: "cat",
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
      .find((p) => {
        const rel = relative(root, p);
        return isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep);
      });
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
        ...args,
      ],
      {
        env,
        cwd: root,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: 3000,
        maxBuffer: 2 ** 21,
      },
    );
  } catch {
    throw Error(
      "Git unavailable, invalid revision, timeout or excessive output",
    );
  }
}

export function git(root: string, name: string, a: Args) {
  safePath(root, ".");
  const allowed = (path: string) => {
    try {
      return normalize(root, path) === path;
    } catch {
      return false;
    }
  };
  if (name === "git_log")
    return redact(run(root, "log", "--format=%h %s", "-20", "--", "."));
  if (name === "git_show") {
    const commit = String(a.commit);
    if (!/^(HEAD|[0-9a-f]{4,64})$/i.test(commit))
      throw Error("Invalid revision");
    const summary = run(root, "show", "-s", "--format=%H%n%ad%n%B", commit);
    const paths = run(
      root,
      "show",
      "--format=",
      "--relative",
      "--name-only",
      "--no-renames",
      "-z",
      commit,
      "--",
      ".",
    )
      .split("\0")
      .filter(allowed);
    return redact(summary + "\n" + paths.join("\n"));
  }
  // Git status and diff can invoke clean filters even without external diff.
  if (/^filter\..+\.(clean|process)=/im.test(run(root, "config", "--list")))
    throw Error("Unsafe Git filter configured");
  if (name === "git_status" || name === "summary") {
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
      .slice(0, summary ? 8 : 1000)
      .filter((row) => allowed(row.slice(3)));
    const title = summary ? "Git • " + rows.length + " changes\n" : "";
    return redact(
      title + shown.join("\n") + (rows.length > shown.length ? "\n…" : ""),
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
  const paths = run(
    root,
    ...args,
    "--name-only",
    "-z",
    "HEAD",
    "--",
    a.path ? normalize(root, String(a.path)) : ".",
  )
    .split("\0")
    .filter(allowed);
  if (!paths.length) return "";
  return (
    redact(run(root, ...args, "HEAD", "--", ...paths.slice(0, 100))) +
    (paths.length > 100 ? "\n… truncated" : "")
  );
}
