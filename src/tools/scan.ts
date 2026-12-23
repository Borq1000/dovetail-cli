import * as fs from "node:fs";
import { matchesGlob } from "node:path";
import { safePath, redact } from "../security/path.js";
import { current, normalize } from "./files.js";
import type { Args } from "./schema.js";
const limit = 32000;
const cap = (s: string) =>
  s.length > limit ? s.slice(0, limit) + "\n… truncated" : s;

function* walk(
  root: string,
  path: string,
  deadline: number,
  skipped: { n: number },
  depth = 0,
): Generator<string> {
  const dir = safePath(root, path);
  if (fs.statSync(dir).isFile()) {
    yield path;
    return;
  }
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (Date.now() > deadline || depth > 128) {
      skipped.n++;
      return;
    }
    const rel = (path === "." ? "" : path + "/") + entry.name;
    if (["node_modules", ".git", "__pycache__", ".venv"].includes(entry.name)) {
      skipped.n++;
      continue;
    }
    try {
      safePath(root, rel);
      if (entry.isDirectory())
        yield* walk(root, rel, deadline, skipped, depth + 1);
      if (entry.isFile()) yield rel;
    } catch {
      // Do not leak how many paths were excluded by access control.
      continue;
    }
  }
}

export function scan(root: string, name: string, args: Args) {
  const path = normalize(root, String(args.path || "."));
  const query = String(args.query ?? "");
  const skipped = { n: 0 };
  if (name === "list_directory") {
    const entries = [];
    const offset = Number(args.offset ?? 0),
      limit = Number(args.limit ?? 50);
    let visited = 0;
    for (const entry of fs
      .readdirSync(safePath(root, path), { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      try {
        const child = (path === "." ? "" : path + "/") + entry.name;
        const stat = fs.lstatSync(safePath(root, child));
        if (visited++ < offset) continue;
        if (entries.length >= limit) break;
        entries.push({
          name: redact(entry.name),
          kind: stat.isDirectory() ? "directory" : "file",
          size: stat.size,
        });
      } catch {
        skipped.n++;
      }
    }
    return JSON.stringify({
      entries,
      next: visited > offset + entries.length ? offset + entries.length : null,
      skipped: skipped.n,
    });
  }
  const re =
    name === "grep"
      ? new RegExp(query, args.ignoreCase ? "iu" : "u")
      : undefined;
  const context = Number(args.context ?? 0);
  const deadline = Date.now() + (name === "complete" ? 700 : 3000);
  let out = "",
    files = 0;
  for (const p of walk(root, path, deadline, skipped)) {
    if (out.length >= limit || ++files > 10000 || Date.now() > deadline) break;
    if (name === "complete") {
      if (p.toLowerCase().includes(query.toLowerCase())) {
        out += p + "\n";
        continue;
      }
      if (query.length < 2) continue;
    }
    if (name === "list_files" || name === "glob") {
      if (!args.pattern || matchesGlob(p, String(args.pattern)))
        out += p + "\n";
      continue;
    }
    try {
      const { text } = current(root, p);
      const lines = redact(text).split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (re) {
          const match = re.exec(line);
          if (!match) continue;
          for (
            let j = Math.max(0, i - context);
            j <= Math.min(lines.length - 1, i + context);
            j++
          ) {
            const start = j === i ? Math.max(0, match.index - 120) : 0;
            out +=
              p +
              ":" +
              (j + 1) +
              (j === i ? ": " : "- ") +
              (start ? "…" : "") +
              lines[j].slice(start, start + 720) +
              "\n";
          }
          if (out.length >= limit) break;
          continue;
        }
        if (!line.includes(query)) continue;
        if (
          (name === "symbols" || name === "complete") &&
          !/\b(class|type|interface|enum|def|function|func|fn|struct|const|let|var|trait|record)\s+/u.test(
            line,
          )
        )
          continue;
        if (
          name === "references" &&
          !line.split(/[^\p{L}\p{N}_$]+/u).includes(query)
        )
          continue;
        if (name === "complete") {
          out += p + ":" + (i + 1) + "-" + (i + 1) + "\n";
          break;
        }
        const begin = Math.max(0, line.indexOf(query) - 90);
        out +=
          p +
          ":" +
          (i + 1) +
          ": " +
          (begin ? "…" : "") +
          line.slice(begin, begin + 640) +
          "\n";
        if (out.length >= limit) break;
      }
    } catch {
      skipped.n++;
      continue;
    }
  }
  return (
    cap(redact(out)) +
    (name !== "complete" && skipped.n
      ? "\n… skipped " +
        skipped.n +
        " paths (policy, limits or unreadable data)"
      : "") +
    (name !== "complete" && (files > 10000 || Date.now() > deadline)
      ? "\n… truncated"
      : "")
  );
}
