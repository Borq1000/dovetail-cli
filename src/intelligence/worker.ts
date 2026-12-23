import { parentPort } from "node:worker_threads";
import { readChecked, redact, safePath } from "../security/path.js";
import { sha } from "../tools/files.js";
import type { Work } from "./index.js";
import { scanProject } from "./search.js";
import { extname } from "node:path";
import type { ImpactRevision } from "./impact-revision.js";

parentPort!.on("message", async (req: Work) => {
  try {
    let body: string;
    let impactRevision: ImpactRevision | undefined;
    if (req.kind === "impact") {
      const { projectImpact } = await import("./monorepo.js");
      body = projectImpact(req.root, req.paths!, req.bytes!, (revision) => {
        impactRevision = revision;
      });
    } else if (req.kind === "document") {
      const read = () =>
        readChecked(safePath(req.root, req.path), 8 * 1024 * 1024);
      const buf = read();
      const { extract } = await import("./document.js");
      const { archivePolicy, containers } = await import("./archive.js");
      const ext = extname(req.path).toLowerCase();
      const inner =
        req.member === undefined ? ext : extname(req.member).toLowerCase();
      const { readPolicy } = await import("./table.js");
      const policy = () =>
        [".csv", ".tsv", ".xlsx"].includes(inner)
          ? readPolicy(req.root)
          : undefined;
      const exclusions = () =>
        containers.has(ext) ? archivePolicy(req.root) : undefined;
      const snapshot = policy();
      const rules = exclusions();
      body = await extract(
        ext,
        buf,
        req.query,
        req.line ?? 1,
        req,
        snapshot,
        rules === undefined ? undefined : { path: req.path, rules },
      );
      if (
        sha(buf) !== sha(read()) ||
        snapshot !== policy() ||
        rules !== exclusions()
      )
        throw Error();
    } else body = await scanProject(req);
    const out = redact(body);
    parentPort!.postMessage({
      impactRevision,
      text: out.length > 32000 ? out.slice(0, 32000) + "\n… truncated" : out,
    });
  } catch {
    // Never forward parser diagnostics with source material or resolved local paths.
    parentPort!.postMessage({
      error:
        "Read unavailable. Check access, document format, size, optional parser, position or revision.",
    });
  }
});
