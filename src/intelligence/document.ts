import { delimited } from "./table.js";
import type { TableSelection } from "./index.js";
import { redact } from "../security/path.js";
import { archive } from "./archive.js";
import { parseDocument } from "yaml";
const secret = /pass(word|wd)?|token|key|auth|secret|credential/i;
function requireValue(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid or oversized document");
}

function project(text: string, q: string, yaml: boolean) {
  const parse = (s: string) => {
    const doc = parseDocument(s, { schema: "core", strict: true });
    requireValue(!doc.errors.length && !doc.warnings.length);
    return doc.toJS({ maxAliasCount: 0 });
  };
  let obj = yaml ? parse(text) : JSON.parse(text);
  for (const segment of q.split(".").filter(Boolean)) {
    requireValue(
      !secret.test(segment) &&
        obj !== null &&
        typeof obj === "object" &&
        Object.hasOwn(obj, segment),
    );
    obj = obj[segment];
  }
  return JSON.stringify(obj, (k, v) => (secret.test(k) ? "[redacted]" : v), 2);
}
async function pdf(buf: Buffer, q: string, first: number) {
  const mod = "pdfjs-dist/legacy/build/pdf.mjs";
  const { getDocument } = await import(mod);
  const loader = getDocument({
    data: new Uint8Array(buf),
    useWorkerFetch: false,
    useSystemFonts: false,
    disableFontFace: true,
    stopAtErrors: true,
    isEvalSupported: false,
    useWasm: false,
    verbosity: 0,
  });
  try {
    const doc = await loader.promise;
    requireValue(doc.numPages > 0 && first <= doc.numPages);
    const result: string[] = [];
    for (let page = first; page <= Math.min(doc.numPages, first + 15); page++) {
      const p = await doc.getPage(page);
      const parts = await p.getTextContent();
      const lines: string[] = [];
      let line = "";
      for (const item of parts.items) {
        if (!item.str) continue;
        line += item.str;
        if (item.hasEOL) {
          lines.push(line);
          line = "";
        }
      }
      if (line) lines.push(line);
      const text = redact(lines.join("\n"));
      result.push(
        "Page " +
          page +
          "/" +
          doc.numPages +
          "\n" +
          (text
            ? text
                .split("\n")
                .filter((l) => l.includes(q))
                .join("\n")
            : "No text layer"),
      );
      if (result.join("\n").length > 32000) break;
    }
    return (
      result.join("\n") + (doc.numPages >= first + 16 ? "\n… partial" : "")
    );
  } finally {
    await loader.destroy();
  }
}
export async function extract(
  ext: string,
  buf: Buffer,
  q: string,
  start: number,
  options: TableSelection = {},
  snapshot?: string,
) {
  if (ext === ".xlsx") return archive(ext, buf, q, start, options, snapshot);
  if (ext !== ".csv" && ext !== ".tsv")
    requireValue(options.sheet === undefined && options.range === undefined);
  if (ext === ".pdf") return pdf(buf, q, start);
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(ext))
    return (await import("./image.js")).imageInfo(ext, buf);
  const zipped = [".docx", ".pptx", ".zip", ".tar", ".tgz", ".gz"].includes(
    ext,
  );
  const text = zipped
    ? await archive(ext, buf, q)
    : new TextDecoder("utf-8", { fatal: true }).decode(buf);
  requireValue(!text.includes("\0"));
  if (ext === ".csv" || ext === ".tsv") {
    return delimited(
      text,
      ext === ".csv" ? "," : "\t",
      q,
      start,
      options,
      snapshot,
    );
  }
  if ([".json", ".yaml", ".yml"].includes(ext))
    return project(text, q, ext !== ".json");
  const lines = redact(text).split(/\r?\n/);
  const result: string[] = [];
  let section = 0;
  for (let i = start - 1; i < lines.length; i++) {
    const l = lines[i];
    if (ext === ".md" && q) {
      const header = l.match(/^(#{1,6})\s+(.+)/);
      if (header && header[1].length <= section) break;
      if (header && header[2].includes(q) && !section)
        section = header[1].length;
      if (!section) continue;
    } else if (!l.includes(q)) continue;
    result.push(i + 1 + " " + l);
    if (result.length >= 200) {
      if (i + 1 < lines.length) result.push("… partial");
      break;
    }
  }
  return result.join("\n");
}
