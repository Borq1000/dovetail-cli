import { Ajv } from "ajv";
import { readFileSync } from "node:fs";
import { validateControls } from "./capabilities.js";
export { capabilities } from "./capabilities.js";
import type { Profile, Profiles } from "./types.js";

const schema = JSON.parse(
  readFileSync(
    new URL("../../../schemas/profiles.json", import.meta.url),
    "utf8",
  ),
);
const ajv = new Ajv({ ownProperties: true });
const validate = ajv.compile<Profiles>(schema);
const validateProfile = ajv.compile<Profile>(
  schema.properties.profiles.additionalProperties,
);

export const presets: Record<string, Profile> = {
  kimi: {
    provider: "kimi",
    protocol: "chat-completions",
    baseURL: "https://api.moonshot.ai/v1",
    apiKeyEnv: "MOONSHOT_API_KEY",
    model: "kimi-k2.5",
  },
  hetzner: {
    provider: "hetzner",
    protocol: "chat-completions",
    baseURL: "https://inference.hetzner.com/v1",
    apiKeyEnv: "HETZNER_INFERENCE_TOKEN",
    model: "zai-org/GLM-5.3",
    effort: "high",
  },
  mistral: {
    provider: "mistral",
    protocol: "chat-completions",
    baseURL: "https://api.mistral.ai/v1",
    apiKeyEnv: "MISTRAL_API_KEY",
    model: "devstral-latest",
  },
  openai: {
    provider: "openai",
    protocol: "responses",
    baseURL: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    model: "gpt-4.1",
  },
  zai: {
    provider: "zai",
    protocol: "chat-completions",
    baseURL: "https://api.z.ai/api/paas/v4",
    apiKeyEnv: "ZAI_API_KEY",
    model: "glm-5.3",
    capabilities: { streamingTools: "no" },
  },
  ollama: {
    provider: "ollama",
    protocol: "ollama",
    baseURL: "http://127.0.0.1:11434",
    model: "qwen3:8b",
  },
  custom: {
    provider: "custom",
    protocol: "chat-completions",
    baseURL: "http://127.0.0.1:8080/v1",
    model: "local",
  },
};

export function checkProfile(p: Profile, path = "profile", adapter = false) {
  if (!validateProfile(p))
    throw new Error(ajv.errorsText(validateProfile.errors, { dataVar: path }));
  const url = new URL(p.baseURL);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
      ))
  ) {
    throw new Error(
      path + ".baseURL requires HTTPS or loopback HTTP without credentials",
    );
  }
  // Plugin callers can change the protocol or model before generation.
  // Persisted profiles and serialized requests always validate the full contract.
  validateControls(p, path, adapter ? "adapter" : "profile");
  if (p.protocol === "ollama" && /(?:-cloud|:cloud)$/i.test(p.model))
    throw new Error(path + ".model must be local");
}

/** Legacy unversioned configuration used default instead of defaultProfile. */
export function parseProfiles(input: unknown): Profiles {
  let data = structuredClone(input);
  if (
    data &&
    typeof data === "object" &&
    (!("version" in data) || data.version === 0)
  ) {
    const { default: id, ...rest } = data as Record<string, unknown>;
    data = { defaultProfile: id, ...rest, version: 1 };
  }
  if (!validate(data))
    throw new Error(
      ajv.errorsText(validate.errors, { dataVar: "config" }) +
        " " +
        (validate.errors?.[0]?.params.additionalProperty ?? ""),
    );
  if (!Object.hasOwn(data.profiles, data.defaultProfile))
    throw new Error("config/defaultProfile not found");
  for (const [id, p] of Object.entries(data.profiles))
    checkProfile(p, "config/profiles/" + id);
  return data;
}
