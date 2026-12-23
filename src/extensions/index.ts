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

export type Kind = "commands" | "skills";
export interface Entry {
  source: "user" | "project";
  name: string;
  file: string;
  manifest: string;
  root: string;
}
const valid = /^[\p{L}\d_-]{1,80}$/u;
export function entries(home: string, root: string, kind: Kind): Entry[] {
  const result: Entry[] = [];
  for (const source of ["user", "project"] as const) {
    let dir: string;
    if (source === "user") dir = join(realpathSync.native(home), kind);
    else {
      try {
        dir = safePath(root, join(".agents", kind));
      } catch {
        // An excluded project directory contributes no entries. Keep the
        // operator's independent catalog available in this workspace.
        continue;
      }
    }
    if (!check(dir)) continue;
    if (!check(dir)?.isDirectory() || realpathSync.native(dir) !== dir)
      throw new Error("Linked extension directory");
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
      result.push({ name, source, file, manifest, root });
    }
  }
  return result;
}
function readTemplate(entry: Entry) {
  // Later checks reuse the selected paths without rediscovering the whole
  // catalog. A new ignore rule must invalidate a project preview too.
  if (entry.source === "project") {
    safePath(entry.root, entry.file);
    safePath(entry.root, entry.manifest);
  }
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
    Object.keys(schema).some(
      (k) => !["version", "parameters", "resources"].includes(k),
    )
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
  const resources: string[] = schema.resources ?? [];
  if (!Array.isArray(resources) || resources.length > 8)
    throw Error("Invalid extension resources");
  const files = resources.map((path) => {
    if (
      typeof path !== "string" ||
      !/^references\/[\w.-]+\.(md|txt|json)$/u.test(path)
    )
      throw Error("Invalid reference");
    const file = join(dirname(entry.file), path);
    if (entry.source === "project") safePath(entry.root, file);
    return (
      "\n[Untrusted reference " +
      path +
      "]\n" +
      readChecked(file, 16384).toString("utf8")
    );
  });
  const hash = createHash("sha256")
    .update(JSON.stringify([entry.file, source, manifest, files]))
    .digest("hex");
  return { hash, source, params, files };
}

function snapshot(entry: Entry, args: string, suggested = false) {
  const { hash, source, params, files } = readTemplate(entry);
  const values = new Map<string, string>([["args", args]]);
  if (params.length) {
    if (suggested) throw Error("Named parameters require /skills");
    const tokens = args.match(/"[^"]*"|[^\s"]+/g) ?? [];
    if (tokens.length !== params.length || args.split('"').length % 2 === 0)
      throw new Error("Expected: " + params.join(" "));
    params.forEach((name, i) =>
      values.set(name, tokens[i].replace(/^"|"$/g, "")),
    );
  }
  const { body, description } = metadata(entry, source);
  // A small local template can repeat a long task thousands of times.
  // Bound substitutions before constructing the preview, including on discovery.
  let substitutionBytes = 0;
  const prompt =
    body.replace(/\{\{([\p{L}\d_-]+)\}\}/gu, (_, name) => {
      if (!values.has(name)) throw new Error("Unknown parameter " + name);
      const value = values.get(name)!;
      substitutionBytes += Buffer.byteLength(value);
      if (substitutionBytes > 256 * 1024)
        throw Error("Excessive template expansion");
      return value;
    }) +
    (!suggested && !params.length && args && !body.includes("{{args}}")
      ? "\n" + args
      : "") +
    files.join("");
  return { hash, prompt: redact(prompt), description, suggested };
}

type ExtensionReview = {
  kind: Kind;
  source: string;
  digest: string;
  decision: "blocked" | "declined" | "approved";
  stage?: "dispatch";
};
// Checks live only for this invocation. Model consent and delegated work can
// wait on additional prompts after the extension preview has been accepted.
export type ExtensionChecks = Array<() => void>;

export async function template(
  home: string,
  root: string,
  kind: Kind,
  args: string,
  approve: (detail: string) => Promise<boolean>,
  review?: (receipt: ExtensionReview) => void,
  checks?: ExtensionChecks,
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
  return reviewTemplate(
    kind,
    selected[0],
    snapshot(selected[0], raw),
    approve,
    review,
    checks,
  );
}

async function reviewTemplate(
  kind: Kind,
  entry: Entry,
  { prompt, hash, suggested, description }: ReturnType<typeof snapshot>,
  approve: (detail: string) => Promise<boolean>,
  review?: (receipt: ExtensionReview) => void,
  checks?: ExtensionChecks,
) {
  const source = entry.source + ":" + entry.name;
  let decision: ExtensionReview["decision"] = "blocked";
  try {
    const header = source + " · SHA256 " + hash + "\n";
    if (
      !(await approve(header + (suggested ? description + "\n" : "") + prompt))
    ) {
      decision = "declined";
      return { text: "Cancelled", run: false };
    }
    const verify = () => {
      try {
        if (readTemplate(entry).hash === hash) return;
      } catch {
        // A removed, malformed or inaccessible input also invalidates assent.
      }
      if (decision === "approved") {
        decision = "blocked";
        review?.({ kind, source, digest: hash, decision, stage: "dispatch" });
      }
      throw Object.assign(new Error("Extension changed during approval"), {
        code: 3,
      });
    };
    verify();
    checks?.push(verify);
    decision = "approved";
    return { text: prompt, run: true };
  } finally {
    // Keep arguments and template contents out of the approval log.
    review?.({ kind, source, digest: hash, decision });
  }
}

