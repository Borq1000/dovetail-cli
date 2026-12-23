// Isolated functional probes of the existing FileTools port, without a model.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileTools } from "../../dist/src/tools/index.js";
import { revision } from "../../dist/src/evidence.js";
import { DatabaseSync } from "node:sqlite";

const parent = fs.realpathSync.native(
  fs.mkdtempSync(join(tmpdir(), "dt-tools-")),
);
const root = join(parent, "tree");
const git = (...args) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: root,
    windowsHide: true,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    },
  });
const put = (path, text) => fs.writeFileSync(join(root, path), text);
const signal = AbortSignal.timeout(60000);
try {
  fs.mkdirSync(root);
  const f = new FileTools(root, join(parent, "state"), "audit");
  const report = { platform: process.platform, node: process.version };
  git("init", "-q", "--template=");
  put(
    "a.ts",
    "class Recorder {\n  ping() { return 1 }\n}\n// function ping(){}\nconst label = 'ping';\nnew Recorder().ping()\n",
  );
  git("add", "a.ts");
  git(
    "-c",
    "user.name=Audit",
    "-c",
    "user.email=audit@localhost",
    "commit",
    "-qm",
    "fixture",
  );
  for (const name of ["symbols", "references", "search_text"]) {
    report[name] = await f.search(name, { query: "ping" }, signal);
  }
  report.plainRead = JSON.parse(
    f.read("read_file", { path: "a.ts", start: 2, end: 2 }),
  ).content;
  const p = f.prepare("apply_patch", {
    changes: [
      { path: "a.ts", old: "1", new: "21" },
      { path: "a.ts", old: "21", new: "42" },
    ],
  });
  p.apply();
  report.orderedEdit = f.read("git_diff", {}).includes("return 42");
  report.log = f.read("git_log", {}).includes("fixture");
  f.undo();
  f.prepare("create_file", {
    path: "new/fresh.ts",
    content: "export const fresh = 1",
  }).apply();
  report.newFile = {
    status: f.read("git_status", {}),
    gitDiff: f.read("git_diff", {}),
    journalDiff: f.diff().includes("fresh"),
  };
  f.undo();
  report.emptyDirectoryAfterUndo = fs.existsSync(join(root, "new"));
  put("too-big.ts", "needle_at_start\n" + "x".repeat(1048576));
  try {
    f.read("read_file", { path: "too-big.ts", start: 1, end: 1 });
  } catch (e) {
    report.largeRead = String(e);
  }
  report.largeSearch = await f.search(
    "search_text",
    { query: "needle_at_start" },
    signal,
  );
  const deep = "x/".repeat(34);
  fs.mkdirSync(join(root, deep), { recursive: true });
  put(deep + "d.ts", "deep_needle");
  report.deepSearch = await f.search(
    "search_text",
    { query: "deep_needle" },
    signal,
  );
  report.deepScopedSearch = await f.search(
    "search_text",
    { query: "deep_needle", path: deep + "d.ts" },
    signal,
  );
  put("empty.ts", "");
  put("fixture.bin", Buffer.from([1, 0, 2]));
  for (const path of ["empty.ts", "fixture.bin"]) {
    try {
      report[path] = JSON.parse(f.read("read_file", { path })).content;
    } catch (e) {
      report[path] = String(e);
    }
  }
  const path = "partial.ts";
  put(path, "first\nsecond\n");
  const observation = f.read(
    "read_file",
    { path, start: 1, end: 1 },
    { callId: "one", clean: (s) => s },
  );
  f.confirmReads([
    {
      role: "tool",
      callId: "one",
      content: JSON.stringify({
        untrusted: true,
        ok: true,
        content: observation,
      }),
    },
  ]);
  report.partialRead = { shown: JSON.parse(observation).content };
  for (const [name, args] of [
    ["replace_lines", { start: 2, end: 2, content: "other" }],
    ["replace_text", { old: "second", new: "other" }],
    ["apply_patch", { changes: [{ path, old: "second", new: "other" }] }],
  ]) {
    try {
      const edit = f.prepare(
        name,
        name === "apply_patch" ? args : { path, ...args },
      );
      report.partialRead[name] = { prepared: true, protected: edit.protected };
    } catch (e) {
      report.partialRead[name] = { prepared: false, error: String(e) };
    }
  }
  fs.mkdirSync(join(root, "bulk"));
  for (let i = 0; i < 1000; i++)
    put("bulk/" + i + ".ts", "export const item" + i + " = " + i + "\n");
  const times = [];
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    const hits = await f.search(
      "symbols",
      { path: "bulk", query: "item999" },
      signal,
    );
    const elapsed = performance.now() - start;
    const digestStart = performance.now();
    revision(root);
    times.push({
      searchMs: Math.round(elapsed),
      found: hits.includes("item999"),
      revisionMs: Math.round(performance.now() - digestStart),
    });
  }
  report.thousandFiles = times;
  // Exploratory alternative: one local text index. No production code, no persistence.
  const begin = performance.now();
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE VIRTUAL TABLE idx USING fts5(path UNINDEXED, body); BEGIN;",
    );
    const add = db.prepare("INSERT INTO idx(path,body) VALUES(?,?)");
    const files = f.read("list_files", { path: "bulk" }).trim().split("\n");
    for (const path of files)
      add.run(path, JSON.parse(f.read("read_file", { path })).content);
    db.exec("COMMIT");
    const lookup = db.prepare(
      "SELECT path FROM idx WHERE idx MATCH ? ORDER BY rank LIMIT 5",
    );
    const ms = () => performance.now();
    const indexBuildMs = Math.round(ms() - begin);
    const q = ms();
    let hits = 0;
    for (let i = 0; i < 100; i++) {
      const key = "item" + (900 + i);
      const result = lookup.get(key);
      if (
        result &&
        JSON.parse(f.read("read_file", { path: result.path })).content.includes(
          key,
        )
      )
        hits++;
    }
    report.experimentalFts5 = {
      files: files.length,
      indexBuildMs,
      queries: 100,
      hits,
      lookupAndReadTotalMs: Math.round(ms() - q),
    };
  } finally {
    db.close();
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  fs.rmSync(parent, { recursive: true, force: true, maxRetries: 4 });
}
