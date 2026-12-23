import { DatabaseSync } from "node:sqlite";
import { readdirSync, lstatSync, watch, type FSWatcher } from "node:fs";
import { safePath, redact, readChecked } from "../security/path.js";
import { textFile, sha, MAX } from "../tools/files.js";
import type { Work } from "./index.js";
export interface Source {
  path: string;
  text: string;
  hash: string;
  stamp: string;
  row: number;
}
export interface Hit {
  path: string;
  line: number;
  column?: number;
  tag?: string;
}
const table = new DatabaseSync(":memory:");
table.exec(
  "CREATE VIRTUAL TABLE docs USING fts5(path UNINDEXED,body,terms,tokenize='unicode61')",
);
const cache = new Map<string, Source>();
const remove = table.prepare("DELETE FROM docs WHERE rowid=?");
const insert = table.prepare("INSERT INTO docs(path,body,terms) VALUES(?,?,?)");
const vocabulary = [
  ["login", "auth", "signin", "вход", "авториз", "аутентификац"],
  ["delete", "erase", "remove", "destroy", "удал"],
  ["cache", "memo", "кэш", "кеш"],
  ["cost", "price", "billing", "budget", "расход", "стоимост", "цен"],
  ["retry", "repeat", "повтор"],
  ["start", "initialize", "init", "запуск", "созда"],
  ["error", "exception", "failure", "ошиб", "сбой"],
  ["save", "store", "persist", "write", "запис", "сохран"],
  ["fetch", "load", "read", "чтен", "прочита"],
];
function words(s: string) {
  return (
    s
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}
function related(q: string) {
  const terms = words(q);
  const expanded = vocabulary
    .filter((g) => terms.some((t) => g.some((x) => t.startsWith(x))))
    .flat();
  return [...new Set([...terms, ...expanded])].slice(0, 40);
}
function fetchText(
  root: string,
  path: string,
  resolved = safePath(root, path),
) {
  const text = textFile(readChecked(resolved, MAX));
  return { text: redact(text), hash: sha(text) };
}
const watchers: FSWatcher[] = [];
let dirty = true,
  previousScope = "",
  lastRead = 0,
  previousSkipped = 0;
function invalidate() {
  dirty = true;
}
function refresh(root: string, path: string, allowCached: boolean) {
  if (
    allowCached &&
    !dirty &&
    previousScope === path &&
    Date.now() - lastRead < 5000
  )
    return { skipped: previousSkipped, changes: 0, cached: true };
  for (const w of watchers) w.close();
  watchers.length = 0;
  dirty = false;
  const deadline = Date.now() + 14000;
  const seen = new Set<string>();
  let skipped = 0,
    bytes = 0,
    visits = 0,
    changes = 0;
  function visit(p: string, depth: number) {
    if (depth > 32 || ++visits > 20000 || Date.now() > deadline) {
      skipped++;
      return;
    }
    try {
      const resolved = safePath(root, p);
      const st = lstatSync(resolved, { bigint: true });
      if (st.isDirectory()) {
        if (watchers.length < 512) {
          try {
            watchers.push(
              watch(resolved, { persistent: false }, invalidate).on(
                "error",
                invalidate,
              ),
            );
          } catch {
            dirty = true;
          }
        } else dirty = true;
        for (const entry of readdirSync(resolved, { withFileTypes: true })) {
          if (
            ["node_modules", ".git", ".venv", "__pycache__"].includes(
              entry.name,
            )
          )
            continue;
          if (visits >= 20000 || Date.now() > deadline) {
            skipped++;
            break;
          }
          visit(p === "." ? entry.name : p + "/" + entry.name, depth + 1);
        }
        return;
      }
      if (
        !st.isFile() ||
        st.size > BigInt(MAX) ||
        bytes + Number(st.size) > 12 * 1024 * 1024
      ) {
        skipped++;
        return;
      }
      bytes += Number(st.size);
      const stamp = [st.ino, st.mtimeNs, st.ctimeNs, st.size].join(":");
      const prev = cache.get(p);
      if (prev?.stamp !== stamp) {
        const fresh = fetchText(root, p, resolved);
        if (prev) remove.run(prev.row);
        const tokens = words(p + " " + fresh.text).join(" ");
        const row = Number(insert.run(p, fresh.text, tokens).lastInsertRowid);
        cache.set(p, { path: p, ...fresh, stamp, row });
        changes++;
      }
      seen.add(p);
    } catch {
      skipped++;
    }
  }
  table.exec("BEGIN");
  try {
    visit(path, 0);
    for (const p of cache.keys())
      if (!seen.has(p)) {
        remove.run(cache.get(p)!.row);
        cache.delete(p);
        changes++;
      }
    table.exec("COMMIT");
  } catch (e) {
    table.exec("ROLLBACK");
    cache.clear();
    table.exec("DELETE FROM docs");
    throw e;
  }
  previousScope = path;
  previousSkipped = skipped;
  lastRead = Date.now();
  if (path !== "." || Date.now() > deadline) dirty = true;
  return { skipped, changes, cached: false };
}
function select(q: string, semantic: boolean) {
  const terms = semantic ? related(q) : words(q).slice(0, 16);
  if (!terms.length) return [...cache.keys()];
  const expr = terms
    .map((t) => '"' + t + '"*')
    .join(semantic ? " OR " : " AND ");
  const rows = table
    .prepare(
      "SELECT path FROM docs WHERE docs MATCH ? ORDER BY bm25(docs,0,1,2),path LIMIT 256",
    )
    .all(expr);
  return rows.map((r) => String(r.path));
}
function search(req: Work) {
  const semantic = req.kind === "semantic";
  const candidates = select(req.query, semantic);
  const terms = related(req.query);
  const hits: Hit[] = [];
  for (const path of candidates) {
    const source = cache.get(path)!;
    const lines = source.text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const exact = lines[i].toLowerCase().includes(req.query.toLowerCase());
      if (
        !exact &&
        !(semantic && terms.some((t) => lines[i].toLowerCase().includes(t)))
      )
        continue;
      hits.push({ path, line: i + 1, tag: exact ? "literal" : "related" });
      if (hits.length >= 100) return { hits, partial: true };
    }
  }
  return { hits, partial: candidates.length >= 256 };
}
export async function scanProject(req: Work): Promise<string> {
  const byPosition = req.line !== undefined && req.column !== undefined;
  const text = req.kind === "semantic" || req.kind === "search";
  let { skipped, changes, cached } = refresh(
    req.root,
    byPosition ? "." : req.path,
    text,
  );
  let { hits, partial } = text
    ? search(req)
    : await (await import("./language.js")).lookup(req, [...cache.values()]);
  if (cached && !hits.length) {
    ({ skipped, changes, cached } = refresh(req.root, req.path, false));
    ({ hits, partial } = search(req));
  }
  const checked = new Map<string, string[]>();
  const result: string[] = [];
  let stale = 0;
  for (const h of hits.slice(0, 100)) {
    if (!checked.has(h.path)) {
      try {
        const fresh = fetchText(req.root, h.path);
        if (
          fresh.hash !== cache.get(h.path)?.hash ||
          fresh.text !== cache.get(h.path)?.text
        )
          throw Error();
        checked.set(h.path, fresh.text.split(/\r?\n/));
      } catch {
        dirty = true;
        stale++;
        continue;
      }
    }
    const line = checked.get(h.path)![h.line - 1];
    if (line !== undefined)
      result.push(
        h.path +
          ":" +
          h.line +
          (h.column ? ":" + h.column : "") +
          ": " +
          line.slice(0, 500) +
          (h.tag ? " [" + h.tag + "]" : ""),
      );
  }
  if (cached && stale) return scanProject(req);
  if (!result.length && !partial && !skipped && !stale) return "";
  const caveat =
    req.kind === "semantic"
      ? "BM25 + local concept vocabulary"
      : text
        ? "FTS5 token prefix candidates"
        : "snapshot symbols";
  return [
    caveat +
      (cached ? " (warm snapshot)" : "") +
      " • indexed " +
      cache.size +
      " • updated " +
      changes +
      " • skipped " +
      skipped +
      " • stale " +
      stale +
      (skipped || stale || partial || hits.length > 100 ? " • partial" : ""),
    ...result,
  ].join("\n");
}
