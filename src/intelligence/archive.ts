import { fromBufferPromise } from "yauzl";
import { SaxesParser } from "saxes";
import { crc32, gunzipSync } from "node:zlib";
import { sensitive, redact } from "../security/path.js";

const max = 8 * 1024 * 1024;
function check(value: unknown): asserts value {
  if (!value) throw Error("Unsafe or damaged archive");
}
function valid(name: string) {
  check(
    name &&
      name.length < 512 &&
      !/^[\\/]|[\\:\x00-\x1f]/.test(name) &&
      !name.split("/").some((s) => s === ".." || s === "."),
  );
  return !sensitive(name) && redact(name) === name;
}
function tar(buf: Buffer, q: string) {
  const rows: string[] = [];
  let pos = 0;
  while (pos + 512 <= buf.length) {
    const block = buf.subarray(pos, pos + 512);
    if (block.every((v) => v === 0)) return rows.join("\n");
    check(rows.length < 1024);
    const str = (i: number, n: number) =>
      block.toString("utf8", i, i + n).split("\0")[0];
    const prefix = str(345, 155);
    const path = (prefix ? prefix + "/" : "") + str(0, 100);
    const size = Number.parseInt(str(124, 12).trim(), 8);
    const sum = block.reduce(
      (s, n, i) => s + (i >= 148 && i < 156 ? 32 : n),
      0,
    );
    check(
      sum === Number.parseInt(str(148, 8).trim(), 8) &&
        ["", "0", "5"].includes(str(156, 1)) &&
        size >= 0 &&
        pos + 512 + size <= buf.length,
    );
    if (valid(path) && path.includes(q))
      rows.push(path + " " + size + " bytes");
    pos += 512 + Math.ceil(size / 512) * 512;
  }
  throw Error("Missing end of tar");
}
function xml(name: string, text: string, shared: string[]) {
  const result: string[] = [];
  const hidden = new Set<string>();
  const parser = new SaxesParser({ xmlns: false });
  let tag = "",
    address = "",
    type = "",
    formula = "",
    value = "",
    inline = "",
    row: string[] = [],
    block = "";
  parser.on("doctype", () => {
    throw Error("DTD disabled");
  });
  parser.on("opentag", (t) => {
    tag = t.name.split(":").at(-1)!;
    if (tag === "c") {
      address = t.attributes.r ?? "";
      type = t.attributes.t ?? "";
      formula = value = inline = "";
    }
    if (tag === "si" || tag === "p") block = "";
  });
  parser.on("text", (s) => {
    if (tag === "t") {
      block += s;
      inline += s;
    } else if (tag === "v") value += s;
    else if (tag === "f") formula += s;
  });
  parser.on("closetag", (t) => {
    const n = t.name.split(":").at(-1);
    if (n === "si") shared.push(block);
    if (n === "p" && block) result.push(block);
    if (n === "c") {
      const cached =
        type === "s"
          ? (shared[Number(value)] ?? null)
          : type === "inlineStr"
            ? inline
            : value;
      const column = address.replace(/[0-9]/g, "");
      if (
        typeof cached === "string" &&
        /pass(word|wd)?|token|key|auth|secret|credential/i.test(cached)
      )
        hidden.add(column);
      row.push(
        JSON.stringify(
          hidden.has(column)
            ? { cell: address, cached: "[redacted]" }
            : { cell: address, cached, ...(formula ? { formula } : {}) },
        ),
      );
    }
    if (n === "row") {
      result.push(row.join(" "));
      row = [];
    }
    tag = "";
  });
  parser.write(text).close();
  return name + "\n" + result.join("\n");
}
export async function archive(ext: string, buf: Buffer, q: string) {
  if (ext === ".tar" || ext === ".tgz" || ext === ".gz")
    return tar(
      ext === ".tar" ? buf : gunzipSync(buf, { maxOutputLength: max }),
      q,
    );
  const zip = await fromBufferPromise(buf, {
    strictFileNames: true,
    validateEntrySizes: true,
  });
  const parts = new Map<string, string>();
  const names = new Set<string>();
  const rows: string[] = [];
  let total = 0;
  try {
    check(zip.entryCount <= 1024);
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      const mode = (entry.externalFileAttributes >>> 16) & 0xf000;
      check(
        [0, 0x4000, 0x8000].includes(mode) &&
          !entry.isEncrypted() &&
          !names.has(name),
      );
      names.add(name);
      total += entry.uncompressedSize;
      check(
        total <= max &&
          entry.uncompressedSize <= Math.max(65536, entry.compressedSize * 200),
      );
      if (!valid(name)) continue;
      if (ext === ".zip") {
        if (name.includes(q))
          rows.push(name + " " + entry.uncompressedSize + " bytes");
        continue;
      }
      const allow =
        ext === ".docx"
          ? name === "word/document.xml"
          : ext === ".pptx"
            ? /^ppt\/slides\/slide\d+\.xml$/.test(name)
            : /^xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$/.test(name);
      if (!allow) continue;
      const chunks: Buffer[] = [];
      let n = 0;
      for await (const chunk of await zip.openReadStreamPromise(entry)) {
        n += chunk.length;
        check(n <= entry.uncompressedSize);
        chunks.push(chunk);
      }
      const data = Buffer.concat(chunks);
      check(n === entry.uncompressedSize && crc32(data) === entry.crc32);
      parts.set(name, new TextDecoder("utf-8", { fatal: true }).decode(data));
    }
  } finally {
    zip.close();
  }
  if (ext === ".zip") return rows.join("\n");
  const shared: string[] = [];
  const strings = parts.get("xl/sharedStrings.xml");
  if (strings) xml("shared", strings, shared);
  parts.delete("xl/sharedStrings.xml");
  check(parts.size);
  return [...parts.entries()]
    .sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))
    .map(([name, s]) => xml(name, s, shared))
    .join("\n");
}
