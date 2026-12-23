import type { Call } from "../providers/types.js";
import type { Effect } from "./index.js";
import { canVarySource } from "./approvals.js";
import { sensitive } from "./path.js";
import type { ProcessSpec } from "./process.js";

export type Risk = {
  level: "low" | "medium" | "high";
  reasons: string[];
};
// This does not grant capabilities. Reasons are closed strings, never argv,
// paths, URLs, source code, environment values or model-controlled text.
export function assessRisk(call: Call, effect: Effect, sandbox: boolean | undefined): Risk {
  const { name, arguments: a } = call;
  const reasons = new Set<string>();
  const elevated = new Set<string>();
  const paths = [
    a.path,
    a.to,
    ...(Array.isArray(a.changes) ? a.changes.map((c) => c?.path) : []),
  ].filter((x): x is string => typeof x === "string");
  const checkPath = (path: string) => {
    const normalized = path.replaceAll("\\", "/");
    if (sensitive(path) || /(^|\/)\.\.(\/|$)|^\/|^[a-z]:/i.test(normalized))
      elevated.add("sensitive or non-local path");
    // Reading a test or configuration file does not alter verification.
    if (effect === "read") return;
    if (
      /(^|\/)(?:\.github|\.vscode|\.gitlab-ci|\.husky|\.idea|\.devcontainer|agents\.md|skill\.md|package(?:-lock)?\.json|pyproject\.toml|go\.mod|go\.sum|requirements[^/]*\.txt|makefile|dockerfile|cargo\.toml|[^/]*\.(?:ps1|cmd|bat|sh|exe|dll))(?:$|\/|\.)/i.test(
        normalized,
      )
    )
      elevated.add("configuration, instructions or executable path");
    if (
      /(^|\/)(?:tests?|specs?|__tests__)(\/|$)|[._-](?:test|spec)[._-]|(^|\/)test_/i.test(
        normalized,
      )
    )
      elevated.add("verification inputs may change");
  };
  if (effect === "read") {
    reasons.add("workspace inspection");
    if (
      !paths.length &&
      [
        "glob",
        "search_text",
        "grep",
        "code_search",
        "list_files",
        "git_diff",
      ].includes(name)
    )
      reasons.add("repository-wide scope");
  } else if (effect === "process") {
    if (name === "stop_process") elevated.add("running job will stop");
    else {
      const spec = a as unknown as ProcessSpec;
      const exe =
        String(spec.executable)
          .toLowerCase()
          .split(/[\\/]/)
          .at(-1)
          ?.replace(/\.(exe|cmd|bat)$/, "") ?? "";
      const argv = Array.isArray(spec.argv) ? spec.argv.map(String) : [];
      if (sandbox === undefined) elevated.add("isolation not established");
      else if (!sandbox) elevated.add("host files and network accessible");
      else reasons.add("disposable isolated process");
      if (name === "start_pty" || name === "start_process")
        elevated.add("long-running process or interactive input");
      if (spec.cwd && spec.cwd !== ".") {
        elevated.add("non-default directory");
        checkPath(spec.cwd);
      }
      if (Object.keys(spec.env ?? {}).length)
        elevated.add("custom environment");
      if ((spec.timeout ?? 0) > 120000) elevated.add("extended time limit");
      if (
        /^(?:pwsh|powershell|cmd|bash|sh|zsh|wsl|eval)$/.test(exe) ||
        argv.some((v) =>
          /^(?:-[ce]|--eval|-command|-encodedcommand|\/c)$/i.test(v),
        )
      )
        elevated.add("interpreter or inline code");
      if (
        /^(?:curl|wget|ssh|scp|npx)$/.test(exe) ||
        argv.some((v) =>
          /^(?:https?:|ssh:|git:|ftp:|install$|publish$|push$|fetch$|pull$)/i.test(
            v,
          ),
        )
      )
        elevated.add("network, installation or publishing");
      if (
        /^(?:rm|del|remove-item|rmdir)$/.test(exe) ||
        argv.some((v) => /^(?:clean|delete|reset|--force|--hard|-rf)$/i.test(v))
      )
        elevated.add("potentially destructive arguments");
      if (name === "test" && Array.isArray(spec.argv) && canVarySource(spec))
        reasons.add("recognized test command still runs project code");
      else elevated.add("arbitrary program or nonstandard test arguments");
    }
  } else if (effect === "network") {
    elevated.add("external request");
    if (name === "web_search" || /[?#]/.test(String(a.url)))
      elevated.add("query may disclose project data");
  } else if (effect === "external") {
    elevated.add("MCP server controls external effects");
    if (Object.keys(a).length) elevated.add("arguments leave the tool broker");
  } else {
    reasons.add("workspace modification");
    if (effect === "protected") elevated.add("protected operation");
    if (new Set(paths).size > 1 || a.patch)
      elevated.add("multiple paths or unified diff");
    if (Buffer.byteLength(JSON.stringify(a)) > 16384)
      elevated.add("large change");
  }
  for (const path of paths) checkPath(path);
  return {
    level: elevated.size ? "high" : effect === "read" ? "low" : "medium",
    reasons: [...elevated, ...reasons],
  };
}
