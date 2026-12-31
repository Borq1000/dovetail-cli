import { lstatSync, readdirSync } from "node:fs";
import { posix as path } from "node:path";
import ts from "typescript";
import ignore from "ignore";
import { readChecked, redact, safePath } from "../security/path.js";
import { textFile, sha } from "../tools/files.js";
import { type ImpactRevision, verifyImpact } from "./impact-revision.js";
import { parseAliases } from "./aliases.js";

const source = /\.(?:[cm]?[jt]sx?|py|go)$/i;
const isTest =
  /(?:^|\/)(?:__tests__|tests?|specs?)\/|(?:^|\/)test_[^/]+\.py$|_test\.(?:go|py)$|\.(?:spec|test)\.[cm]?[jt]sx?$/i;
const manifests = /(?:^|\/)(?:package\.json|go\.mod)$/;
const configs = ["tsconfig.json", "jsconfig.json"];

function moduleCandidates(raw: string) {
  const base = raw.replace(/\.[cm]?jsx?$/, "");
  const exts = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts", ".cjs", ".cts"];
  return [
    raw,
    ...exts.map((s) => base + s),
    ...exts.map((s) => path.join(base, "index" + s)),
  ];
}
const exclude = new Set([
  ".git",
  ".venv",
  "node_modules",
  "__pycache__",
  "vendor",
  "dist",
  "coverage",
  ".next",
  "build",
]);
const bytes = (s: string) => Buffer.byteLength(JSON.stringify(s));
const lineAt = (text: string, n: number) =>
  1 + (text.slice(0, n).match(/\n/g)?.length ?? 0);
const parents = (p: string) => {
  const dirs = [];
  for (let d = path.dirname(p); ; d = path.dirname(d)) {
    dirs.push(d);
    if (d === ".") break;
  }
  return dirs;
};
interface File {
  text: string;
  hash: string;
}
interface Edge {
  from: string;
  reason: string;
}
interface Pkg {
  dir: string;
  dependencies: string[];
  main: unknown;
  exports: unknown;
}

// Accept static paths only. Never invoke a resolver, build or project code.
function entryPoint(pkg: Pkg, suffix: string) {
  const map = pkg.exports;
  const key = "." + suffix;
  let target: unknown;
  if (map === undefined) target = suffix.slice(1) || (pkg.main ?? "index");
  else if (map && typeof map === "object" && Object.hasOwn(map, key))
    target = (map as Record<string, unknown>)[key];
  else if (!suffix) target = map;
  if (
    typeof target !== "string" ||
    !target ||
    target.startsWith("/") ||
    (map !== undefined && !target.startsWith("./")) ||
    /[\\:*]/.test(target) ||
    target.split("/").includes("..")
  )
    return;
  const entry = path.join(pkg.dir, target);
  return entry === pkg.dir ? path.join(entry, "index") : entry;
}

