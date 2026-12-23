import {
  setImmediate as yieldLoop,
  setTimeout as wait,
} from "node:timers/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, lstatSync, watch, type FSWatcher } from "node:fs";
import {
  safePath,
  redact,
  readChecked,
  maskedSource,
} from "../security/path.js";
import { textFile, sha, MAX } from "../tools/files.js";
import type { Work } from "./index.js";
export interface Source {
  path: string;
  text: string;
  code?: string;
  unsupportedPositions?: boolean;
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
): Pick<Source, "text" | "hash" | "code" | "unsupportedPositions"> {
  const text = textFile(readChecked(resolved, MAX));
  if (/\.(?:[cm]?[jt]sx?|py|go)$/i.test(path)) {
    // Keep coordinates consistent with read_file, including its BOM removal.
    const source = text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
    if (/[\r\u2028\u2029]/.test(source))
      return {
        text: redact(source),
        hash: sha(text),
        unsupportedPositions: true,
      };
    return { ...maskedSource(source), hash: sha(text) };
  }
  return { text: redact(text), hash: sha(text) };
}
function sourceBytes(file: Pick<Source, "text" | "code">) {
  return (
    Buffer.byteLength(file.text) +
    (file.code ? Buffer.byteLength(file.code) : 0)
  );
}
const watchers = new Map<string, FSWatcher>();
const pending: string[] = [];
const priority = new Set<string>();
const omitted = new Set<string>();
const ignored = new Set(["node_modules", ".git", ".venv", "__pycache__"]);
let previousScope = "",
  lastRead = 0,
  bytes = 0,
  detached = false,
  overflow = false,
  stalePolicy = false,
  policyStamp = "",
  revision = 0;
