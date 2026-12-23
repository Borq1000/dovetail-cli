import { Ajv } from "ajv";
import { readFileSync } from "node:fs";
import type { Capabilities, Profile, Profiles } from "./types.js";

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

export function capabilities(p: Profile): Capabilities {
  return {
    tools: "unknown",
    streaming: "unknown",
    streamingTools: "unknown",
    parallelTools: "unknown",
    images: "unknown",
    structuredOutput: "unknown",
    effort: p.provider === "hetzner" ? ["low", "high", "max"] : [],
    ...p.capabilities,
  };
}

export function checkProfile(p: Profile, path = "profile") {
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
  if (
    p.effort &&
    (!capabilities(p).effort.includes(p.effort) ||
      (p.provider === "hetzner" && !["low", "high", "max"].includes(p.effort)))
  )
    throw new Error(path + ".effort unsupported");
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
