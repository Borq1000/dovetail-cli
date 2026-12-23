import { createHash } from "node:crypto";
import type {
  Capabilities,
  Profile,
  ModelDescriptor,
  Support,
  ModelRequest,
} from "./types.js";
import { ProtocolError } from "./transport.js";

// The credential digest is an in-memory cache key only. Never include it in a
// report. A catalogue is per account, its rows always match the exact model.
function key(p: Profile) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        p.protocol,
        p.baseURL,
        p.provider,
        p.apiKeyEnv,
        p.apiKeyEnv && process.env[p.apiKeyEnv],
      ]),
    )
    .digest("hex");
}
const lifetime = 300_000;
type Catalog = { time: number; models: ModelDescriptor[] };
type Observation = { time: number; tools: Support; streamingTools: Support };
const catalogue = new Map<string, Catalog>();
const probes = new Map<string, Observation>();
export function cachedModels(p: Profile) {
  const entry = catalogue.get(key(p));
  return entry && Date.now() - entry.time < lifetime
    ? structuredClone(entry)
    : undefined;
}
export function cacheModels(p: Profile, models: ModelDescriptor[]) {
  const ids = new Set<string>();
  for (const m of models) {
    if (!m.id || ids.has(m.id))
      throw new ProtocolError("Invalid or ambiguous model ID");
    ids.add(m.id);
    const effort = m.capabilities?.effort;
    if (
      effort !== undefined &&
      (!Array.isArray(effort) ||
        new Set(effort).size !== effort.length ||
        effort.some(
          (level) =>
            typeof level !== "string" ||
            !level.trim() ||
            level.length > 2048 ||
            /[\u0000-\u001f\u007f]/.test(level),
        ))
    )
      throw new ProtocolError("Invalid model effort list");
    for (const n of [
      m.capabilities?.contextTokens,
      m.capabilities?.maxOutputTokens,
    ])
      if (
        n !== undefined &&
        (!Number.isSafeInteger(n) || n < 1 || n > 2147483647)
      )
        throw new ProtocolError("Invalid model token limit");
  }
  catalogue.set(key(p), { time: Date.now(), models: structuredClone(models) });
}
export const probing = new WeakSet<Profile>();
export function observedProbe(p: Profile, r: Capabilities) {
  probes.set(key(p) + p.model, {
    time: Date.now(),
    tools: r.tools,
    streamingTools: r.streamingTools,
  });
}
const flags = [
  "tools",
  "streaming",
  "streamingTools",
  "parallelTools",
  "images",
  "structuredOutput",
  "promptCaching",
  "thinking",
  "temperature",
] as const;
const limits = ["contextTokens", "maxOutputTokens"] as const;
export function capabilityReport(p: Profile, live = true) {
  const id = key(p);
  const entry = live ? catalogue.get(id) : undefined;
  const row = entry?.models.find((m) => m.id === p.model)?.capabilities;
  const probe = !live || probing.has(p) ? undefined : probes.get(id + p.model);
  const asserted = p.capabilities;
  const builtin =
    p.provider === "hetzner" &&
    ["chat-completions", "responses"].includes(p.protocol) &&
    /^zai-org\/GLM-5\.3(?:-Flash)?$/.test(p.model)
      ? ["low", "high", "max"]
      : undefined;
  const effective: Capabilities = {
    tools: "unknown",
    streaming: "unknown",
    streamingTools: "unknown",
    parallelTools: "unknown",
    images: "unknown",
    structuredOutput: "unknown",
    promptCaching: "unknown",
    thinking: "unknown",
    temperature: "unknown",
    parameters: [...(asserted?.parameters ?? [])],
    effort: builtin
      ? builtin.filter(
          (level) => !asserted?.effort || asserted.effort.includes(level),
        )
      : [...(asserted?.effort ?? [])],
  };
  const sources: Record<string, string[]> = {
    effort: [
      ...(builtin ? ["preset"] : []),
      ...(asserted?.effort ? ["profile"] : []),
    ],
  };
  // A catalog can narrow a trusted wire contract, never expand it. Retain
  // this restriction after expiry, like a negative capability observation.
  if (row?.effort) {
    const allowed = new Set(row.effort);
    effective.effort = effective.effort.filter((level) => allowed.has(level));
    sources.effort.push("catalog");
  }
  for (const name of flags) {
    const values: Array<[string, Support | undefined]> = [
      ["profile", asserted?.[name]],
      ["catalog", row?.[name]],
    ];
    if (probe && (name === "tools" || name === "streamingTools"))
      values.push(["probe", probe[name]]);
    // Stale observations may continue to restrict a request but never grant access.
    const allowed = values.filter(
      ([origin, v]) =>
        v === "no" ||
        (v === "yes" &&
          (origin === "profile" ||
            Date.now() - (origin === "probe" ? probe!.time : entry!.time) <
              lifetime)),
    );
    sources[name] = allowed.map(([origin]) => origin);
    effective[name] = allowed.some(([, v]) => v === "no")
      ? "no"
      : allowed.length
        ? "yes"
        : "unknown";
  }
  for (const name of limits) {
    const values = [asserted?.[name], row?.[name]].filter(
      (n): n is number => n !== undefined,
    );
    sources[name] = [
      ...(asserted?.[name] !== undefined ? ["profile"] : []),
      ...(row?.[name] !== undefined ? ["catalog"] : []),
    ];
    if (values.length) effective[name] = Math.min(...values);
  }
  if (effective.tools === "no" || effective.streaming === "no")
    effective.streamingTools = "no";
  if (effective.tools === "no") effective.parallelTools = "no";
  return {
    model: p.model,
    protocol: p.protocol,
    effective,
    sources,
    catalogExpiresAt:
      row && entry ? new Date(entry.time + lifetime).toISOString() : undefined,
    probeExpiresAt: probe
      ? new Date(probe.time + lifetime).toISOString()
      : undefined,
  };
}
export const capabilities = (p: Profile) => capabilityReport(p).effective;
export const contextLimit = (p?: Profile) =>
  (p && capabilities(p).contextTokens) ?? 32768;
