import { lstatSync } from "node:fs";
import { posix } from "node:path";
import type { Change } from "../tools/files.js";
import type { Decision } from "./index.js";
import { safePath } from "./path.js";

type Operation =
  | "create_file"
  | "edit_file"
  | "delete_file"
  | "move_from"
  | "move_to"
  | "create_directory"
  | "remove_directory";

export type FileRule = {
  operation: Operation;
  path: string;
  decision: Decision;
};
export type FileRules = readonly FileRule[] | undefined;
export class FileDenied extends Error {
  constructor() {
    super("File operation denied by fileRules");
  }
}

// Multi-character uppercase expansions (such as ß to SS) must not turn a
// literal allowance for one Windows file into permission for a second file.
function fold(s: string) {
  if (process.platform !== "win32") return s;
  const upper = s.toUpperCase();
  return upper.length === s.length
    ? upper
    : Array.from(s, (c) => {
        const folded = c.toUpperCase();
        return folded.length === c.length ? folded : c;
      }).join("");
}
function matches(pattern: string, path: string) {
  const mask = fold(pattern);
  const target = fold(path);
  if (!mask.endsWith("*")) return mask === target;
  const prefix = mask.slice(0, mask.lastIndexOf("/") + 1);
  return (
    target.startsWith(prefix) &&
    (mask.endsWith("**") || !target.slice(prefix.length).includes("/"))
  );
}

// Rules form a second, restrictive layer. No match grants nothing, order
// never overrides a denial and ask always requires fresh consent.
export function fileDecision(
  rules: FileRules,
  operation: Operation,
  path: string,
): Decision {
  if (!rules) return "allow";
  let result: Decision = "deny";
  for (const rule of rules) {
    if (operation !== rule.operation || !matches(rule.path, path)) continue;
    if (rule.decision === "deny") return "deny";
    if (result !== "ask") result = rule.decision;
  }
  return result;
}

export function fileToolAllowed(rules: FileRules, name: string) {
  if (!rules) return true;
  const enabled = (op: Operation) =>
    rules.some((r) => r.operation === op && r.decision !== "deny");
  switch (name) {
    case "apply_file_diff":
      // The exact operations, both move endpoints and implied parents are
      // checked against the parsed transaction by checkChanges.
      return (
        enabled("edit_file") || enabled("create_file") || enabled("delete_file")
      );
    case "move_file":
      return (
        enabled("move_from") &&
        enabled("move_to") &&
        enabled("delete_file") &&
        enabled("create_file")
      );
    case "copy_file":
      return enabled("create_file");
    case "delete_file":
    case "create_file":
    case "create_directory":
    case "remove_directory":
      return enabled(name);
    case "write_file":
    case "replace_lines":
    case "replace_text":
    case "apply_patch":
    case "apply_unified_diff":
      return enabled("edit_file");
    default:
      return false;
  }
}

// Check the actual transaction, including each implied mkdir. The same
// check applies to user-reviewed merges, inverses and checkpoint restores.
export function checkChanges(
  root: string,
  rules: FileRules,
  changes: Change[],
  move = false,
) {
  if (!rules) return false;
  let ask = false;
  const check = (operation: Operation, path: string) => {
    const decision = fileDecision(rules, operation, path);
    if (decision === "deny") throw new FileDenied();
    if (decision === "ask") ask = true;
  };
  for (const { path, rename, before, after, move: endpoint } of changes) {
    if (move || endpoint || rename) {
      if (before) check("move_from", path);
      if (after) check("move_to", rename ?? path);
    }
    if (rename) {
      check("delete_file", path);
      check("create_file", rename);
    } else if (!after) {
      check(before?.directory ? "remove_directory" : "delete_file", path);
    } else if (before) {
      check("edit_file", path);
    } else {
      check(after.directory ? "create_directory" : "create_file", path);
      for (
        let parent = posix.dirname(path);
        parent !== ".";
        parent = posix.dirname(parent)
      ) {
        if (lstatSync(safePath(root, parent, true), { throwIfNoEntry: false }))
          break;
        check("create_directory", parent);
      }
    }
  }
  return ask;
}