const maxEntries = 125000;
const pageSize = 4096;
function ignoreStamp(root: string) {
  const file = lstatSync(join(root, ".dovetailignore"), {
    bigint: true,
    throwIfNoEntry: false,
  });
  return file
    ? [
        file.dev,
        file.ino,
        file.nlink,
        file.size,
        file.mtimeNs,
        file.ctimeNs,
      ].join(":")
    : "";
}
function reset() {
  for (const w of watchers.values()) w.close();
  watchers.clear();
  priority.clear();
  omitted.clear();
  pending.length = 0;
  cache.clear();
  table.exec("DELETE FROM docs");
  bytes = 0;
  lastRead = 0;
  previousScope = "";
  detached = overflow = stalePolicy = false;
  revision++;
}
function requestChange(path: string) {
  if (priority.size >= 4096) {
    stalePolicy = true;
    return;
  }
  priority.add(path);
}
function observe(p: string, resolved: string) {
  if (watchers.has(p)) return;
  if (watchers.size >= 512) {
    detached = true;
    return;
  }
  const epoch = revision;
  try {
    watchers.set(
      p,
      watch(resolved, { persistent: false }, (_event, file) => {
        if (revision !== epoch) return;
        if (!file || file === "." || file === ".." || /[\\/]/.test(file)) {
          stalePolicy = true;
          return;
        }
        if (ignored.has(file)) return;
        if (p === "." && file === ".dovetailignore") {
          stalePolicy = true;
          return;
        }
        const path = p === "." ? file : p + "/" + file;
        // On Windows a child read/write may also emit a metadata notification
        // for the containing directory on its parent watcher. Restarting on
        // that notification would discard the cursor on every page.
        if (watchers.has(path)) {
          if (_event === "rename") stalePolicy = true;
          return;
        }
        requestChange(path);
      }).on("error", () => {
        if (epoch === revision) detached = true;
      }),
    );
  } catch {
    detached = true;
  }
}
function refresh(
  root: string,
  path: string,
  position?: string,
  onlyChanges = false,
) {
  const deadline = Date.now() + 3000;
  const stamp = ignoreStamp(root);
  if (
    stalePolicy ||
    path !== previousScope ||
    policyStamp !== stamp ||
    (!pending.length && Date.now() - lastRead > 30000)
  ) {
    reset();
    policyStamp = stamp;
    previousScope = path;
    pending.push(path);
  }
  if (position) requestChange(position);
  // Non-root scopes may refer to a single file or lack a parent watcher.
  if (path !== "." && !watchers.has(path)) requestChange(path);
  let changes = 0,
    visits = 0;
  function evict(p: string) {
    const prev = cache.get(p);
    if (prev) {
      remove.run(prev.row);
      bytes -= sourceBytes(prev);
      cache.delete(p);
      changes++;
    }
  }
  function visit(p: string, changed: boolean) {
    visits++;
    try {
      if (p.split("/").length > 33) throw Error();
      const resolved = safePath(root, p);
      const st = lstatSync(resolved, { bigint: true });
      if (st.isDirectory()) {
        evict(p);
        omitted.delete(p);
        if (watchers.has(p)) return;
        observe(p, resolved);
        const entries = readdirSync(resolved);
        for (let i = entries.length - 1; i >= 0; i--) {
          if (ignored.has(entries[i])) continue;
          if (
            pending.length + cache.size + omitted.size + watchers.size >=
            maxEntries
          ) {
            overflow = true;
            break;
          }
          pending.push(p === "." ? entries[i] : p + "/" + entries[i]);
        }
        return;
      }
      if (!st.isFile() || st.size > BigInt(MAX)) throw Error();
      const stamp = [st.ino, st.mtimeNs, st.ctimeNs, st.size].join(":");
      const prev = cache.get(p);
      if (!changed && prev?.stamp === stamp) return;
      const fresh = fetchText(root, p, resolved);
      if (
        prev &&
        prev.hash === fresh.hash &&
        prev.text === fresh.text &&
        prev.code === fresh.code
      ) {
        prev.stamp = stamp;
        return;
      }
      evict(p);
      const size = sourceBytes(fresh);
      if (bytes + size > 12 * 1024 * 1024 || cache.size >= maxEntries)
        throw Error();
      const tokens = words(p + " " + fresh.text).join(" ");
      const row = Number(insert.run(p, fresh.text, tokens).lastInsertRowid);
      cache.set(p, { path: p, ...fresh, stamp, row });
      bytes += size;
      omitted.delete(p);
      changes++;
    } catch (e) {
      evict(p);
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        omitted.delete(p);
        return;
      }
      if (omitted.size >= maxEntries) overflow = true;
      else omitted.add(p);
    }
  }
  table.exec("BEGIN");
  try {
    // Drain changes before normal traversal, including files beyond the cursor.
    for (const name of priority) {
      if (Date.now() > deadline || visits >= pageSize) break;
      priority.delete(name);
      visit(name, true);
    }
    while (
      !onlyChanges &&
      pending.length &&
      visits < pageSize &&
      Date.now() <= deadline
    )
      visit(pending.pop()!, false);
    table.exec("COMMIT");
  } catch (e) {
    table.exec("ROLLBACK");
    reset();
    throw e;
  }
  if (!pending.length && visits) lastRead = Date.now();
  if (stamp !== ignoreStamp(root)) {
    reset();
    throw Error("Read policy changed");
  }
  return {
    changes,
    skipped: omitted.size,
    cached: !visits,
    pending: pending.length + priority.size,
    incomplete: detached || overflow || stalePolicy,
  };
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
function excerpt(line: string, column = 1, code?: string) {
  if (line.length <= 500) return line;
  // Use only the fully redacted text for output, even when truncating it.
  const offset = code ? redact(code.slice(0, column - 1)).length : column - 1;
  let start = Math.min(line.length - 499, Math.max(0, offset - 120));
  if (/[\uDC00-\uDFFF]/.test(line.charAt(start))) start--;
  let end = start + (start ? 499 : 500);
  if (/[\uD800-\uDBFF]/.test(line.charAt(end - 1))) end--;
  return (start ? "…" : "") + line.slice(start, end);
}
function verifiedText(root: string, path: string) {
  const fresh = fetchText(root, path);
  const indexed = cache.get(path);
  if (
    !indexed ||
    fresh.hash !== indexed.hash ||
    fresh.text !== indexed.text ||
    fresh.code !== indexed.code
  )
    throw Error("Stale location");
  return fresh;
}
export async function scanProject(req: Work): Promise<string> {
  const byPosition = req.line !== undefined && req.column !== undefined;
  const text = req.kind === "semantic" || req.kind === "search";
  // Windows may enqueue a watch notification after the query message. Give
  // the I/O queue a turn before using a warm index and after a blocking page.
  if (watchers.size) {
    await yieldLoop();
    await wait(2);
  }
  const scope = byPosition ? "." : req.path;
  let page = refresh(req.root, scope, byPosition ? req.path : undefined);
  if (!page.cached) {
    await yieldLoop();
    await wait(2);
    if (priority.size || stalePolicy) {
      const late = refresh(req.root, scope, undefined, true);
      page = { ...late, cached: false, changes: page.changes + late.changes };
    }
  }
  const { skipped, changes, cached, pending: remaining, incomplete } = page;
  const { hits, partial } = text
    ? search(req)
    : await (await import("./language.js")).lookup(req, [...cache.values()]);
  const locations: {path:string;line:number;hash:string}[] = [];
  const checked = new Map<string, string[]>();
  const masked = new Map<string, string[]>();
  const result: string[] = [];
  let stale = 0;
  for (const h of hits.slice(0, 100)) {
    if (!checked.has(h.path)) {
      try {
        const fresh = verifiedText(req.root, h.path);
        checked.set(h.path, fresh.text.split(/\r?\n/));
        if (!text && fresh.code) masked.set(h.path, fresh.code.split("\n"));
      } catch {
        requestChange(h.path);
        if (byPosition && h.path === req.path) throw Error("Stale location");
        stale++;
        continue;
      }
    }
    const line = checked.get(h.path)![h.line - 1];
    if(req.locations && line !== undefined){
      if(redact(h.path)===h.path && h.path.length<=512 &&
        !/[\r\u2028\u2029]/.test(cache.get(h.path)!.text.replaceAll("\r\n","\n"))){
        locations.push({path:h.path,line:h.line,hash:cache.get(h.path)!.hash});
      }
      continue;
    }
    if (line !== undefined)
      result.push(
        h.path +
          ":" +
          h.line +
          (h.column ? ":" + h.column : "") +
          ": " +
          excerpt(line, h.column, masked.get(h.path)?.[h.line - 1]) +
          (h.tag ? " [" + h.tag + "]" : ""),
      );
  }
  // Go-to-definition need not include the document under the cursor.
  if (byPosition && !checked.has(req.path)) verifiedText(req.root, req.path);
  if (cached && stale) return scanProject(req);
  if (req.locations) return JSON.stringify(locations.slice(0, 40));
  if (
    !result.length &&
    !partial &&
    !skipped &&
    !stale &&
    !remaining &&
    !incomplete
  )
    return "";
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
      " • pending " +
      remaining +
      " • updated " +
      changes +
      " • skipped " +
      skipped +
      " • stale " +
      stale +
      (skipped ||
      stale ||
      partial ||
      hits.length > 100 ||
      remaining ||
      incomplete
        ? " • partial"
        : ""),
    ...result,
  ].join("\n");
}