/** Worker-only advisory graph. No executing manifests, package scripts, git or project plugins. */
export function projectImpact(
  root: string,
  paths: string[],
  budget: number,
  onRevision?: (revision: ImpactRevision) => void,
) {
  const deadline = Date.now() + 2500;
  let partial = false,
    remaining = 4 * 1024 * 1024,
    visits = 0;
  const files = new Map<string, File>(),
    deleted = new Set<string>(),
    changed = new Set(paths);
  const owners = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];
  const missingMetadata = new Set<string>();
  const configPaths = new Set<string>();
  const read = (p: string) => {
    const data = readChecked(
      safePath(root, p),
      Math.min(remaining, 192 * 1024),
    );
    const text = textFile(data);
    remaining -= data.length;
    return { text, hash: sha(data) };
  };
  function add(p: string) {
    if (files.has(p)) return;
    if (files.size >= 1536 || remaining <= 0) {
      partial = true;
      return;
    }
    try {
      files.set(p, read(p));
    } catch {
      partial = true;
    }
  }
  for (const p of changed) {
    const target = safePath(root, p);
    if (!lstatSync(target, { throwIfNoEntry: false })) deleted.add(p);
    else if (source.test(p) || manifests.test(p)) add(p);
  }
  const ownerRules: { match: ReturnType<typeof ignore>; teams: string }[] = [];
  for (const p of owners) {
    try {
      if (!lstatSync(safePath(root, p), { throwIfNoEntry: false })) {
        missingMetadata.add(p);
        continue;
      }
      add(p);
      const lines = files.get(p)?.text.split(/\r?\n/) ?? [];
      if (lines.length > 512) partial = true;
      for (const line of lines.slice(-512)) {
        const [pattern, ...list] = line.split("#")[0].trim().split(/\s+/);
        if (!pattern) continue;
        if (
          pattern.length > 256 ||
          /[!\\[\]]/.test(pattern) ||
          list.some((s) => !/^@[\w-]+(?:\/[\w-]+)?$/.test(s))
        ) {
          partial = true;
          continue;
        }
        ownerRules.push({
          match: ignore({ ignorecase: false }).add(pattern),
          teams: list.join(","),
        });
      }
      break;
    } catch {
      partial = true;
      break;
    }
  }
  // Breadth first. Manifests and paths in the changed package outrank arbitrary siblings.
  const queue = ["."],
    near = new Set(paths.flatMap(parents));
  walk: for (let i = 0; i < queue.length; i++) {
    const dir = queue[i];
    try {
      const names = readdirSync(safePath(root, dir), { withFileTypes: true });
      const rank = (n: string) =>
        manifests.test(n) || configs.includes(n)
          ? 0
          : near.has(path.join(dir, n))
            ? 1
            : isTest.test(n)
              ? 2
              : 3;
      if (names.length > 8192) partial = true;
      for (const entry of names
        .slice(0, 8192)
        .sort(
          (a, b) =>
            rank(a.name) - rank(b.name) ||
            (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
        )) {
        if (
          ++visits > 8192 ||
          Date.now() > deadline ||
          remaining <= 0 ||
          files.size >= 1536
        ) {
          partial = true;
          break walk;
        }
        if (exclude.has(entry.name)) continue;
        const p = path.join(dir, entry.name);
        if (configs.includes(entry.name)) {
          // A denied config must still shadow a parent config.
          configPaths.add(p);
          if (entry.isFile()) add(p);
          else partial = true;
        } else if (entry.isDirectory() && p.split("/").length <= 30)
          queue.push(p);
        else if (entry.isFile() && (source.test(p) || manifests.test(p)))
          add(p);
        else if (entry.isSymbolicLink() || entry.isDirectory()) partial = true;
      }
    } catch {
      partial = true;
    }
  }
  const reverse = new Map<string, Edge[]>();
  const forward = new Map<string, string[]>();
  let edges = 0;
  function link(target: string, from: string, reason: string) {
    if (target === from) return;
    if (edges >= 24000) {
      partial = true;
      return;
    }
    edges++;
    const list = reverse.get(target) ?? [];
    list.push({ from, reason });
    reverse.set(target, list);
    if (reason === "import") {
      const inputs = forward.get(from) ?? [];
      inputs.push(target);
      forward.set(from, inputs);
    }
  }
  const packages = new Map<string, Pkg>(),
    byName = new Map<string, string | null>(),
    go = new Map<string, string>();
  const warnings: { p: string; text: string }[] = [];
  function warn(p: string, line: number, what: string) {
    if (warnings.length >= 128) {
      partial = true;
      return;
    }
    warnings.push({ p, text: "review " + p + ":" + line + " " + what });
  }
  for (const [p, f] of files)
    if (manifests.test(p)) {
      const dir = path.dirname(p);
      if (p.endsWith("go.mod")) {
        const name = /^\s*module\s+([^\s"]+)/m.exec(f.text)?.[1];
        if (name) go.set(name, dir);
        else partial = true;
        continue;
      }
      try {
        const pkg = JSON.parse(f.text);
        packages.set(dir, {
          dir,
          main: pkg.main,
          exports: pkg.exports,
          dependencies: [
            "dependencies",
            "devDependencies",
            "optionalDependencies",
            "peerDependencies",
          ].flatMap((k) => Object.keys(pkg[k] ?? {})),
        });
        if (typeof pkg.name === "string" && pkg.name) {
          if (byName.has(pkg.name)) {
            partial = true;
            byName.set(pkg.name, null);
          } else byName.set(pkg.name, dir);
        }
      } catch {
        partial = true;
        if (changed.has(p)) warn(p, 1, "invalid manifest, inspect manually");
      }
    }
  const pkgId = (dir: string) => "pkg:" + dir;
  const group = (dir: string) => "go:" + dir;
  for (const pkg of packages.values())
    for (const dep of pkg.dependencies) {
      const target = byName.get(dep);
      if (target) link(pkgId(target), pkgId(pkg.dir), "workspace dependency");
    }
  const exists = (p: string) => files.has(p) || deleted.has(p);
  const code = [...files.keys(), ...deleted].filter(
    (p) => source.test(p) || manifests.test(p),
  );
  const moduleNames = [...go.keys()].sort((a, b) => b.length - a.length);
  const unresolved = new Set<string>();
  const resolvers = new Map<string, ReturnType<typeof parseAliases>>();
  const aliasEvidence = new Map<string, string[]>();
  function aliases(p: string) {
    if (!configPaths.size) return;
    const checked: string[] = [];
    for (const dir of parents(p))
      for (const name of configs) {
        const file = path.join(dir, name);
        checked.push(file);
        if (!configPaths.has(file)) continue;
        const config = files.get(file);
        if (!config) return;
        if (!resolvers.has(file)) {
          resolvers.set(
            file,
            parseAliases(file, config.text, () => {
              partial = true;
            }),
          );
        }
        const resolve = resolvers.get(file);
        if (resolve) return { resolve, checked };
        return;
      }
  }
  for (const p of code) {
    if (Date.now() > deadline + 1000) {
      partial = true;
      break;
    }
    const dir = path.dirname(p);
    const pkg = parents(p).find((d) => packages.has(d));
    if (pkg && !/\.(?:go|py)$/.test(p)) {
      link(p, pkgId(pkg), "package");
      if (isTest.test(p)) link(pkgId(pkg), p, "package test");
    }
    if (p.endsWith(".go")) {
      link(p, group(dir), "Go package");
      if (isTest.test(p)) link(group(dir), p, "Go package test");
    }
    const text = files.get(p)?.text;
    if (!text || !source.test(p)) continue;
    function connection(candidates: string[], offset: number) {
      const target = candidates.find(exists);
      if (!target) return false;
      link(target, p, "import");
      if (deleted.has(target))
        warn(p, lineAt(text!, offset), "import references deleted " + target);
      return true;
    }
    if (p.endsWith(".go")) {
      const imports = text.matchAll(/^\s*import\s+(?:\(([^)]*)\)|([^\n]+))/gm);
      for (const m of imports)
        for (const quoted of (m[1] ?? m[2]).matchAll(/"([^"\n]+)"/g)) {
          const name = moduleNames.find(
            (k) => quoted[1] === k || quoted[1].startsWith(k + "/"),
          );
          if (name)
            link(
              group(path.join(go.get(name)!, quoted[1].slice(name.length))),
              p,
              "Go import",
            );
        }
    } else if (p.endsWith(".py")) {
      for (const m of text.matchAll(
        /^[ \t]*(?:from\s+([.\w]+)\s+import\s+(\w+)|import\s+([.\w]+))/gm,
      )) {
        const name = m[1] ?? m[3],
          dots = name.match(/^\.+/)?.[0].length ?? 0;
        const suffix = name.slice(dots).replaceAll(".", "/");
        const bases = dots
          ? [path.join(dir, "../".repeat(dots - 1), suffix)]
          : [suffix, path.join(dir, suffix), path.join("src", suffix)];
        const options = (s: string) => [s + ".py", path.join(s, "__init__.py")];
        connection(bases.flatMap(options), m.index);
        if (m[2])
          connection(
            bases.flatMap((s) => options(path.join(s, m[2]))),
            m.index,
          );
      }
    } else {
      const imports = ts.preProcessFile(text, true, true).importedFiles;
      const mapping = aliases(p);
      if (imports.length > 256) partial = true;
      for (const item of imports.slice(0, 256)) {
        const name = item.fileName;
        let raw: string;
        if (!name.startsWith(".")) {
          const targets = mapping?.resolve(name);
          if (mapping && targets) {
            aliasEvidence.set(p, mapping.checked);
            if (
              targets.some((target) =>
                connection(moduleCandidates(target), item.pos),
              )
            )
              continue;
            unresolved.add(p);
          }
          const key = name
            .split("/")
            .slice(0, name.startsWith("@") ? 2 : 1)
            .join("/");
          const id = byName.get(key);
          if (!id) continue;
          link(pkgId(id), p, "package import");
          const target = entryPoint(packages.get(id)!, name.slice(key.length));
          if (!target) {
            unresolved.add(p);
            continue;
          }
          raw = target;
        } else raw = path.join(dir, name);
        const found = connection(moduleCandidates(raw), item.pos);
        if (!found) unresolved.add(p);
      }
      if (changed.has(p) && isTest.test(p)) {
        const ast = ts.createSourceFile(p, text, ts.ScriptTarget.Latest);
        function check(n: ts.Node) {
          if (
            ts.isCallExpression(n) &&
            ts.isPropertyAccessExpression(n.expression) &&
            ts.isIdentifier(n.expression.expression) &&
            /^(test|it|describe|suite)$/.test(n.expression.expression.text) &&
            /^(only|skip)$/.test(n.expression.name.text)
          ) {
            warn(
              p,
              ast.getLineAndCharacterOfPosition(n.getStart(ast)).line + 1,
              n.expression.name.text === "only"
                ? "focused test, check suite scope"
                : "skipped test, check lost coverage",
            );
          }
          ts.forEachChild(n, check);
        }
        check(ast);
      }
    }
  }
  const ordered = [...changed],
    seen = new Set(ordered),
    incoming = new Map<string, string>(),
    origin = new Map<string, string>();
  // Exhaust direct file and workspace import evidence first. Treat mere
  // membership in a JS package as a fallback so unrelated tests cannot push
  // proven dependencies out of small context windows.
  const fallback: { target: string; edge: Edge }[] = [];
  function enqueue(target: string, edge: Edge) {
    if (seen.has(edge.from)) return;
    seen.add(edge.from);
    ordered.push(edge.from);
    incoming.set(edge.from, edge.reason + " " + target);
    origin.set(edge.from, target);
  }
  for (let i = 0; i < ordered.length; i++) {
    const target = ordered[i];
    for (const edge of reverse.get(target) ?? []) {
      if (edge.reason === "package test") fallback.push({ target, edge });
      else enqueue(target, edge);
    }
  }
  const proven = ordered.filter(
    (p) => source.test(p) && isTest.test(p) && exists(p) && !deleted.has(p),
  );
  // Walk inputs separately. Following the reverse graph from a library that
  // the changed file uses would pull in all other clients of that library.
  const inputs = new Set(changed);
  for (const p of inputs) {
    if (unresolved.has(p)) partial = true;
    for (const dep of forward.get(p) ?? []) {
      inputs.add(dep);
      enqueue(p, { from: dep, reason: "dependency of" });
    }
  }
  const runnable = new Set(proven);
  const related = ordered.filter(
    (p) => exists(p) && !changed.has(p) && !runnable.has(p),
  );
  const beforeFallback = ordered.length;
  for (const { target, edge } of fallback) enqueue(target, edge);
  const guesses = ordered.slice(beforeFallback).filter((p) => files.has(p));
  const owner = (p: string) =>
    ownerRules.findLast((r) => r.match.ignores(p))?.teams || "unassigned";
  const header =
    "Impact estimate (untrusted, tests not run) • tests " +
    (proven.length + guesses.length);
  const rows: string[] = [];
  const selected = new Set([
    ...changed,
    ...missingMetadata,
    ...owners.filter((p) => files.has(p)),
  ]);
  const traced = new Set<string>();
  function trace(p: string) {
    // Bind intermediate edges even if their rows did not fit in the budget.
    for (
      let at: string | undefined = p;
      at && !traced.has(at);
      at = origin.get(at)
    ) {
      traced.add(at);
      if (exists(at)) {
        selected.add(at);
        for (const config of aliasEvidence.get(at) ?? []) {
          selected.add(config);
          if (!configPaths.has(config)) missingMetadata.add(config);
        }
        const pkg = parents(at).find((dir) => packages.has(dir));
        if (pkg) selected.add(path.join(pkg, "package.json"));
      } else if (at.startsWith("pkg:"))
        selected.add(path.join(at.slice(4), "package.json"));
      else if (at.startsWith("go:")) {
        const manifest = parents(path.join(at.slice(3), "_")).find((d) =>
          files.has(path.join(d, "go.mod")),
        );
        if (manifest) selected.add(path.join(manifest, "go.mod"));
      }
    }
  }
  let used = bytes(header + " • partial");
  function include(row: string, p?: string, owned = false) {
    if (p && owned) {
      const team = owner(p);
      const withOwner = row + " owner " + team;
      // Avoid losing a proven graph edge to a redundant placeholder.
      if (team !== "unassigned" || used + bytes(withOwner) <= budget)
        row = withOwner;
    }
    const cost = bytes(row);
    if (used + cost > budget) {
      partial = true;
      return false;
    }
    used += cost;
    if (p) trace(p);
    rows.push(row);
    return true;
  }
  for (const p of changed)
    include((deleted.has(p) ? "deleted " : "scope ") + p, p, true);
  for (const line of warnings) include(line.text, line.p);
  function includeTests(paths: string[]) {
    for (const p of paths)
      if (
        !include(
          "test " + p + " via " + (incoming.get(p) ?? "changed"),
          p,
          true,
        )
      )
        break;
  }
  includeTests(proven);
  for (const p of related)
    if (!include("related " + p + " via " + incoming.get(p), p, true)) break;
  includeTests(guesses);
  // Do not deliver a stale path or ownership result after policy changes or edits.
  const revision = [...selected].map((path) => ({
    path,
    hash:
      deleted.has(path) || missingMetadata.has(path)
        ? null
        : files.get(path)?.hash,
  }));
  verifyImpact(root, revision);
  onRevision?.(revision);
  return redact([header + (partial ? " • partial" : ""), ...rows].join("\n"));
}
