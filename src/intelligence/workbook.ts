import { SaxesParser } from "saxes";
import { redact } from "../security/path.js";
import type { TableSelection } from "./index.js";
import {
  address,
  checkTable as check,
  columnPolicy,
  sensitiveHeader,
  selection,
  TablePage,
} from "./table.js";

type Parts = Map<string, string>;
type Attributes = Record<string, string>;
function xml(
  text: string,
  open: (name: string, attrs: Attributes) => void,
  close?: (name: string) => void,
  data?: (name: string, value: string) => void,
) {
  const parser = new SaxesParser({ xmlns: false });
  const tags: string[] = [];
  parser.on("doctype", () => {
    throw Error("DTD disabled");
  });
  parser.on("opentag", (t) => {
    check(tags.length < 128);
    const name = t.name.split(":").at(-1)!;
    tags.push(name);
    open(name, t.attributes);
  });
  const consume = (s: string) => {
    if (tags.length) data?.(tags.at(-1)!, s);
  };
  parser.on("text", consume);
  parser.on("cdata", consume);
  parser.on("closetag", () => close?.(tags.pop()!));
  parser.write(text).close();
}

function worksheets(parts: Parts) {
  const book = parts.get("xl/workbook.xml");
  const rels = parts.get("xl/_rels/workbook.xml.rels");
  // Early readers supported minimal, standalone worksheet fixtures.
  if (book === undefined && rels === undefined)
    return [...parts.keys()]
      .filter((p) => /^xl\/worksheets\/sheet\d+\.xml$/.test(p))
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
      .map((path) => ({ sheet: path, path }));
  check(book && rels);
  const links = new Map<string, string>();
  xml(rels, (name, a) => {
    if (name !== "Relationship" || !a.Type?.endsWith("/worksheet")) return;
    // Never resolve a URI. Only match an internal part already validated by the ZIP reader.
    check(
      a.Id &&
        !links.has(a.Id) &&
        (!a.TargetMode || a.TargetMode === "Internal"),
    );
    const path = a.Target.startsWith("/")
      ? a.Target.slice(1)
      : "xl/" + a.Target;
    check(/^xl\/worksheets\/[^/:\\]+\.xml$/.test(path) && parts.has(path));
    links.set(a.Id, path);
  });
  const names = new Set<string>(),
    paths = new Set<string>();
  const result: { sheet: string; path: string }[] = [];
  xml(book, (name, a) => {
    if (name !== "sheet") return;
    const id = Object.keys(a).find((k) => k.endsWith(":id"));
    check(id && a.name && a.name.length <= 128 && !names.has(a.name));
    names.add(a.name);
    const path = links.get(a[id]);
    if (!path) return; // A chart sheet can appear alongside worksheets.
    check(!paths.has(path));
    paths.add(path);
    result.push({ sheet: a.name, path });
  });
  return result;
}

function sharedStrings(text: string | undefined) {
  const strings: string[] = [];
  if (text === undefined) return strings;
  let block = "",
    phonetic = false;
  xml(
    text,
    (name) => {
      if (name === "si") block = "";
      if (name === "rPh") phonetic = true;
    },
    (name) => {
      if (name === "rPh") phonetic = false;
      if (name === "si") {
        check(strings.length < 200000);
        strings.push(block);
      }
    },
    (name, s) => {
      if (name === "t" && !phonetic) block += s;
    },
  );
  return strings;
}

export function workbook(
  parts: Parts,
  q: string,
  start: number,
  options: TableSelection,
  snapshot?: string,
) {
  const selected = selection(true, q, start, options);
  const { first, last } = selected;
  const policy = columnPolicy(snapshot);
  const sheets = worksheets(parts).filter(
    (s) => selected.sheet === undefined || s.sheet === selected.sheet,
  );
  check(sheets.length);
  const shared = sharedStrings(parts.get("xl/sharedStrings.xml"));
  const page = new TablePage(
    { recalculated: false, sheets: sheets.map((s) => redact(s.sheet)) },
    "cells",
    200,
  );
  let expanded = 0;
  for (const { sheet, path } of sheets) {
    if (page.partial) break;
    const hidden = new Set<number>();
    let cell = "",
      kind = "",
      formula: string | null = null,
      value: string | null = null,
      inline = "",
      phonetic = false;
    let previous = { row: 0, column: 0 };
    const safeSheet = redact(sheet);
    xml(
      parts.get(path)!,
      (name, a) => {
        if (name === "c") {
          check(!cell && a.r);
          cell = a.r.toUpperCase();
          kind = a.t || "n";
          formula = value = null;
          inline = "";
        }
        if (name === "rPh") phonetic = true;
        if (name === "f") formula = "";
        if (name === "v") value = "";
      },
      (name) => {
        if (name === "rPh") phonetic = false;
        if (name !== "c") return;
        const pos = address(cell);
        const { row, column } = pos;
        check(
          row > previous.row ||
            (row === previous.row && column > previous.column),
        );
        previous = pos;
        // Some writers emit an empty numeric <v/> for an uncalculated formula.
        let cached = kind === "n" && value === "" ? null : value;
        if (kind === "inlineStr") cached = inline;
        if (kind === "s" && value !== null) {
          check(/^\d+$/.test(value) && Number(value) < shared.length);
          cached = shared[Number(value)];
        }
        // A tiny worksheet can refer to a long shared string many times.
        expanded += (cached?.length ?? 0) + (formula?.length ?? 0);
        check(expanded <= 16 * 1024 * 1024);
        if (
          policy(column, row === 1 ? (cached ?? "") : "") ||
          (cached && sensitiveHeader.test(cached))
        )
          hidden.add(column);
        if (
          !page.partial &&
          row >= first.row &&
          row <= last.row &&
          column >= first.column &&
          column <= last.column
        ) {
          page.add(
            hidden.has(column)
              ? { sheet: safeSheet, cell, cached: "[redacted]" }
              : {
                  sheet: safeSheet,
                  cell,
                  cached: cached === null ? null : redact(cached),
                  formula: formula === null ? null : redact(formula),
                },
            selected.q,
          );
        }
        cell = "";
      },
      (name, s) => {
        if (name === "t" && !phonetic) inline += s;
        if (name === "v") value = (value ?? "") + s;
        if (name === "f") formula = (formula ?? "") + s;
      },
    );
  }
  return page.result();
}
