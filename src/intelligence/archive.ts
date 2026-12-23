import { workbook } from "./workbook.js";
import type { TableSelection } from "./index.js";
import {
  fromBufferPromise,
  getFileNameLowLevel,
  parseExtraFields,
} from "yauzl";
import { SaxesParser } from "saxes";
import { crc32, gunzipSync } from "node:zlib";
import { join } from "node:path";
import { lstatSync } from "node:fs";
import ignore from "ignore";
import { sensitive, redact, readChecked } from "../security/path.js";
import { check, cpio, tar } from "./records.js";

const max = 8 * 1024 * 1024;
const maxEntries = 1024;
export const containers = new Set([".zip", ".tar", ".tgz", ".gz", ".cpio"]);

export type ArchivePolicy = { path: string; rules: string };

export function archivePolicy(root: string) {
  const path = join(root, ".dovetailignore");
  if (lstatSync(path, { throwIfNoEntry: false }))
    return readChecked(path, 128 * 1024).toString();
}

// Apply the same structural checks to every record, even those hidden by
// policy, filtered out by a query or found after the requested member.
function inventory() {
  const names = new Set<string>();
  let total = 0;
  return (name: string, directory: boolean, size: number) => {
    const key = name.replace(/\/$/, "");
    const parts = key.split("/");
    check(
      names.size < maxEntries &&
        name.length < 512 &&
        !/[\\:\x00-\x1f\x7f-\x9f\ufffd]/.test(name) &&
        parts.length <= 32 &&
        ((directory && key === ".") ||
          parts.every((s) => s && !/[ .]$/.test(s))) &&
        !names.has(key) &&
        (directory ? size === 0 : key === name),
    );
    names.add(key);
    total += size;
    check(total <= max);
    return key !== "." && !sensitive(key) && redact(key) === key;
  };
}

async function zip(
  buf: Buffer,
  select: (name: string, directory: boolean, size: number) => boolean,
) {
  const zip = await fromBufferPromise(buf, {
    strictFileNames: true,
    validateEntrySizes: true,
  });
  const parts = new Map<string, Buffer>();
  try {
    check(zip.entryCount <= maxEntries);
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      const mode = (entry.externalFileAttributes >>> 16) & 0xf000;
      const directory =
        mode === 0x4000 ||
        !!(entry.externalFileAttributes & 0x10) ||
        name.endsWith("/");
      check(
        [0, 0x4000, 0x8000].includes(mode) &&
          !(entry.externalFileAttributes & 0x400) &&
          entry.canDecodeFileData() &&
          entry.uncompressedSize <= Math.max(65536, entry.compressedSize * 200),
      );
      const selected = select(name, directory, entry.uncompressedSize);
      const local = await zip.readLocalFileHeaderPromise(entry);
      const localFields = parseExtraFields(local.extraField);
      // Avoid aliases between the raw name and Unicode path overrides.
      check(
        entry.fileNameRaw.equals(local.fileName) &&
          getFileNameLowLevel(
            entry.generalPurposeBitFlag,
            entry.fileNameRaw,
            [],
            true,
          ) === name &&
          getFileNameLowLevel(
            local.generalPurposeBitFlag,
            local.fileName,
            localFields,
            true,
          ) === name &&
          entry.compressionMethod === local.compressionMethod &&
          entry.generalPurposeBitFlag === local.generalPurposeBitFlag &&
          // Unix extensions may carry link targets in addition to the mode.
          [...entry.extraFields, ...localFields].every(
            ({ id }) => id !== 0x000d && id !== 0x756e,
          ),
      );
      if (!selected) continue;
      const chunks: Buffer[] = [];
      let n = 0;
      for await (const chunk of await zip.openReadStreamPromise(entry)) {
        n += chunk.length;
        check(n <= entry.uncompressedSize);
        chunks.push(chunk);
      }
      const data = Buffer.concat(chunks);
      check(n === entry.uncompressedSize && crc32(data) === entry.crc32);
      parts.set(name, data);
    }
  } finally {
    zip.close();
  }
  return parts;
}

export async function archive(
  ext: string,
  buf: Buffer,
  q: string,
  member?: string,
  policy?: ArchivePolicy,
) {
  check(containers.has(ext) && buf.length <= max);
  const visible = inventory();
  const excluded = policy && ignore().add(policy.rules);
  const rows: string[] = [];
  function select(name: string, directory: boolean, size: number) {
    // "tar ... ." emits a root directory and names prefixed with "./".
    // Normalize once, before duplicate detection and exclusion checks.
    if (name.startsWith("./") && name !== "./") name = name.slice(2);
    if (!visible(name, directory, size)) return false;
    const label = directory && !name.endsWith("/") ? name + "/" : name;
    if (
      policy &&
      excluded &&
      (excluded.ignores(label) || excluded.ignores(policy.path + "/" + label))
    )
      return false;
    if (member === undefined && label.includes(q))
      rows.push(label + " " + size + " bytes");
    return !directory && name === member;
  }
  let selected: Buffer | undefined;
  if (ext === ".zip") {
    const parts = await zip(buf, select);
    // ZIP keys retain their original spelling. At most one canonical path matched.
    selected = parts.values().next().value;
  } else {
    if (ext === ".tgz" || ext === ".gz")
      buf = gunzipSync(buf, { maxOutputLength: max });
    for (const { name, directory, data } of ext === ".cpio"
      ? cpio(buf)
      : tar(buf)) {
      if (select(name, directory, data.length)) selected = data;
    }
  }
  if (member === undefined) return rows.join("\n");
  check(selected);
  return selected;
}

function paragraphs(name: string, text: string) {
  const result: string[] = [];
  const parser = new SaxesParser({ xmlns: false });
  let block = "",
    tag = "";
  parser.on("doctype", () => {
    throw Error("DTD disabled");
  });
  parser.on("opentag", (t) => {
    tag = t.name.split(":").at(-1)!;
    if (tag === "p") block = "";
  });
  parser.on("text", (s) => {
    if (tag === "t") block += s;
  });
  parser.on("closetag", (t) => {
    if (t.name.split(":").at(-1) === "p" && block) result.push(block);
    tag = "";
  });
  parser.write(text).close();
  return name + "\n" + result.join("\n");
}

export async function office(
  ext: string,
  buf: Buffer,
  q: string,
  start = 1,
  options: TableSelection = {},
  snapshot?: string,
) {
  const visible = inventory();
  const selected = await zip(buf, (name, directory, size) => {
    if (!visible(name, directory, size) || directory) return false;
    return ext === ".docx"
      ? name === "word/document.xml"
      : ext === ".pptx"
        ? /^ppt\/slides\/slide\d+\.xml$/.test(name)
        : name === "xl/_rels/workbook.xml.rels" ||
          /^xl\/(sharedStrings|workbook|worksheets\/[^/]+)\.xml$/.test(name);
  });
  const parts = new Map<string, string>();
  for (const [name, data] of selected)
    parts.set(name, new TextDecoder("utf-8", { fatal: true }).decode(data));
  if (ext === ".xlsx") return workbook(parts, q, start, options, snapshot);
  check(parts.size);
  return [...parts.entries()]
    .sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))
    .map(([name, s]) => paragraphs(name, s))
    .join("\n");
}
