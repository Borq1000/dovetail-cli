import { Worker } from "node:worker_threads";
import { redact } from "../security/path.js";
import { normalize } from "../tools/files.js";
export type QueryKind =
  "search" | "symbol" | "references" | "definition" | "semantic" | "document";
export interface QueryOptions {
  path?: string;
  line?: number;
  column?: number;
  signal?: AbortSignal;
  authorize: () => boolean;
}
export interface Work {
  root: string;
  kind: QueryKind;
  query: string;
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
  const { authorize, signal, line, column } = options;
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
  if (kind !== "document" && !query.trim() && !(options.path && line && column))
    throw Error("Query required");
  if (kind === "definition" && !(options.path && line && column))
    throw Error("Provide path and one-based line and column");
  for (const n of [line, column])
    if (n !== undefined && (!Number.isSafeInteger(n) || n < 1))
      throw Error("Invalid position");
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
    function result(response: { text?: string; error?: string }) {
      if (!permitted()) return cancel();
      clean();
      slot.idle = setTimeout(cancel, 30000).unref();
      worker.unref();
      if (response.error) reject(Error(response.error));
      else resolve(redact(response.text ?? ""));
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
    const message: Work = { root, kind, query, path, line, column };
    worker.postMessage(message);
  });
}
