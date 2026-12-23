import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  realpathSync,
  writeFileSync,
  rmSync,
  linkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import {
  dropIndex,
  queryProject,
  type TableSelection,
} from "../src/intelligence/index.js";
import { sampleBook } from "./fixtures-workbook.js";

function project(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-tables-")));
  t.after(() => {
    dropIndex(root);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const put = (name: string, text: string | Buffer) =>
    writeFileSync(join(root, name), text);
  const read = (
    path: string,
    query = "",
    options: TableSelection & { line?: number } = {},
  ) =>
    queryProject(root, "document", query, {
      path,
      ...options,
      authorize: () => true,
    });
  return { put, read, root };
}

test("F188 CSV and TSV preserve logical rows and column positions, type fields and mask before matching", async (t) => {
  const { put, read } = project(t);
  put(".dovetail-columns.json", JSON.stringify({ hide: ["phone", 9] }));
  for (const [file, sep] of [
    ["a.csv", ","],
    ["b.tsv", "\t"],
  ]) {
    const header = [
      "OUTSIDE",
      "Name",
      "ID",
      "Qty",
      "Price",
      "Active",
      "Date",
      "Note",
      "Extra",
      " Phone ",
      "token",
      "Phone",
      "OUTSIDE",
    ];
    const row = [
      "OUTSIDE",
      '"a""b' + sep + 'c\r\nd"',
      "007",
      "-2",
      "12.5",
      "TRUE",
      "2024-02-29",
      "",
      "BLOCK1",
      "BLOCK2",
      "BLOCK3",
      "BLOCK4",
      "OUTSIDE",
    ];
    const other = header.map(() => "OUTSIDE");
    put(
      file,
      "\uFEFF" +
        [header, other, row, other].map((r) => r.join(sep)).join("\r\n") +
        "\r\n",
    );
    const result = await read(file, "", { range: "B3:L3" });
    assert.doesNotMatch(result, /OUTSIDE|BLOCK|Phone|token|Extra/);
    const parsed = JSON.parse(result);
    assert.deepEqual(
      parsed.columns.map((c: { column: number }) => c.column),
      [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    );
    assert.deepEqual(parsed.columns[0], {
      column: 2,
      name: "Name",
      hidden: false,
    });
    assert.deepEqual(parsed.rows, [
      {
        row: 3,
        values: [
          'a"b' + sep + "c\r\nd",
          "007",
          -2,
          12.5,
          true,
          "2024-02-29",
          "",
          "[redacted]",
          "[redacted]",
          "[redacted]",
          "[redacted]",
        ],
        types: [
          "string",
          "string",
          "integer",
          "number",
          "boolean",
          "date",
          "empty",
          "redacted",
          "redacted",
          "redacted",
          "redacted",
        ],
      },
    ]);
    assert.equal(result, await read(file, "B3:L3"));
    assert.deepEqual(JSON.parse(await read(file, "BLOCK")).rows, []);
    assert.equal(JSON.parse(await read(file, "3:3")).rows.length, 1);
  }
  put(
    "numbers.csv",
    'large,date,comma,end\n9007199254740993,2025-02-29,"1,2",\n',
  );
  assert.deepEqual(JSON.parse(await read("numbers.csv")).rows[0].values, [
    "9007199254740993",
    "2025-02-29",
    "1,2",
    "",
  ]);
});

test("F188 malformed data and invalid or linked policies fail closed, including diagnostics", async (t) => {
  const { put, read, root } = project(t);
  const unavailable = (e: unknown) =>
    e instanceof Error &&
    e.message.startsWith("Read unavailable") &&
    !/CANARY|Phone/.test(e.message);
  for (const row of ['a,"CANARY', "a,b,CANARY", '"a"b,CANARY', "CANARY"]) {
    put("bad.csv", "name,Phone\na,ok\n" + row);
    await assert.rejects(read("bad.csv", "2:2"), unavailable);
  }
  put("data.csv", "Phone\nCANARY");
  const file = ".dovetail-columns.json";
  for (const body of [
    "",
    '{"hide":[0]}',
    '{"show":["Phone"]}',
    '{"hide":["Phone"],"extra":1}',
  ]) {
    put(file, body);
    await assert.rejects(read("data.csv"), unavailable);
  }
  put(file, '{"hide":["Phone"]}');
  assert.doesNotMatch(await read("data.csv"), /CANARY/);
  linkSync(join(root, file), join(root, "other"));
  await assert.rejects(read("data.csv"), unavailable);
});

test("F188 return complete JSON records at row and text limits, validate ranges", async (t) => {
  const { put, read } = project(t);
  put("data.csv", "A\n" + "one\n".repeat(201));
  const result = JSON.parse(await read("data.csv"));
  assert.equal(result.partial, true);
  assert.equal(result.rows.length, 200);
  assert.equal(
    JSON.parse(await read("data.csv", "", { line: 202 })).rows.length,
    1,
  );
  put("data.csv", "A\n" + ("X".repeat(10000) + "\n").repeat(4));
  const clipped = JSON.parse(await read("data.csv"));
  assert.equal(clipped.partial, true);
  assert.equal(clipped.rows.length, 3);
  for (const range of [
    "A0",
    "XFE2",
    "B3:A4",
    "2:1",
    "1:1048577",
    "A1:C2:B3",
    "???",
  ])
    await assert.rejects(read("data.csv", "", { range }));
  await assert.rejects(read("data.csv", "", { range: "2:4", line: 2 }));
  await assert.rejects(read("data.csv", "", { sheet: "Unknown" }));
});

test("F189 follow internal worksheet relationships by exact name, select range and report stale cache without network", async (t) => {
  const { put, read } = project(t);
  let hits = 0;
  const server = createServer((_, response) => {
    hits++;
    response.end("external");
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const url = "http://127.0.0.1:" + addr.port + "/external";
  put("data.xlsx", sampleBook(url, "OUTSIDE"));
  put(".dovetail-columns.json", '{"hide":["Phone"]}');
  const sheet = "Sales & tax",
    range = "B2:E2";
  const result = await read("data.xlsx", "", { sheet, range });
  assert.equal(result, await read("data.xlsx", sheet + "!" + range));
  assert.doesNotMatch(result, /OUTSIDE|IGNORE|Other/);
  assert.deepEqual(JSON.parse(result), {
    sheets: [sheet],
    recalculated: false,
    partial: false,
    cells: [
      { sheet, cell: "B2", cached: "Q2 revenue", formula: null },
      { sheet, cell: "C2", cached: "40", formula: "SUM(20,22)" },
      { sheet, cell: "D2", cached: null, formula: 'WEBSERVICE("' + url + '")' },
      { sheet, cell: "E2", cached: "[redacted]" },
    ],
  });
  assert.equal(
    JSON.parse(await read("data.xlsx", "", { sheet: "Other", range: "B2" }))
      .cells[0].cached,
    "OUTSIDE",
  );
  await assert.rejects(read("data.xlsx", "", { sheet: "Missing" }));
  await assert.rejects(read("data.xlsx", "Sales & tax!B2:A1"));
  for (const target of [url, "../worksheets/report.xml"]) {
    put("invalid.xlsx", sampleBook(url, "OUTSIDE", target));
    await assert.rejects(read("invalid.xlsx", "", { sheet, range }));
  }
  assert.equal(hits, 0);
});
