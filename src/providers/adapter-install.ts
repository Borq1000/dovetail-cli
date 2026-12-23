import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { Config } from "../config.js";
import { requestedOutput } from "./capabilities.js";
import { registerAdapter, type Profiles } from "./index.js";
import { adapterName, isJsonAdapter, parseMapping } from "./json-adapter.js";
import { generate, inputEstimate, prepare } from "./protocol.js";
import { ProtocolError, RequestRefused } from "./transport.js";

const digest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
const maxBytes = 16 * 1024;
function readManifest(path: string, installed = false) {
  try {
    if (process.platform === "win32" && /^[\\/]{2}/.test(path))
      throw new Error();
    const info = lstatSync(path);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.size > maxBytes ||
      (installed && (info.nlink !== 1 || realpathSync.native(path) !== path))
    )
      throw new Error();
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const current = fstatSync(fd);
      if (
        !current.isFile() ||
        current.ino !== info.ino ||
        current.dev !== info.dev
      )
        throw new Error();
      const buf = Buffer.alloc(maxBytes + 1);
      const size = readSync(fd, buf);
      if (size !== info.size || size !== fstatSync(fd).size) throw new Error();
      return buf.subarray(0, size);
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new ProtocolError(
      "Missing or unsafe adapter file. Use a regular local file up to 16 KiB",
    );
  }
}

function location(home: string, name: string, create = false) {
  if (!adapterName.test(name))
    throw new ProtocolError("Expected a json- adapter name");
  const dir = join(home, "adapters");
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (
    !info?.isDirectory() ||
    info.isSymbolicLink() ||
    realpathSync.native(dir) !== dir ||
    (process.platform !== "win32" &&
      (info.uid !== process.getuid?.() || info.mode & 0o077))
  )
    throw new ProtocolError("Missing or unsafe adapters directory");
  return join(dir, name + ".json");
}

export function installAdapter(home: string, file: string) {
  const bytes = readManifest(resolve(file));
  const { protocol } = parseMapping(bytes);
  const path = location(home, protocol, true);
  const temp = path + "." + randomUUID();
  writeFileSync(temp, bytes, { flag: "wx", flush: true, mode: 0o600 });
  try {
    // Publish a complete file exclusively. A competing installer can never
    // overwrite the winner, even if both validated an empty directory.
    linkSync(temp, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new ProtocolError(
        "Adapter already installed. Choose a new protocol name",
      );
    throw error;
  } finally {
    unlinkSync(temp);
  }
  return { protocol, sha256: digest(bytes) };
}

function load(home: string, name: string) {
  const bytes = readManifest(location(home, name), true);
  const mapping = parseMapping(bytes);
  if (mapping.protocol !== name)
    throw new ProtocolError("Adapter name mismatch");
  const pin = digest(bytes);
  return {
    ...mapping,
    id: name + "@" + pin,
    verify() {
      try {
        if (digest(readManifest(location(home, name), true)) === pin) return;
      } catch {
        // A missing file and a replaced file revoke the same grant.
      }
      throw new RequestRefused(
        "Installed adapter missing or changed before dispatch",
      );
    },
  };
}

/** Register only protocols referenced by user profiles. Resolve lazily so a
 * missing file never prevents an unrelated profile or the demo from opening. */
export function registerInstalled(home: string, profiles?: Profiles) {
  const ids = new Set(
    Object.values(profiles?.profiles ?? {})
      .filter(isJsonAdapter)
      .map((p) => p.protocol),
  );
  for (const id of ids) {
    registerAdapter(id, (p) => {
      const adapter = load(home, id.split("@")[0]);
      if (adapter.id !== id)
        throw new ProtocolError(
          "Installed adapter changed. Review before reconnecting",
        );
      return {
        async listModels() {
          throw new ProtocolError(
            "JSON adapter has no catalogue. Configure the model explicitly",
          );
        },
        async probe() {
          throw new ProtocolError("JSON adapter has no tool probe");
        },
        estimate: (r) => ({
          input: inputEstimate(p, r, prepare(p, r, adapter).body),
          output: requestedOutput(p, r),
        }),
        generate: (r, signal) => generate(p, r, signal, undefined, adapter),
      };
    });
  }
}

export function adapterCommand(config: Config, args: string[], id?: string) {
  const [action, name, model, baseURL] = args;
  if (action === "install" && args.length === 2 && !id)
    return installAdapter(config.home, name);
  if (action === "connect" && args.length === 4 && id) {
    if (config.profiles && Object.hasOwn(config.profiles.profiles, id))
      throw new ProtocolError("Choose a new profile ID");
    const protocol = load(config.home, name).id;
    config.save(id, { provider: name, protocol, model, baseURL }, false);
    return { profile: id, protocol };
  }
  throw new ProtocolError(
    "Use adapter install FILE or adapter connect NAME MODEL URL --profile ID",
  );
}
