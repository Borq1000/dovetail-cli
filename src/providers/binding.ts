import { createHash, randomUUID } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { checkProfile } from "./config.js";
import type { Profile } from "./types.js";

function deny(message: string): never {
  throw Object.assign(new Error(message), { code: 3 });
}

/** Bind after egress consent, before any network request with this credential.
 * Target is a complete normalized API prefix, including any tenant path.
 * Concurrent processes may publish one complete pin only. No secret is stored.
 */
export function bindCredential(home: string, p: Profile): void {
  if (!p.apiKeyEnv) return;
  checkProfile(p);
  const endpoint = new URL(p.baseURL.replace(/\/+$/, "") + "/").href;
  bindEnvironment(home, p.apiKeyEnv, endpoint);
}

// Callers must validate the endpoint and obtain consent before publication.
// MCP and model profiles share this namespace so the same variable cannot
// silently leave via a second protocol.
export function bindEnvironment(
  home: string,
  name: string,
  endpoint: string,
  publish = true,
): void {
  const ref = process.platform === "win32" ? name.toUpperCase() : name;
  const value = process.env[ref];
  if (!value || /[\r\n]/.test(value))
    throw Object.assign(new Error("Missing or invalid " + ref), { code: 2 });
  const digest = createHash("sha256").update(ref).digest("hex");
  const dir = join(realpathSync.native(home), "credentials");
  if (publish) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const state = lstatSync(dir);
  if (
    !state.isDirectory() ||
    state.isSymbolicLink() ||
    realpathSync.native(dir) !== dir
  )
    deny("Unsafe credential binding directory");
  const path = join(dir, digest + ".json");
  const expected = JSON.stringify({ version: 1, endpoint });
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    if (!publish) deny("Credential binding missing. Reconnect after review.");
    const temporary = join(dir, randomUUID() + ".tmp");
    writeFileSync(temporary, expected, {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    try {
      linkSync(temporary, path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    } finally {
      unlinkSync(temporary);
    }
  }
  const pin = lstatSync(path);
  if (
    !pin.isFile() ||
    pin.isSymbolicLink() ||
    pin.size > 32768 ||
    realpathSync.native(path) !== path
  )
    deny("Unsafe credential binding");
  if (readFileSync(path, "utf8") !== expected)
    deny(
      "Credential destination changed or pin invalid for " +
        ref +
        ". Use a dedicated API key environment variable for each baseURL.",
    );
}
