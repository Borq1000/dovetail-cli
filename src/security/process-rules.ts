import { isDeepStrictEqual } from "node:util";
import type { Decision } from "./index.js";
import { processToolNames, type ProcessSpec } from "./process.js";

export type ProcessRule = ProcessSpec & {
  tool: (typeof processToolNames)[number] | "start_process" | "start_pty";
  decision: Decision;
  // Delegation can only narrow the parent's permission.
  worker?: "deny" | "ask";
};
export type ProcessRules = readonly ProcessRule[] | undefined;

export function launchesProcess(name: string) {
  return (
    name === "start_process" ||
    name === "start_pty" ||
    processToolNames.some((tool) => tool === name)
  );
}

export function directGit(executable: string) {
  const file = executable
    .split(/[\\/]/)
    .at(-1)!
    .replace(/[ .]+$/, "");
  return /^git(?:-|$|\.(?:exe|cmd|bat|com)$)/i.test(file);
}

// Compare the actual vector, never a joined display string or a shell prefix.
// Each configured rule is an exact invocation. Limit overrides are explicit.
export function processDecision(
  rules: ProcessRules,
  worker: boolean,
  tool: string,
  spec: ProcessSpec,
): Decision {
  if (!rules) return "allow";
  if (typeof spec.executable !== "string" || directGit(spec.executable))
    return "deny";
  let result: Decision = "deny";
  for (const rule of rules) {
    if (
      rule.tool !== tool ||
      rule.executable !== spec.executable ||
      !isDeepStrictEqual(rule.argv, spec.argv) ||
      (rule.cwd ?? ".") !== (spec.cwd ?? ".") ||
      !isDeepStrictEqual(rule.env ?? {}, spec.env ?? {}) ||
      rule.timeout !== spec.timeout ||
      rule.maxOutput !== spec.maxOutput
    )
      continue;
    if (rule.decision === "deny" || (worker && rule.worker === "deny"))
      return "deny";
    if (result !== "ask")
      result = worker && rule.worker === "ask" ? "ask" : rule.decision;
  }
  return result;
}

export function processToolAllowed(
  rules: ProcessRules,
  worker: boolean,
  name: string,
) {
  return (
    !rules ||
    !launchesProcess(name) ||
    rules.some(
      (rule) =>
        rule.tool === name &&
        processDecision(rules, worker, name, rule) !== "deny",
    )
  );
}
