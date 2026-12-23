import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dropIndex, queryProject } from "../src/intelligence/index.js";
import { SnapshotServer, lookup } from "../src/intelligence/language.js";
import { maskedSource, redact } from "../src/security/path.js";

const source = (path: string, text: string) => ({
  path,
  text,
  hash: "v1",
  row: 1,
  stamp: "",
});
const project = [
  source(
    "lib.ts",
    "export function ping(value: number) { return value }\nping(1)",
  ),
  source("api.ts", "export { ping as call } from './lib.js'"),
  source(
    "app #1.js",
    [
      "import { call as run } from './api.js'",
      "const icon = '🌲'; run(2)",
      "function local(run) { return run(3) }",
      "class Other { run(){} }",
      "new Other().run()",
      "const label = 'run' // run",
    ].join("\r\n"),
  ),
];
const expected = [
  "lib.ts:1:17",
  "lib.ts:2:1",
  "api.ts:1:10",
  "api.ts:1:18",
  "app #1.js:1:10",
  "app #1.js:1:18",
  "app #1.js:2:20",
].sort();
const coordinates = (hits: Awaited<ReturnType<typeof lookup>>["hits"]) =>
  hits.map((h) => [h.path, h.line, h.column].join(":")).sort();

test("F171 references follow re-exports from either end and distinguish local bindings", async () => {
  const refs = async (
    path: string,
    line: number,
    column: number,
    query: string,
  ) => {
    const result = await lookup(
      { root: ".", kind: "references", path, line, column, query },
      project,
    );
    assert.equal(result.partial, false);
    assert.ok(result.hits.every((h) => h.tag === "TS language service"));
    return coordinates(result.hits);
  };
  assert.deepEqual(await refs("lib.ts", 1, 17, "ping"), expected);
  assert.deepEqual(await refs("app #1.js", 2, 20, "run"), expected);
  assert.deepEqual(await refs("app #1.js", 2, 21, ""), expected);
  assert.deepEqual(await refs("app #1.js", 3, 30, "run"), [
    "app #1.js:3:16",
    "app #1.js:3:30",
  ]);
  assert.deepEqual(await refs("app #1.js", 4, 15, "run"), [
    "app #1.js:4:15",
    "app #1.js:5:13",
  ]);
  const byName = await lookup(
    { root: ".", kind: "references", path: ".", query: "run" },
    project,
  );
  assert.ok(byName.hits.every((h) => h.tag === "syntax occurrence"));
  assert.deepEqual(coordinates(byName.hits), [
    "app #1.js:1:18",
    "app #1.js:2:20",
    "app #1.js:3:16",
    "app #1.js:3:30",
    "app #1.js:4:15",
    "app #1.js:5:13",
  ]);
});

