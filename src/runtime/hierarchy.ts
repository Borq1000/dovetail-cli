import type { Specialist } from "./registry.js";
import type { Channel } from "./team.js";

export const MAX_DEPTH = 3;
export function depthOptions(strategy: string, args: string) {
  const usage = "/team team [roster] [--depth 1|2|3]";
  const parts = args.trim() ? args.trim().split(/\s+/) : [];
  const roster = parts[0]?.startsWith("--") ? "" : (parts.shift() ?? "");
  if (!parts.length) return { roster, depth: 1 };
  if (
    strategy !== "team" ||
    parts.length !== 2 ||
    parts[0] !== "--depth" ||
    !/^[1-3]$/.test(parts[1])
  )
    throw Error(usage);
  return { roster, depth: Number(parts[1]) };
}

export type Supervisor = { channel: Channel; spec: Specialist };

// Each parent's spec already carries the intersection with its own ancestors.
// Consultations never attach new skills, servers, profiles or private memory.
export function consultants(
  roster: Specialist[],
  lineage: Specialist[],
  profile: string,
) {
  const parent = lineage.at(-1);
  if (
    !parent ||
    parent.mode === "build" ||
    parent.readPaths !== undefined ||
    (parent.tools && !parent.tools.includes("team_consult"))
  )
    return [];
  return roster
    .filter(
      (child) =>
        child.mode === parent.mode &&
        child.readPaths === undefined &&
        !child.mcp?.length &&
        !child.skills?.length &&
        (!child.profile || child.profile === profile) &&
        !lineage.some((a) => a.name === child.name),
    )
    .map((child) => ({
      ...child,
      profile,
      tools:
        parent.tools && child.tools
          ? child.tools.filter((name) => parent.tools!.includes(name))
          : (parent.tools ?? child.tools),
      maxSteps:
        parent.maxSteps === undefined
          ? child.maxSteps
          : Math.min(parent.maxSteps, child.maxSteps ?? parent.maxSteps),
    }));
}