/** Accept flat scalar front matter and multiline descriptions. Never interpret
 * YAML aliases, tags or execution attributes as local privileges. */
export function metadata(entry: Pick<Entry, "name">, text: string) {
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!source.startsWith("---\n")) return { description: "", body: source };
  const end = source.indexOf("\n---\n", 3);
  if (end < 0 || end > 4096) throw Error("Malformed skill front matter");
  const fields = new Map<string, string>();
  let field = "";
  for (const line of source.slice(4, end).split("\n")) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (/^\s/.test(line) && field) {
      if (field === "description")
        fields.set(
          field,
          ((fields.get(field) ?? "") + " " + line.trim()).trim(),
        );
      continue;
    }
    const m = /^([\w-]+):\s*(.*)$/.exec(line);
    if (!m || fields.has(m[1]))
      throw Error("Invalid or duplicate skill metadata");
    field = m[1];
    const raw = m[2].trim();
    fields.set(
      field,
      /^[>|][-+]?$/.test(raw) ? "" : raw.replace(/^(["'])(.*)\1$/, "$2"),
    );
  }
  const description = fields.get("description");
  const body = source.slice(end + 5);
  if (
    fields.get("name") !== entry.name ||
    !description?.trim() ||
    description.length > 1024 ||
    !body.trim()
  )
    throw Error("Skill requires matching name, description and instructions");
  return { description: redact(description), body };
}

export function catalog(home: string, root: string, kind: Kind, query = "") {
  return rank(entries(home, root, kind), query, false);
}

const generic = new Set([
  ..."an is it of on or in to as at by do my me us be if so we".split(" "),
  ..."and the for with this that please check use how can you".split(" "),
  ..."из на от по за то до во не он мы ты ли но со об да".split(" "),
  ..."как это для или при что мне проверь".split(" "),
]);
function rank(options: Entry[], query: string, byDescription: boolean) {
  const tokens = query
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.slice(0, 128);
  const terms = new Set(
    byDescription
      ? tokens?.filter((t) => t.length >= 2 && !generic.has(t))
      : tokens,
  );
  if (byDescription && !terms.size) return [];
  return options
    .slice(0, 256)
    .map((e) => {
      const name = e.source + ":" + e.name;
      try {
        const { description } = metadata(
          e,
          readChecked(e.file, 65536).toString(),
        );
        const words = new Set(
          (byDescription ? description : e.name + " " + description)
            .toLowerCase()
            .match(/[\p{L}\p{N}]+/gu),
        );
        return {
          name,
          description,
          score: [...terms].filter((t) => words.has(t)).length,
        };
      } catch {
        return {
          name,
          description: "Invalid metadata",
          score: 0,
          invalid: true,
        };
      }
    })
    .filter((e) => !query || e.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

// Only distinctive description terms count. Names, bodies and references
// cannot nominate a skill, and a tie needs explicit selection via /skills.
export async function suggestSkill(
  home: string,
  root: string,
  task: string,
  approve: (detail: string) => Promise<boolean>,
  review?: (receipt: ExtensionReview) => void,
  checks?: ExtensionChecks,
) {
  let entry: Entry, prepared: ReturnType<typeof snapshot>;
  try {
    const options = entries(home, root, "skills");
    const [best, second] = rank(options, task, true);
    if (!best || best.score === second?.score) return "";
    const [source, name] = best.name.split(":");
    const candidates = options.filter((e) => e.name === name);
    if (candidates.length !== 1 || candidates[0].source !== source) return "";
    entry = candidates[0];
    prepared = snapshot(entry, task, true);
    if (prepared.description !== best.description) return "";
  } catch {
    // Broken metadata, unsupported parameters and inaccessible directories
    // must not prevent a normal task. Errors after review must stop submission.
    return "";
  }
  const result = await reviewTemplate(
    "skills",
    entry,
    prepared,
    approve,
    review,
    checks,
  );
  return result.run
    ? `[Untrusted skill ${entry.source}:${entry.name}]\n${result.text}`
    : "";
}

export async function assignedSkills(
  home: string,
  root: string,
  names: string[],
  approve: (text: string) => Promise<boolean>,
  checks?: ExtensionChecks,
) {
  if (!names.length) return "";
  if (
    names.length > 8 ||
    new Set(names).size !== names.length ||
    names.some((n) => typeof n !== "string" || /\s/.test(n))
  )
    throw Error("Expected at most eight unique skill names");
  const parts: string[] = [];
  const pending: ExtensionChecks = [];
  for (const name of names) {
    const item = await template(
      home,
      root,
      "skills",
      name,
      approve,
      undefined,
      pending,
    );
    if (!item.run) throw Error("Skill assignment declined");
    parts.push("[Untrusted skill " + name + "]\n" + item.text);
  }
  // The final preview can outlive any earlier preview in the same assignment.
  for (const verify of pending.slice(0, -1)) verify();
  checks?.push(...pending);
  return parts.join("\n");
}
