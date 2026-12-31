import { posix as path } from "node:path";
import ts from "typescript";

type Rule = { prefix: string; suffix?: string; targets: string[] };

// No compiler host, filesystem resolver, inherited configs or plugins. The
// caller matches the resulting paths only against its authorized snapshot.
function local(base: string, value: string) {
  if (!value || value.length > 1024 || /^\/|[\\:\0]/.test(value)) return;
  const resolved = path.join(base, value);
  if (resolved !== ".." && !resolved.startsWith("../")) return resolved;
}

export function parseAliases(
  file: string,
  text: string,
  incomplete: () => void,
) {
  const { config, error } = ts.parseConfigFileTextToJson(file, text);
  if (error || !config || typeof config !== "object" || Array.isArray(config))
    return incomplete();
  if (config.extends !== undefined) incomplete();
  const options = config.compilerOptions;
  if (options?.paths === undefined) return;
  if (options.baseUrl !== undefined && typeof options.baseUrl !== "string")
    return incomplete();
  const base = local(path.dirname(file), options.baseUrl || ".");
  if (
    !base ||
    !options.paths ||
    typeof options.paths !== "object" ||
    Array.isArray(options.paths)
  )
    return incomplete();
  const entries = Object.entries(options.paths);
  if (entries.length > 128) return incomplete();
  const rules: Rule[] = [];
  for (const [pattern, targets] of entries) {
    const [prefix, suffix, extra] = pattern.split("*");
    if (
      !pattern ||
      pattern.length > 256 ||
      extra !== undefined ||
      !Array.isArray(targets) ||
      !targets.length ||
      targets.length > 8 ||
      !targets.every(
        (target) =>
          typeof target === "string" &&
          target.length <= 512 &&
          target.split("*").length <= (suffix === undefined ? 1 : 2),
      )
    )
      return incomplete();
    rules.push({ prefix, suffix, targets });
  }
  // Exact matches outrank wildcard patterns. Longest literal prefix wins
  // among wildcards, preserving declaration order for equal prefixes.
  rules.sort(
    (a, b) =>
      Number(a.suffix !== undefined) - Number(b.suffix !== undefined) ||
      b.prefix.length - a.prefix.length,
  );
  return (name: string) => {
    if (name.length > 1024) {
      incomplete();
      return;
    }
    for (const { prefix, suffix, targets } of rules) {
      if (
        suffix === undefined
          ? name !== prefix
          : name.length < prefix.length + suffix.length ||
            !name.startsWith(prefix) ||
            !name.endsWith(suffix)
      )
        continue;
      const capture = name.slice(
        prefix.length,
        name.length - (suffix?.length ?? 0),
      );
      const paths = [];
      for (const target of targets) {
        const resolved = local(
          base,
          target.replace("*", () => capture),
        );
        if (!resolved) {
          incomplete();
          break;
        }
        paths.push(resolved);
      }
      return paths;
    }
  };
}