test("F183 local LSP validates URI and UTF-16 ranges, honors includeDeclaration from a use site", (t) => {
  const server = new SnapshotServer(project);
  t.after(() => server.dispose());
  const request = (method: string, params?: unknown) => {
    const response = server.request({ jsonrpc: "2.0", id: 12, method, params });
    assert.equal(response.id, 12);
    return response.result;
  };
  const textDocument = { uri: "file:///workspace/app%20%231.js" };
  const position = { line: 1, character: 19 };
  assert.throws(
    () => request("textDocument/definition", { textDocument, position }),
    /initialized/,
  );
  assert.deepEqual(request("initialize"), {
    capabilities: {
      positionEncoding: "utf-16",
      workspaceSymbolProvider: true,
      documentSymbolProvider: true,
      definitionProvider: true,
      referencesProvider: true,
    },
  });
  assert.deepEqual(
    request("textDocument/definition", { textDocument, position }),
    [
      {
        uri: "file:///workspace/lib.ts",
        range: {
          start: { line: 0, character: 16 },
          end: { line: 0, character: 20 },
        },
      },
    ],
  );
  const usages = request("textDocument/references", {
    textDocument,
    position,
    context: { includeDeclaration: false },
  }) as {
    uri: string;
    range: { start: { line: number; character: number } };
  }[];
  assert.deepEqual(
    usages
      .map((x) =>
        [
          decodeURIComponent(x.uri.slice("file:///workspace/".length)),
          x.range.start.line + 1,
          x.range.start.character + 1,
        ].join(":"),
      )
      .sort(),
    ["api.ts:1:10", "app #1.js:1:10", "app #1.js:2:20", "lib.ts:2:1"],
  );
  for (const method of [
    "textDocument/references",
    "textDocument/documentSymbol",
    "textDocument/definition",
  ])
    for (const uri of [
      "file:///tmp/other.ts",
      "file:///workspace/%2e%2e/lib.ts",
      "file:///workspace/absent.js",
    ])
      assert.throws(
        () => request(method, { textDocument: { uri }, position }),
        /Unknown LSP document/,
      );
  for (const p of [
    { line: -1, character: 0 },
    { line: 1, character: 19.2 },
    { line: 1, character: 26 },
    { line: 6, character: 0 },
  ])
    assert.throws(
      () => request("textDocument/references", { textDocument, position: p }),
      /position/,
    );
  for (const p of [
    { line: 1, character: 22 },
    { line: 5, character: 15 },
    { line: 5, character: 23 },
  ])
    assert.deepEqual(
      request("textDocument/references", { textDocument, position: p }),
      [],
    );
});

test("F183 usage-only results exclude overload signatures and preserve assignments", (t) => {
  const server = new SnapshotServer([
    source(
      "over.ts",
      [
        "function id(a: number): number;",
        "function id(a: string): string;",
        "function id(a: any) { return a }",
        "let n = id(1);",
        "n = id(2);",
        "id('hello');",
      ].join("\n"),
    ),
  ]);
  t.after(() => server.dispose());
  server.request({ jsonrpc: "2.0", method: "initialize", id: 1 });
  const usages = (character: number) => {
    const response = server.request({
      jsonrpc: "2.0",
      id: 2,
      method: "textDocument/references",
      params: {
        textDocument: { uri: "file:///workspace/over.ts" },
        position: { line: 4, character },
        context: { includeDeclaration: false },
      },
    });
    return (response.result as { range: { start: { line: number } } }[]).map(
      (r) => r.range.start.line,
    );
  };
  assert.deepEqual(usages(4), [3, 4, 5]);
  assert.deepEqual(usages(0), [4]);
});

test("F183 excluded modules do not turn import clauses into resolved definitions", async () => {
  const files = [
    source("client.ts", "import {launch} from './missing.js'\nlaunch()"),
  ];
  const result = await lookup(
    {
      root: ".",
      kind: "definition",
      path: "client.ts",
      line: 2,
      column: 1,
      query: "launch",
    },
    files,
  );
  assert.deepEqual(result, { hits: [], partial: true });
  const dynamic = await lookup(
    {
      root: ".",
      kind: "references",
      path: "dynamic.js",
      line: 1,
      column: 36,
      query: "ping",
    },
    [
      ...project,
      source("dynamic.js", "export const site = thing => thing.ping();"),
    ],
  );
  assert.deepEqual(dynamic, { hits: [], partial: true });
});

test("F171 F183 large snapshots retain the target, imports, consumers and explicit partial coverage", async () => {
  const snapshot = [
    ...Array.from({ length: 1510 }, (_, i) =>
      source("f" + i + ".ts", "export {}"),
    ),
    ...project,
    source("tail.ts", "export const atTheTail = 1"),
  ];
  for (const [file, line, column] of [
    ["lib.ts", 1, 17],
    ["app #1.js", 2, 20],
  ] as const) {
    const refs = await lookup(
      { root: ".", kind: "references", path: file, line, column, query: "" },
      snapshot,
    );
    assert.equal(refs.partial, true);
    assert.deepEqual(coordinates(refs.hits), expected);
  }
  const symbols = await lookup(
    { root: ".", kind: "symbol", path: ".", query: "atthetail" },
    snapshot,
  );
  assert.equal(symbols.partial, true);
  assert.deepEqual(coordinates(symbols.hits), ["tail.ts:1:14"]);
});

