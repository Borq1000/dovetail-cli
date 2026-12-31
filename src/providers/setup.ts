import { existsSync } from "node:fs";
import { join } from "node:path";
import { atomic, Config, fail, hash, read } from "../config.js";
import { bindCredential } from "./binding.js";
import { checkProfile, presets } from "./config.js";
import type { Profile } from "./types.js";

type Ask = (label: string, secret?: boolean) => Promise<string>;
const providers = [
  "openai",
  "mistral",
  "kimi",
  "ollama",
  "custom",
  "hetzner",
  "zai",
];

function slot(c: Config, p: Profile) {
  const identity = JSON.stringify([
    p.provider,
    p.protocol,
    p.baseURL,
    p.apiKeyEnv,
  ]);
  return {
    identity,
    file: join(c.credentialHome, "provider-" + hash(identity) + ".dpapi"),
  };
}

function validKey(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]{1,8192}$/.test(value);
}

// A stored credential may only populate its predefined variable at the
// approved endpoint. Never accept arbitrary variable names from a profile.
function allowed(p: Profile) {
  if (!providers.includes(p.provider) || !p.apiKeyEnv) return false;
  const preset = presets[p.provider];
  if (p.protocol !== preset.protocol) return false;
  if (p.provider === "custom") return p.apiKeyEnv === customVariable(p.baseURL);
  return p.apiKeyEnv === preset.apiKeyEnv && p.baseURL === preset.baseURL;
}

const customVariable = (url: string) =>
  "DOVETAIL_API_" + hash(url).slice(0, 16).toUpperCase();

export async function restoreKey(c: Config, p?: Profile) {
  if (
    process.platform !== "win32" ||
    !p?.apiKeyEnv ||
    !allowed(p) ||
    process.env[p.apiKeyEnv]
  )
    return;
  const { identity, file } = slot(c, p);
  if (!existsSync(file)) return;
  const { grantStorage, protect } = await import("../mcp/oauth.js");
  try {
    const before = grantStorage(file);
    const encrypted = read<unknown>(file, null);
    if (typeof encrypted !== "string") throw Error();
    const saved = JSON.parse(protect(file, "Unprotect", encrypted));
    if (
      before.version !== grantStorage(file).version ||
      saved.identity !== identity ||
      !validKey(saved.key)
    )
      throw Error();
    process.env[p.apiKeyEnv] = saved.key;
    try {
      bindCredential(c.credentialHome, p);
    } catch (error) {
      delete process.env[p.apiKeyEnv];
      throw error;
    }
  } catch {
    fail(
      "Could not unlock the Windows credential. Check state permissions or supply " +
        p.apiKeyEnv,
      3,
    );
  }
}

export async function configure(
  c: Config,
  arg: string,
  signal: AbortSignal,
  ask: Ask,
  show: (line: string) => void,
  activate: (id: string, p: Profile, existing: boolean) => Promise<boolean>,
) {
  const id = (
    arg ||
    (await ask("Provider (" + providers.join(", ") + ") [openai] ")) ||
    "openai"
  )
    .trim()
    .toLowerCase();
  if (!providers.includes(id))
    fail("Choose a provider from /setup. Pass keys only at the hidden prompt.");
  const existing = c.profiles?.profiles[id];
  const p = structuredClone(existing ?? presets[id]);
  if (existing && (p.provider !== id || (p.apiKeyEnv && !allowed(p))))
    fail(
      "That profile uses custom settings. Use /connect to create a separate profile.",
    );
  if (!existing) {
    if (id === "custom" || id === "ollama")
      p.baseURL =
        (await ask("API base URL [" + p.baseURL + "] ")).trim() || p.baseURL;
    if (id === "custom") p.apiKeyEnv = customVariable(p.baseURL);
    const model = (await ask("Model ID [" + p.model + "] ")).trim() || p.model;
    if (model !== p.model) delete p.effort;
    p.model = model;
    p.capabilities = {
      tools: "yes",
      streaming: "no",
      parallelTools: "no",
      streamingTools: "no",
    };
  }
  checkProfile(p);
  signal.throwIfAborted();
  if (existing) await restoreKey(c, p);
  show(p.model + " at " + p.baseURL + " • " + p.protocol);
  const name = p.apiKeyEnv;
  if (name && !allowed(p)) fail("Unsupported credential destination");
  const prior = name ? process.env[name] : undefined;
  let entered: string | undefined;
  if (name && !prior) {
    entered = await ask(
      "API key (hidden" +
        (id === "custom" ? ", Enter for no authentication" : "") +
        ") ",
      true,
    );
    if (!entered && id === "custom" && !existing) delete p.apiKeyEnv;
    else if (!validKey(entered)) fail("Invalid or missing API key");
  } else if (name) show("Using " + name + " from this process.");
  signal.throwIfAborted();
  let active = false;
  try {
    if (entered && name) process.env[name] = entered;
    if (p.apiKeyEnv) bindCredential(c.credentialHome, p);
    active = await activate(id, p, !!existing);
    if (!active) return;
    show(
      "Ready • " +
        id +
        " • /profile to inspect settings. No model request sent.",
    );
    if (!entered || !name) return;
    if (
      process.platform === "win32" &&
      /^(yes|y)$/i.test(
        (
          await ask(
            "Remember this key for your Windows account using DPAPI? [y/N] ",
          )
        ).trim(),
      )
    ) {
      signal.throwIfAborted();
      try {
        const { identity, file } = slot(c, p);
        const { grantStorage, protect } = await import("../mcp/oauth.js");
        grantStorage(file);
        const ciphertext = protect(
          file,
          "Protect",
          JSON.stringify({ identity, key: entered }),
        );
        signal.throwIfAborted();
        atomic(file, ciphertext);
        show("Encrypted key saved for your Windows account.");
        return;
      } catch {
        show("Windows key storage unavailable.");
      }
    }
    show(
      "Key active for this process only. Set " +
        name +
        " for future launches or repeat /setup " +
        id +
        ".",
    );
  } finally {
    if (!active && entered && name) delete process.env[name];
  }
}
