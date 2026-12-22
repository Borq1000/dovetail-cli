import { createHash } from "node:crypto";
import { lstatSync, realpathSync, readdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { readChecked, safePath, redact, sensitive } from "../security/path.js";
import { commands } from "../tui/registry.js";

const check = (file: string) => lstatSync(file, { throwIfNoEntry: false });

// Only inspect directory entries during onboarding. Do not follow junctions.
export function discover(root: string): string[] {
  const found: string[] = [];
  const queue = [""];
  let budget = 256;
  while (queue.length && budget-- > 0) {
    const dir = queue.shift()!;
    try {
      const children = readdirSync(safePath(root, dir), {
        withFileTypes: true,
      });
      for (const entry of children) {
        const rel = join(dir, entry.name);
        if (entry.isFile() && entry.name === "AGENTS.md") {
          try {
            safePath(root, rel);
            found.push(rel);
          } catch {}
        } else if (
          entry.isDirectory() &&
          !sensitive(rel) &&
          !["node_modules", "vendor", "dist", "target", ".venv"].includes(
            entry.name,
          ) &&
          queue.length < budget
        )
          queue.push(rel);
      }
    } catch {
      /* unreadable directories supply no instructions */
    }
  }
  if (queue.length) found.push("…");
  return found;
}

// Include ancestors only. Rules are model context and cannot modify local policy.
export function rules(root: string, paths: string[]): string {
  const dirs = new Set([""]);
  for (const path of paths) {
    const target = safePath(root, path);
    let dir = relative(
      root,
      check(target)?.isDirectory() ? target : dirname(target),
    );
    const ancestors = [];
    while (dir && dir !== ".") {
      ancestors.unshift(dir);
      dir = dirname(dir);
    }
    for (const name of ancestors) dirs.add(name);
  }
  let content = "";
  for (const dir of dirs) {
    const rel = join(dir, "AGENTS.md");
    let file: string;
    try {
      file = safePath(root, rel);
    } catch {
      continue;
    }
    if (!check(file)) continue;
    content +=
      "\n[Untrusted project instructions for " +
      JSON.stringify(dir || ".") +
      " · " +
      JSON.stringify(rel) +
      "]\n" +
      redact(readChecked(file, 64 * 1024).toString("utf8"));
    if (content.length > 128 * 1024)
      throw new Error("Too many project instructions");
  }
  return content;
}

type Kind = "commands" | "skills";
interface Entry {
  source: "user" | "project";
  name: string;
  file: string;
  manifest: string;
}
const valid = /^[\p{L}\d_-]{1,80}$/u;
function entries(home: string, root: string, kind: Kind): Entry[] {
  const result: Entry[] = [];
  for (const source of ["user", "project"] as const) {
    const parent =
      source === "user" ? realpathSync.native(home) : safePath(root, ".agents");
    const dir = join(parent, kind);
    if (!check(dir)) continue;
    if (!check(dir)?.isDirectory() || realpathSync.native(dir) !== dir)
      throw new Error("Linked extension directory");
    if (source === "project") safePath(root, dir);
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const flat =
        kind === "commands" && item.isFile() && item.name.endsWith(".md");
      if (!flat && !item.isDirectory()) continue;
      const name = flat ? item.name.slice(0, -3) : item.name;
      if (
        !valid.test(name) ||
        (kind === "commands" &&
          commands.some((c) => c.name === name.toLowerCase()))
      )
        continue;
      const file = flat
        ? join(dir, item.name)
        : join(dir, name, kind === "skills" ? "SKILL.md" : "COMMAND.md");
      const manifest = flat
        ? join(dir, name + ".json")
        : join(dir, name, "manifest.json");
      if (!check(file)?.isFile()) continue;
      if (source === "project") {
        try {
          safePath(root, file);
          safePath(root, manifest);
        } catch {
          continue;
        }
      }
      result.push({ name, source, file, manifest });
    }
  }
  return result;
}
function snapshot(entry: Entry, args: string) {
  const source = readChecked(entry.file, 64 * 1024)
    .toString("utf8")
    .replace(/^\uFEFF/, "");
  const manifest = check(entry.manifest)
    ? readChecked(entry.manifest, 8192)
        .toString("utf8")
        .replace(/^\uFEFF/, "")
    : "{}";
  const schema = JSON.parse(manifest);
  if (
    !schema ||
    typeof schema !== "object" ||
    Array.isArray(schema) ||
    (check(entry.manifest) && schema.version !== 1) ||
    Object.keys(schema).some((k) => !["version", "parameters"].includes(k))
  )
    throw new Error("Unsupported extension manifest");
  const params: unknown = schema.parameters ?? [];
  if (
    !Array.isArray(params) ||
    params.some(
      (p) => typeof p !== "string" || !valid.test(p) || p === "args",
    ) ||
    new Set(params).size !== params.length
  )
    throw new Error("Invalid extension parameters");
  const values = new Map<string, string>([["args", args]]);
  if (params.length) {
    const tokens = args.match(/"[^"]*"|[^\s"]+/g) ?? [];
    if (tokens.length !== params.length || args.split('"').length % 2 === 0)
      throw new Error("Expected: " + params.join(" "));
    params.forEach((name, i) =>
      values.set(name, tokens[i].replace(/^"|"$/g, "")),
    );
  }
  const prompt =
    source.replace(/\{\{([\p{L}\d_-]+)\}\}/gu, (_, name) => {
      if (!values.has(name)) throw new Error("Unknown parameter " + name);
      return values.get(name)!;
    }) +
    (!params.length && args && !source.includes("{{args}}") ? "\n" + args : "");
  const hash = createHash("sha256")
    .update(JSON.stringify([entry.file, source, manifest]))
    .digest("hex");
  return { hash, prompt: redact(prompt) };
}

export async function template(
  home: string,
  root: string,
  kind: Kind,
  args: string,
  approve: (detail: string) => Promise<boolean>,
) {
  const options = entries(home, root, kind);
  const named = (e: Entry) => e.source + ":" + e.name;
  if (!args.trim())
    return { text: options.map(named).join("\n") || "—", run: false };
  const [, id, raw] = /^(\S+)\s*([\s\S]*)$/.exec(args.trim())!;
  const selected = options.filter((e) => e.name === id || named(e) === id);
  if (selected.length !== 1)
    throw new Error(
      selected.length ? "Specify user: or project:" : "Unknown extension",
    );
  const entry = selected[0];
  const { prompt, hash } = snapshot(entry, raw);
  if (!(await approve(named(entry) + " · SHA256 " + hash + "\n" + prompt)))
    return { text: "Cancelled", run: false };
  const current = entries(home, root, kind).find((e) => e.file === entry.file);
  if (!current || snapshot(current, raw).hash !== hash)
    throw new Error("Extension changed during approval");
  return { text: prompt, run: true };
}
