import type { Config } from "../config.js";
import type { Specialist } from "../runtime/registry.js";
import { fileDecision, type FileRules, type FileRule } from "./file-rules.js";
import { fileTools } from "../tools/schema.js";
import { launchesProcess } from "./process-rules.js";

export type CustomWorker = {
  agent: string;
  profile: string;
  mode: Specialist["mode"];
  tools: string[];
  paths?: string[];
};

// The approved specialist fixes the recipient. A model-provided job may
// narrow its writable paths, never select another account or add tools.
export function customWorker(
  config: Config,
  spec: Specialist,
  paths?: readonly string[],
) {
  if (
    !spec.profile ||
    !spec.tools?.length ||
    spec.mcp?.length ||
    spec.skills?.length
  )
    return;
  const rules = config.customWorkers.filter((r) => r.agent === spec.name);
  if (rules.length !== 1) return;
  const rule = rules[0];
  if (rule.profile !== spec.profile || rule.mode !== spec.mode) return;
  // An author cannot start without declared ownership. Reject an empty
  // assignment before persisting a board that cannot subsequently run.
  if (spec.mode === "build" && (!rule.paths?.length || paths?.length === 0))
    return;
  if (paths?.some((path) => !rule.paths?.includes(path))) return;
  for (const name of spec.tools) {
    if (!rule.tools.includes(name)) return;
    if (launchesProcess(name)) {
      if (spec.mode !== "build" || !config.processRules?.length) return;
      continue;
    }
    const tool = fileTools.find((t) => t.name === name);
    if (!tool) return;
    if (
      tool.effect === "write" &&
      (spec.mode !== "build" || !config.fileRules?.length)
    )
      return;
  }
  return rule;
}

// A private author can only create or edit an explicitly named file.
// Enumerate decisions from the issuer at each use, retaining deny over ask.
export function scopedFiles(
  rules: FileRules,
  paths: readonly string[],
): FileRules {
  // Undefined is the owner’s normal file policy. An empty list denies all.
  // Custom delegation separately requires the issuer to provide explicit rules.
  const result: FileRule[] = [];
  for (const path of paths) {
    for (const operation of ["create_file", "edit_file"] as const) {
      const decision = fileDecision(rules, operation, path);
      if (decision !== "deny") result.push({ path, operation, decision });
    }
  }
  return result;
}
