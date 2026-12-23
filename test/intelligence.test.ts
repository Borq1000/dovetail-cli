import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  queryProject,
  dropIndex,
  type QueryKind,
} from "../src/intelligence/index.js";
function project(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-intel-")));
  t.after(() => {
    dropIndex(root);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const put = (p: string, s: string | Buffer) =>
    writeFileSync(join(root, p), s);
  const ask = (kind: QueryKind, q: string, options: object = {}) =>
    queryProject(root, kind, q, { authorize: () => true, ...options });
  return { root, put, ask };
}
test("F180 F184 bounded index refresh, exact names and semantic ranking, path exclusion and revocation", async (t) => {
  const { root, ask, put } = project(t);
  put("a.ts", "export function authenticateUser(){return true}");
  put(".env", "authenticateUser CANARY");
  put("hide.ts", "authenticateUser CANARY");
  put(".dovetailignore", "hide.ts");
  assert.match(await ask("search", "authenticateUser"), /a.ts:1/);
  assert.doesNotMatch(
    await ask("search", "authenticateUser"),
    /CANARY|hide.ts|\.env/,
  );
  assert.match(await ask("semantic", "login"), /authenticateUser/);
  put("a.ts", "const alias = 1");
  assert.doesNotMatch(await ask("search", "authenticateUser"), /a.ts:1/);
  renameSync(join(root, "a.ts"), join(root, "b.ts"));
  assert.match(await ask("search", "alias"), /b.ts:1/);
  await assert.rejects(
    ask("search", "alias", { authorize: () => false }),
    /revoked/,
  );
  put(".dovetailignore", "hide.ts\nb.ts");
  assert.doesNotMatch(await ask("search", "alias"), /b.ts/);
});
test("F182 F183 method symbols exclude comments, declarations follow imports by position with UTF-16 columns", async (t) => {
  const { ask, put } = project(t);
  put(
    "api.ts",
    "export class Recorder {\n  ping(){}\n}\n// function ping(){}\nconst label = 'ping';",
  );
  put("other.ts", "export class Other {ping(){}}");
  put(
    "app.ts",
    "import {Recorder as R} from './api'\nconst icon='🌳';new R().ping()",
  );
  const symbols = await ask("symbol", "ping");
  assert.match(symbols, /api.ts:2/);
  assert.doesNotMatch(symbols, /label|function ping/);
  const refs = await ask("references", "ping", {
    path: "api.ts",
    line: 2,
    column: 3,
  });
  assert.match(refs, /app.ts:2/);
  assert.doesNotMatch(refs, /other.ts|label/);
  const link = await ask("definition", "", {
    path: "app.ts",
    line: 2,
    column: 25,
  });
  assert.match(link, /api.ts:2/);
});
test("F180 oversized, binary, inaccessible and deep inputs declare incomplete coverage", async (t) => {
  const { root, put, ask } = project(t);
  put("big.ts", "x".repeat(1_048_577));
  put("bad.ts", Buffer.of(0));
  mkdirSync(join(root, ...Array(38).fill("d")), { recursive: true });
  assert.match(await ask("search", "marker"), /partial/);
  await assert.rejects(ask("search", "x", { path: "../private" }));
});

test("F181 native grammar queries in Python and Go exclude string literals and comments", async (t) => {
  const { put, ask } = project(t);
  put(
    "hello.py",
    "def greeting():\n    return 'def greeting'\n# def greeting():",
  );
  put("test.go", "package main\nfunc greeting(){}\n// func greeting(){}");
  const out = await ask("symbol", "greeting");
  assert.match(out, /hello.py:1/);
  assert.match(out, /test.go:2/);
  assert.doesNotMatch(out, /:3:/);
});
import { crc32, deflateSync } from "node:zlib";
function zip(name: string, s: string) {
  const key = Buffer.from(name),
    data = Buffer.from(s),
    entry = Buffer.alloc(30),
    central = Buffer.alloc(46),
    end = Buffer.alloc(22);
  entry.writeUInt32LE(0x04034b50);
  entry.writeUInt16LE(20, 4);
  entry.writeUInt32LE(crc32(data), 14);
  entry.writeUInt32LE(data.length, 18);
  entry.writeUInt32LE(data.length, 22);
  entry.writeUInt16LE(key.length, 26);
  central.writeUInt32LE(0x02014b50);
  entry.copy(central, 6, 4);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + key.length, 12);
  end.writeUInt32LE(entry.length + key.length + data.length, 16);
  return Buffer.concat([entry, key, data, central, key, end]);
}
test("F187 F189 F190 ZIP validation, DOCX and PPTX text, XML injection blocked, formulas inert", async (t) => {
  const { ask, put } = project(t);
  const read = (path: string) => ask("document", "", { path });
  put("safe.zip", zip("hello.txt", "marker"));
  assert.match(await read("safe.zip"), /hello.txt/);
  put("blocked.zip", zip("../escape", "a"));
  await assert.rejects(read("blocked.zip"));
  put("unsafe.docx", zip("word/document.xml", "<!DOCTYPE x><x/>"));
  await assert.rejects(read("unsafe.docx"));
  put(
    "test.docx",
    zip(
      "word/document.xml",
      "<w:document><w:p><w:r><w:t>hi doc</w:t></w:r></w:p></w:document>",
    ),
  );
  assert.match(await read("test.docx"), /hi doc/);
  put(
    "demo.pptx",
    zip(
      "ppt/slides/slide2.xml",
      "<p:sld><a:p><a:t>hi deck</a:t></a:p></p:sld>",
    ),
  );
  assert.match(await read("demo.pptx"), /hi deck/);
  put(
    "test.xlsx",
    zip(
      "xl/worksheets/sheet1.xml",
      '<worksheet><row><c r="A1"><f>SUM(1,2)</f><v>3</v></c></row></worksheet>',
    ),
  );
  assert.match(await read("test.xlsx"), /"cached":"3","formula":"SUM\(1,2\)"/);
  const header = Buffer.alloc(512);
  header.write("foo.txt");
  header.write("00000000001\0", 124);
  header.fill(32, 148, 156);
  header.write("0", 156);
  header.write(
    header
      .reduce((s, n) => s + n, 0)
      .toString(8)
      .padStart(6, "0") + "\0 ",
    148,
  );
  put("demo.tar", Buffer.concat([header, Buffer.alloc(1536)]));
  assert.match(await read("demo.tar"), /foo.txt/);
});
test("F185 F188 F191 PNG preview with CRC, CSV quotes, YAML and Markdown selection, protected paths", async (t) => {
  const { ask, put } = project(t);
  const read = (path: string, q = "") => ask("document", q, { path });
  const chunk = (type: string, data: Buffer) => {
    const a = Buffer.alloc(12 + data.length);
    a.writeUInt32BE(data.length);
    a.write(type, 4);
    data.copy(a, 8);
    a.writeUInt32BE(crc32(a.subarray(4, -4)), a.length - 4);
    return a;
  };
  const png = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
    chunk("IDAT", deflateSync(Buffer.of(0, 0, 0, 0))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  put("file.png", png);
  assert.match(await read("file.png"), /"width": 1/);
  png[40]++;
  put("bad.png", png);
  await assert.rejects(read("bad.png"));
  put("table.csv", 'name,token\n"one, two",CANARY\n"a""b",HIDDEN');
  const csv = await read("table.csv");
  assert.match(csv, /one, two/);
  assert.doesNotMatch(csv, /CANARY|HIDDEN/);
  put("list.tsv", "name\tcount\nfoo\t11");
  assert.match(await read("list.tsv"), /foo/);
  put("data.yaml", "project:\n  name: dt\n  token: secret-value");
  assert.equal(await read("data.yaml", "project.name"), '"dt"');
  await assert.rejects(read("data.yaml", "project.token"));
  put("data.json", '{"project":{"name":"dt"}}');
  assert.equal(await read("data.json", "project.name"), '"dt"');
  put("readme.md", "# One\nhello\n# Two\nother");
  const md = await read("readme.md", "One");
  assert.match(md, /hello/);
  assert.doesNotMatch(md, /other/);
  put(".env", "HIDDEN");
  await assert.rejects(read(".env"));
});
test("F186 bounded PDF text extraction with page references", async (t) => {
  const { ask, put } = project(t);
  const stream = "BT /F1 14 Tf 50 100 Td (HiDovetail) Tj ET";
  const parts = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream",
  ];
  let pdf = "%PDF-1.4\n",
    xref = "xref\n0 6\n0000000000 65535 f \n";
  for (const [i, p] of parts.entries()) {
    xref += String(pdf.length).padStart(10, "0") + " 00000 n \n";
    pdf += i + 1 + " 0 obj\n" + p + "\nendobj\n";
  }
  pdf +=
    xref +
    "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" +
    pdf.length +
    "\n%%EOF";
  put("file.pdf", pdf);
  assert.match(
    await ask("document", "", { path: "file.pdf" }),
    /Page 1\/1\nHiDovetail/,
  );
});

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
test("F180 F182 F191 terminal commands deny reads before trust and apply project exclusions after trust", (t) => {
  const { put, root } = project(t);
  const home = mkdtempSync(join(tmpdir(), "dt-control-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  put("api.ts", "export function inspectCase(){}");
  put("hidden.ts", "export function inspectCasePrivate(){}");
  put(".dovetailignore", "hidden.ts");
  put("project data.json", '{"feature":"intelligence-case"}');
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const command = (args: string[], input: string) => {
    const p = spawnSync(process.execPath, [cli, ...args], {
      cwd: root,
      env: { ...process.env, DOVETAIL_HOME: home },
      input,
      encoding: "utf8",
      timeout: 45000,
    });
    assert.equal(p.status, 0, p.stdout + p.stderr);
    return p.stdout;
  };
  const commands =
    '/search inspectCase\n/symbol inspectCase\n/document "project data.json" feature\n/exit\n';
  assert.doesNotMatch(
    command(["--plain"], commands),
    /api.ts:1|intelligence-case|inspectCasePrivate/,
  );
  command(["trust", "--root", "."], "");
  const out = command(["--plain"], commands);
  assert.match(out, /api.ts:1/);
  assert.match(out, /intelligence-case/);
  assert.doesNotMatch(out, /inspectCasePrivate/);
});
