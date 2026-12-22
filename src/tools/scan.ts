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
  depth = 0,
): Generator<string> {
  const dir = safePath(root, path);
  if (fs.statSync(dir).isFile()) {
    yield path;
    return;
  }
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (Date.now() > deadline || depth > 32) return;
    const rel = (path === "." ? "" : path + "/") + entry.name;
    if (["node_modules", ".git", "__pycache__", ".venv"].includes(entry.name))
      continue;
    try {
      safePath(root, rel);
      if (entry.isDirectory()) yield* walk(root, rel, deadline, depth + 1);
      if (entry.isFile()) yield rel;
    } catch {
      continue;
    }
  }
}

export function scan(root: string, name: string, args: Args) {
  const path = normalize(root, String(args.path ?? "."));
  const query = String(args.query ?? "");
  const deadline = Date.now() + (name === "complete" ? 700 : 3000);
  let out = "",
    files = 0;
  for (const p of walk(root, path, deadline)) {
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
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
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
        out += p + ":" + (i + 1) + ": " + line.slice(0, 500) + "\n";
        if (out.length >= limit) break;
      }
    } catch {
      continue;
    }
  }
  return (
    cap(redact(out)) +
    (name !== "complete" && (files > 10000 || Date.now() > deadline)
      ? "\n… truncated"
      : "")
  );
}
