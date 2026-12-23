export * from "./path.js";
export * from "./process.js";
export type Permission =
  "read-only" | "ask" | "workspace" | "custom" | "accept-edits" | "auto";
// These policies route a worker’s questions to the operator even if no
// project-specific file or process rule has been installed.
export function promptsForWorker(permission: Permission) {
  return permission === "ask" || permission === "auto" || permission === "accept-edits";
}
export type Effect =
  "read" | "write" | "protected" | "process" | "network" | "external";
export type Decision = "allow" | "ask" | "deny";
export interface Policy {
  mode: string;
  permission: Permission;
  trusted: boolean;
  effect: Effect;
  sandbox: boolean;
  custom?: Partial<Record<Effect, Decision>>;
}
export function decide({
  mode,
  permission,
  trusted,
  effect,
  sandbox,
  custom,
}: Policy): Decision {
  if (!trusted || mode === "ask") return "deny";
  if (effect === "read")
    return permission === "custom" ? (custom?.read ?? "deny") : "allow";
  if (!["build", "goal"].includes(mode) || permission === "read-only")
    return "deny";
  const choice =
    permission === "workspace"
      ? "allow"
      : permission === "custom"
        ? (custom?.[effect] ?? "deny")
        : permission === "accept-edits" && effect === "write"
          ? "allow"
          : ["ask", "auto", "accept-edits"].includes(permission)
            ? "ask"
            : "deny";
  if (choice !== "allow") return choice === "ask" ? "ask" : "deny";
  if (effect === "write" || (effect === "process" && sandbox)) return "allow";
  return "ask";
}
// An operation can require several independently governed effects. In
// particular, an arbitrary subprocess or plugin handed a checkout can read
// every file that was mounted. A grant to execute never grants those reads.
export function prerequisites(effect: Effect): Effect[] {
  switch (effect) {
    case "process":
    case "write":
    case "external":
      return ["read", effect];
    case "protected":
      return ["read", "write", effect];
    default:
      return [effect];
  }
}

export function authorize(policy: Policy): Decision {
  const decisions = prerequisites(policy.effect).map((effect) =>
    decide({ ...policy, effect }),
  );
  return decisions.includes("deny")
    ? "deny"
    : decisions.includes("ask")
      ? "ask"
      : "allow";
}
export * from "./http.js";