function workspace(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-lsp-")));
  t.after(() => {
    dropIndex(root);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

test("F182 worker preserves one-based coordinates across BOM, masking, long lines and stale edits", async (t) => {
  const root = workspace(t);
  const path = "source.ts";
  const prefix =
    "/*" +
    "x".repeat(900000) +
    "*/ const password = 'MASK_ME_123456789'; const icon = '🌲'; ";
  const write = (name: string) =>
    writeFileSync(
      join(root, path),
      "\uFEFF" + prefix + "function " + name + "() {}\r\n" + name + "()\r\n",
    );
  write("ping");
  const opts = { path, authorize: () => true };
  const column = prefix.length + "function ".length + 1;
  const find = (name: string) =>
    queryProject(root, "references", name, { ...opts, line: 1, column });
  const refs = await find("ping");
  assert.ok(refs.includes("source.ts:1:" + column + ": …"));
  assert.match(refs, /function ping\(\)/);
  assert.match(refs, /source.ts:2:1:/);
  assert.doesNotMatch(refs, /MASK_ME/);
  assert.ok(refs.length < 1024);
  await assert.rejects(
    queryProject(root, "references", "ping", { ...opts, line: 1 }),
  );
  await assert.rejects(find("pi"));
  write("pingNow");
  await assert.rejects(find("ping"));
  assert.match(await find("pingNow"), /source.ts:2:1: pingNow/);
  writeFileSync(join(root, path), "export const hidden = 1\rhidden");
  await assert.rejects(
    queryProject(root, "references", "hidden", {
      ...opts,
      line: 1,
      column: 14,
    }),
  );
  const unsupported = await queryProject(root, "symbol", "hidden", opts);
  assert.match(unsupported, /partial/);
  assert.doesNotMatch(unsupported, /source\.ts:/);
});

test("F183 masked snapshots preserve coordinates only with equivalent public redaction", () => {
  const raw = 'const password = "MASK_ME"; const value = 42;';
  const result = maskedSource(raw);
  assert.equal(result.text, 'const password = "[redacted]"; const value = 42;');
  assert.equal(result.code?.indexOf("value"), raw.indexOf("value"));
  for (const text of [
    raw,
    "const token='MASK_ME_LONG_VALUE';",
    "https://a:MASK_ME@localhost/",
    "Basic MASK_ME",
    "sk-1234567890MASK_ME",
    "-----BEGIN PRIVATE KEY-----\nMASK_ME",
    "const password = '\x1b[2JMASK_ME';",
  ]) {
    const snapshot = maskedSource(text);
    assert.doesNotMatch(JSON.stringify(snapshot), /MASK_ME/);
    assert.equal(snapshot.text, redact(text));
    if (snapshot.code !== undefined) {
      assert.equal(snapshot.code.length, text.length);
      assert.equal(redact(snapshot.code), snapshot.text);
    } else assert.equal(snapshot.unsupportedPositions, true);
  }
});

test("F171 CLI resolves a quoted reference location containing spaces", (t) => {
  const root = workspace(t),
    home = workspace(t);
  for (const f of project) writeFileSync(join(root, f.path), f.text);
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const run = (args: string[], input = "") => {
    const proc = spawnSync(process.execPath, [cli, ...args], {
      cwd: root,
      env: { ...process.env, DOVETAIL_HOME: home },
      input,
      encoding: "utf8",
      timeout: 45000,
    });
    assert.equal(proc.status, 0, proc.stdout + proc.stderr);
    return proc.stdout;
  };
  run(["trust", "--root", "."]);
  const out = run(["--plain"], '/references "app #1.js:2:20"\n/exit\n');
  for (const location of expected) assert.ok(out.includes(location + ":"), out);
  assert.doesNotMatch(out, /app #1\.js:[3-6]:|syntax occurrence/);
});
