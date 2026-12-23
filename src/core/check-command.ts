import { createHash } from "node:crypto";

// Preserve familiar simple commands. Never infer argv by splitting the display
// string, since arguments, working directories and environment can collide.
export function checkCommand(
  input: { executable?: unknown; argv?: unknown; cwd?: unknown; env?: unknown },
  display: string,
) {
  const { executable, argv, cwd, env } = input;
  if (typeof executable !== "string" || !Array.isArray(argv)) return display;
  if (
    (cwd && cwd !== ".") ||
    (env && Object.keys(env).length) ||
    [executable, ...argv].some((arg) => !arg || /\s/.test(arg))
  ) {
    return JSON.stringify({
      executable,
      argv,
      cwd: cwd || ".",
      ...(env
        ? {
            envDigest: createHash("sha256")
              .update(JSON.stringify(env))
              .digest("hex"),
          }
        : {}),
    });
  }
  return display;
}
