import { lstatSync } from "node:fs";
import { join } from "node:path";
import { readChecked, redact } from "../security/path.js";
import type { TableSelection } from "./index.js";

export function checkTable(value: unknown): asserts value {
  if (!value) throw Error("Invalid or oversized table");
}

export function readPolicy(root: string) {
  const path = join(root, ".dovetail-columns.json");
  if (lstatSync(path, { throwIfNoEntry: false }))
    return new TextDecoder("utf-8", { fatal: true }).decode(
      readChecked(path, 16384),
    );
}

const normalized = (name: string) =>
  name.normalize("NFKC").trim().toLowerCase();
export const sensitiveHeader =
  /pass(word|wd)?|token|key|auth|secret|credential/i;
export function columnPolicy(snapshot?: string) {
  const hidden = new Set<number | string>();
  if (snapshot !== undefined) {
    const config = JSON.parse(snapshot);
    checkTable(
      config &&
        Object.keys(config).length === 1 &&
        Array.isArray(config.hide) &&
        config.hide.length <= 1024,
    );
    for (const entry of config.hide) {
      if (typeof entry === "string") {
        checkTable(entry.trim() && entry.length <= 256);
        hidden.add(normalized(entry));
      } else {
        checkTable(Number.isInteger(entry) && entry >= 1 && entry <= 16384);
        hidden.add(entry);
      }
    }
  }
  return (col: number, header: string) => {
    const name = normalized(header);
    return hidden.has(col) || hidden.has(name) || sensitiveHeader.test(name);
  };
}

export function address(input: string) {
  const parts = /^([A-Z]{1,3})([1-9]\d{0,6})$/i.exec(input);
  checkTable(parts);
  let column = 0;
  for (const c of parts[1].toUpperCase())
    column = column * 26 + c.charCodeAt(0) - 64;
  const row = Number(parts[2]);
  checkTable(column <= 16384 && row <= 1048576);
  return { row, column };
}

export function selection(
  xlsx: boolean,
  q: string,
  start: number,
  options: TableSelection,
) {
  let { sheet, range } = options;
  // Also support the slash command's existing single, quoted query argument.
  if (!sheet && !range) {
    const bang = q.lastIndexOf("!");
    if (xlsx && bang >= 0) {
      sheet = q.slice(0, bang);
      range = q.slice(bang + 1);
      checkTable(sheet.trim() && range);
      q = "";
    } else if (/^(?:[a-z]{1,3}\d+(?::[a-z]{1,3}\d+)?|\d+:\d+)$/i.test(q)) {
      range = q;
      q = "";
    }
  }
  checkTable(xlsx || sheet === undefined);
  let first = { row: start, column: 1 },
    last = { row: 1048576, column: 16384 };
  if (range) {
    checkTable(start === 1);
    const rows = /^([1-9]\d{0,6}):([1-9]\d{0,6})$/.exec(range);
    if (rows) {
      first.row = Number(rows[1]);
      last.row = Number(rows[2]);
    } else {
      const corners = range.split(":");
      checkTable(corners.length <= 2);
      first = address(corners[0]);
      last = address(corners.at(-1)!);
    }
    checkTable(
      last.row <= 1048576 &&
        first.row <= last.row &&
        first.column <= last.column,
    );
  }
  return { first, last, sheet, q };
}

// Append only complete JSON records. Never return an unterminated string or
// give a clipped numeric field the appearance of an exact value.
export class TablePage {
  private records: object[] = [];
  private remaining: number;
  partial = false;
  constructor(
    private metadata: object,
    private key: "rows" | "cells",
    private limit: number,
  ) {
    this.remaining = 31900 - JSON.stringify(metadata).length;
    checkTable(this.remaining > 0);
  }
  add(record: object, filter = "") {
    const text = JSON.stringify(record);
    if (filter && !text.includes(filter)) return;
    this.remaining -= text.length + 1;
    if (this.remaining < 0 || this.records.length === this.limit)
      this.partial = true;
    else this.records.push(record);
  }
  result() {
    checkTable(!this.partial || this.records.length);
    return JSON.stringify({
      ...this.metadata,
      partial: this.partial,
      [this.key]: this.records,
    });
  }
}

// Redaction strips raw carriage returns for terminal display. Preserve quoted
// line endings inside JSON only when the rest of the field survives unchanged.
function csvText(raw: string) {
  const clean = redact(raw);
  return raw.includes("\r") && raw.replace(/\r/g, "") === clean ? raw : clean;
}

function typed(value: string) {
  if (value === "") return { type: "empty", value: "" };
  if (/^(?:true|false)$/i.test(value))
    return { type: "boolean", value: value.toLowerCase() === "true" };
  // Keep leading-zero identifiers, large integers and high precision decimals intact.
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) {
    const n = Number(value);
    if (Number.isSafeInteger(n) && String(n) === value)
      return { type: "integer", value: n };
    if (
      Number.isFinite(n) &&
      Math.abs(n) <= Number.MAX_SAFE_INTEGER &&
      value.split(/e/i)[0].replace(/\D/g, "").length <= 15 &&
      (n !== 0 || !/[1-9]/.test(value))
    )
      return { type: "number", value: n };
  }
  if (
    /^\d{4}-\d\d-\d\d$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  )
    return { type: "date", value };
  return { type: "string", value };
}

export function delimited(
  text: string,
  sep: string,
  q: string,
  start: number,
  options: TableSelection,
  snapshot?: string,
) {
  const selected = selection(false, q, start, options);
  const hidden = columnPolicy(snapshot);
  const { first, last } = selected;
  let field = "",
    row: string[] = [],
    quote = false,
    closed = false;
  let width = 0,
    number = 0;
  let columns: { column: number; name: string; hidden: boolean }[] = [];
  let page: TablePage | undefined;
  function consume(fields: string[]) {
    checkTable(++number <= 1048576);
    if (number === 1) {
      width = fields.length;
      columns = fields.slice(first.column - 1, last.column).map((header, i) => {
        const column = first.column + i;
        const hide = hidden(column, header);
        return {
          column,
          name: hide ? "[redacted]" : csvText(header),
          hidden: hide,
        };
      });
      page = new TablePage({ columns }, "rows", 200);
      return;
    }
    checkTable(fields.length === width);
    if (
      !columns.length ||
      number < first.row ||
      number > last.row ||
      page!.partial
    )
      return;
    const cells = columns.map(({ column, hidden }) =>
      hidden
        ? { type: "redacted", value: "[redacted]" }
        : typed(csvText(fields[column - 1])),
    );
    const values = cells.map((c) => c.value);
    if (!selected.q || JSON.stringify(values).includes(selected.q))
      page!.add({
        row: number,
        values,
        types: cells.map((c) => c.type),
      });
  }
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (quote) {
      checkTable(c !== undefined);
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quote = false;
          closed = true;
        }
      } else field += c;
    } else if (c === sep || c === "\r" || c === "\n" || c === undefined) {
      if (c === undefined && !row.length && !closed && !field) break;
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      closed = false;
      checkTable(row.length <= 1024);
      if (c !== sep) {
        consume(row);
        row = [];
      }
    } else if (c === '"') {
      checkTable(!field && !closed);
      quote = true;
    } else {
      checkTable(!closed);
      field += c;
    }
    checkTable(field.length <= 1048576);
  }
  checkTable(page);
  return page.result();
}