export function defaultOutput(p?: Profile) {
  return Math.max(
    1,
    Math.min(
      (p && capabilities(p).maxOutputTokens) ?? 4096,
      Math.floor(contextLimit(p) / 4),
    ),
  );
}
export function requestedOutput(p: Profile, r: ModelRequest) {
  return Math.min(
    r.maxOutputTokens ?? Math.min(2048, defaultOutput(p)),
    capabilities(p).maxOutputTokens ?? Infinity,
  );
}
export function validateControls(
  p: Profile,
  path = "profile",
  source: "adapter" | "profile" | "request" = "request",
) {
  // Loading profiles or refreshing a catalog must remain possible when an
  // observation narrows a saved control. Revalidate it at serialization time.
  const cap = capabilityReport(p, source === "request").effective;
  if (
    p.effort &&
    !cap.effort.includes(p.effort) &&
    !(source === "adapter" && p.provider === "hetzner" && !cap.effort.length)
  )
    throw new ProtocolError(path + ".effort unsupported");
  if (
    p.thinking !== undefined &&
    (p.effort ||
      cap.thinking !== "yes" ||
      !(
        p.protocol === "ollama" ||
        (p.provider === "zai" &&
          p.protocol === "chat-completions" &&
          !/^glm-5\.(3|4)/i.test(p.model))
      ))
  )
    throw new ProtocolError(path + ".thinking unsupported");
  if (p.provider === "zai" && p.effort)
    throw new ProtocolError(
      path + ".effort unsupported, configure thinking explicitly",
    );
  const params = p.params ?? {};
  for (const name of Object.keys(params)) {
    if (
      source !== "adapter" &&
      p.protocol === "responses" &&
      !["temperature", "top_p"].includes(name)
    )
      throw new ProtocolError(
        path + ".params." + name + " is unsupported by Responses",
      );
    if (
      name === "tool_stream" &&
      !(
        p.provider === "zai" &&
        p.protocol === "chat-completions" &&
        cap.streamingTools === "yes"
      )
    )
      throw new ProtocolError(path + ".params.tool_stream unsupported");
    if (name === "temperature" && cap.temperature !== "yes")
      throw new ProtocolError(
        path + ".params.temperature not enabled for model",
      );
    if (
      !["stop", "temperature", "tool_stream"].includes(name) &&
      !cap.parameters?.includes(name)
    )
      throw new ProtocolError(
        path + ".params." + name + " not enabled for model",
      );
  }
}
