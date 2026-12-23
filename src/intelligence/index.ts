import { Worker } from "node:worker_threads";
import { redact } from "../security/path.js";
import { normalize } from "../tools/files.js";
import { type ImpactRevision, verifyImpact } from "./impact-revision.js";
export type QueryKind =
  | "impact"
  | "search"
  | "symbol"
  | "references"
  | "definition"
  | "semantic"
  | "document";
export interface TableSelection {
  sheet?: string;
  range?: string;
}
export interface DocumentSelection extends TableSelection {
  member?: string;
}
export interface QueryOptions extends DocumentSelection {
  bindImpact?: (verify: () => void) => void;
  locations?: boolean;
  paths?: string[];
  bytes?: number;
  path?: string;
  line?: number;
  column?: number;
  signal?: AbortSignal;
  authorize: () => boolean;
}
export interface Work extends DocumentSelection {
  locations?: boolean;
  root: string;
  kind: QueryKind;
  query: string;
  paths?: string[];
  bytes?: number;
  path: string;
  line?: number;
  column?: number;
}
type Channel = { worker: Worker; abandon?: () => void; idle?: NodeJS.Timeout };
const channels = new Map<string, Channel>();
export function dropIndex(root: string) {
  const slot = channels.get(root);
  if (slot) {
    channels.delete(root);
    clearTimeout(slot.idle);
    slot.abandon?.();
    void slot.worker.terminate();
  }
}
function connect(root: string) {
  if (channels.size >= 4)
    for (const [path, c] of channels)
      if (!c.abandon) {
        dropIndex(path);
        break;
      }
  if (channels.size >= 4) throw Error("All intelligence workers busy");
  const worker = new Worker(new URL("./worker.js", import.meta.url), {
    resourceLimits: { maxOldGenerationSizeMb: 256, stackSizeMb: 8 },
  });
  const slot: Channel = { worker };
  channels.set(root, slot);
  function failed() {
    if (channels.get(root) === slot) dropIndex(root);
  }
  worker.on("error", failed).on("exit", failed);
  return slot;
}
export async function queryProject(
  root: string,
  kind: QueryKind,
  query: string,
  options: QueryOptions,
): Promise<string> {
  const { authorize, signal, line, column, sheet, range, member } = options;
  function permitted() {
    try {
      return authorize() && !signal?.aborted;
    } catch {
      return false;
    }
  }
  signal?.throwIfAborted();
  if (!permitted()) {
    dropIndex(root);
    throw Error("Read revoked");
  }
  if (
    ![
      "impact",
      "search",
      "symbol",
      "references",
      "definition",
      "semantic",
      "document",
    ].includes(kind) ||
    typeof query !== "string" ||
    query.length > 512 ||
    query.includes("\0")
  )
    throw Error("Invalid intelligence request");
  let paths: string[] | undefined, bytes: number | undefined;
  if (kind === "impact") {
    bytes = options.bytes ?? 4096;
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      bytes > 16384 ||
      !Array.isArray(options.paths) ||
      !options.paths.length ||
      options.paths.length > 64
    )
      throw Error("Invalid impact scope");
    if (bytes < 128) return "";
    paths = [
      ...new Set(
        options.paths.map((p) => {
          if (typeof p !== "string" || !p || p.length > 2048)
            throw Error("Invalid impact path");
          return normalize(root, p);
        }),
      ),
    ];
  }
  if (
    kind !== "impact" &&
    kind !== "document" &&
    !query.trim() &&
    !(options.path && line && column)
  )
    throw Error("Query required");
  if (kind === "definition" && !(options.path && line && column))
    throw Error("Provide path and one-based line and column");
  for (const n of [line, column])
    if (n !== undefined && (!Number.isSafeInteger(n) || n < 1))
      throw Error("Invalid position");
  for (const text of [sheet, range])
    if (
      text !== undefined &&
      (kind !== "document" ||
        typeof text !== "string" ||
        !text.trim() ||
        text.length > 128 ||
        /[\x00-\x1f]/.test(text))
    )
      throw Error("Invalid table selection");
  if (
    member !== undefined &&
    (kind !== "document" ||
      typeof member !== "string" ||
      !member.trim() ||
      member.length >= 512 ||
      /[\x00-\x1f]/.test(member))
  )
    throw Error("Invalid archive selection");
  const path = normalize(root, options.path ?? ".");
  const slot = channels.get(root) ?? connect(root);
  if (slot.abandon) throw Error("Intelligence busy, retry after active query");
  clearTimeout(slot.idle);
  const worker = slot.worker;
  return new Promise((resolve, reject) => {
    const cancel = () => dropIndex(root);
    const deadline = setTimeout(cancel, 30000);
    const revoke = setInterval(() => {
      if (!permitted()) cancel();
    }, 100);
    function clean() {
      clearTimeout(deadline);
      clearInterval(revoke);
      signal?.removeEventListener("abort", cancel);
      slot.abandon = undefined;
      worker.removeListener("message", result);
    }
    function result(response: {
      text?: string;
      error?: string;
      impactRevision?: ImpactRevision;
    }) {
      if (!permitted()) return cancel();
      clean();
      slot.idle = setTimeout(cancel, 30000).unref();
      worker.unref();
      if (response.error) reject(Error(response.error));
      else {
        const text = redact(response.text ?? "");
        if (
          bytes !== undefined &&
          Buffer.byteLength(JSON.stringify(text)) > bytes
        )
          return resolve("");
        if (kind === "impact" && options.bindImpact && text) {
          const revision = response.impactRevision;
          if (!revision?.length) return reject(Error("Missing impact revision"));
          try {
            options.bindImpact(() => {
              if (!permitted()) throw Error("Read revoked");
              verifyImpact(root, revision);
            });
          } catch (error) {
            return reject(error);
          }
        }
        resolve(text);
      }
    }
    slot.abandon = () => {
      clean();
      reject(
        signal?.reason ??
          Error(
            permitted()
              ? "Intelligence worker unavailable or resource limit reached"
              : "Read revoked",
          ),
      );
    };
    worker.ref();
    worker.once("message", result);
    signal?.addEventListener("abort", cancel, { once: true });
    const message: Work = {
      root,
      kind,
      locations: kind === "symbol" && options.locations === true,
      query,
      path,
      line,
      column,
      sheet,
      range,
      member,
      paths,
      bytes,
    };
    worker.postMessage(message);
  });
}
