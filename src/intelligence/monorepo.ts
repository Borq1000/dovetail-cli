import { lstatSync, readdirSync } from "node:fs";
import { posix as path } from "node:path";
import ts from "typescript";
import ignore from "ignore";
import { readChecked, redact, safePath } from "../security/path.js";
import { textFile, sha } from "../tools/files.js";

const source = /\.(?:[cm]?[jt]sx?|py|go)$/i;
const isTest =
  /(?:^|\/)(?:__tests__|tests?|specs?)\/|(?:^|\/)test_[^/]+\.py$|_test\.(?:go|py)$|\.(?:spec|test)\.[cm]?[jt]sx?$/i;
const manifests = /(?:^|\/)(?:package\.json|go\.mod)$/;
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
}

/** Worker-only advisory graph. No executing manifests, package scripts, git or project plugins. */
export function projectImpact(root: string, paths: string[], budget: number) {
  const deadline = Date.now() + 2500;
  let partial = false,
    remaining = 4 * 1024 * 1024,
    visits = 0;
  const files = new Map<string, File>(),
    deleted = new Set<string>(),
    changed = new Set(paths);
  const owners = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];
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
      if (!lstatSync(safePath(root, p), { throwIfNoEntry: false })) continue;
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
        manifests.test(n)
          ? 0
          : near.has(path.join(dir, n))
            ? 1
            : isTest.test(n)
              ? 2
              : 3;
      if (names.length > 8192) partial = true;
      for (const entry of names
        .slice(0, 8192)
        .sort((a, b) => rank(a.name) - rank(b.name))) {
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
        if (entry.isDirectory() && p.split("/").length <= 30) queue.push(p);
        else if (entry.isFile() && (source.test(p) || manifests.test(p)))
          add(p);
        else if (entry.isSymbolicLink() || entry.isDirectory()) partial = true;
      }
    } catch {
      partial = true;
    }
  }
  const reverse = new Map<string, Edge[]>();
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
      if (!target) return;
      link(target, p, "import");
      if (deleted.has(target))
        warn(p, lineAt(text!, offset), "import references deleted " + target);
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
      if (imports.length > 256) partial = true;
      for (const item of imports.slice(0, 256)) {
        const name = item.fileName;
        if (!name.startsWith(".")) {
          const id = byName.get(
            name
              .split("/")
              .slice(0, name.startsWith("@") ? 2 : 1)
              .join("/"),
          );
          if (id) link(pkgId(id), p, "package import");
          continue;
        }
        const raw = path.join(dir, name),
          base = raw.replace(/\.[cm]?jsx?$/, "");
        const exts = [
          ".ts",
          ".tsx",
          ".js",
          ".jsx",
          ".mjs",
          ".mts",
          ".cjs",
          ".cts",
        ];
        connection(
          [
            raw,
            ...exts.flatMap((s) => [base + s, path.join(base, "index" + s)]),
          ],
          item.pos,
        );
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
  for (const { target, edge } of fallback) enqueue(target, edge);
  const tests = ordered.filter(
    (p) => source.test(p) && isTest.test(p) && exists(p) && !deleted.has(p),
  );
  const related = ordered.filter(
    (p) => exists(p) && !changed.has(p) && !isTest.test(p),
  );
  const owner = (p: string) =>
    ownerRules.findLast((r) => r.match.ignores(p))?.teams || "unassigned";
  const header =
    "Impact estimate (untrusted, tests not run) • tests " + tests.length;
  const rows: string[] = [];
  const selected = new Set([...changed, ...owners.filter((p) => files.has(p))]);
  let used = bytes(header + " • partial");
  function include(row: string, p?: string) {
    const cost = bytes(row);
    if (used + cost > budget) {
      partial = true;
      return false;
    }
    used += cost;
    if (p) {
      selected.add(p);
      const parent = origin.get(p);
      if (parent && exists(parent)) selected.add(parent);
    }
    rows.push(row);
    return true;
  }
  for (const p of changed)
    include(
      (deleted.has(p) ? "deleted " : "scope ") + p + " owner " + owner(p),
      p,
    );
  for (const line of warnings) include(line.text, line.p);
  for (const p of tests)
    if (
      !include(
        "test " +
          p +
          " via " +
          (incoming.get(p) ?? "changed") +
          " owner " +
          owner(p),
        p,
      )
    )
      break;
  for (const p of related)
    if (!include("related " + p + " via " + incoming.get(p), p)) break;
  // Do not deliver a stale path or ownership result after policy changes or edits.
  for (const p of selected) {
    const resolved = safePath(root, p),
      initial = files.get(p);
    if (initial && sha(readChecked(resolved, 192 * 1024)) !== initial.hash)
      throw Error("Revision changed");
    if (deleted.has(p) && lstatSync(resolved, { throwIfNoEntry: false }))
      throw Error("Revision changed");
  }
  return redact([header + (partial ? " • partial" : ""), ...rows].join("\n"));
}
