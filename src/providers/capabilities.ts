import { createHash } from "node:crypto";
import type {
  Capabilities,
  Profile,
  ModelDescriptor,
  Support,
  ModelRequest,
} from "./types.js";
import { ProtocolError } from "./transport.js";
import { checkJsonProfile, isJsonAdapter } from "./json-adapter.js";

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
function fresh(time: number, now: number) {
  return time <= now && now - time < lifetime;
}
const defaultLimits = { contextTokens: 32768, maxOutputTokens: 4096 };
type Catalog = { time: number; models: ModelDescriptor[]; invalidated?: true };
type Observation = { time: number; tools: Support; streamingTools: Support };
const catalogue = new Map<string, Catalog>();
const probes = new Map<string, Observation>();
function current(entry: Catalog, now: number) {
  return !entry.invalidated && fresh(entry.time, now);
}
// Explicit refresh retires the old positive observations immediately. Keep
// denials and tighter limits even if fetching the replacement fails.
export function invalidateCatalog(p: Profile) {
  const entry = catalogue.get(key(p));
  if (entry) entry.invalidated = true;
}
// Report expiry without making stale IDs available for selection.
export function catalogStatus(p: Profile) {
  const entry = catalogue.get(key(p));
  if (entry)
    return {
      time: new Date(entry.time).toISOString(),
      expiresAt: new Date(entry.time + lifetime).toISOString(),
      stale: !current(entry, Date.now()),
    };
}
export function cachedModels(p: Profile) {
  const entry = catalogue.get(key(p));
  return entry && current(entry, Date.now())
    ? structuredClone(entry)
    : undefined;
}
export function cacheModels(p: Profile, models: ModelDescriptor[]) {
  const ids = new Set<string>();
  for (const m of models) {
    // IDs must survive terminal display, command parsing and profile storage
    // unchanged. Reject ambiguous rows before publishing the replacement.
    if (
      typeof m.id !== "string" ||
      !m.id ||
      m.id !== m.id.trim() ||
      m.id.length > 2048 ||
      /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(m.id) ||
      ids.has(m.id)
    )
      throw new ProtocolError("Invalid or ambiguous model ID");
    ids.add(m.id);
    for (const field of ["effort", "parameters"] as const) {
      const values = m.capabilities?.[field];
      if (
        values !== undefined &&
        (!Array.isArray(values) ||
          new Set(values).size !== values.length ||
          values.some(
            (value) =>
              typeof value !== "string" ||
              !value.trim() ||
              value.length > 2048 ||
              /[\u0000-\u001f\u007f]/.test(value),
          ))
      )
        throw new ProtocolError("Invalid model " + field + " list");
    }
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
// A v1 profile can omit the original transport flags. Keep that behavior
// visible in /profile. Explicit unknown opts out until we have confirmation.
export function wirePolicy(p: Profile, cap: Capabilities) {
  const legacyDefaults: string[] = [];
  function enabled(
    name: "tools" | "streaming" | "streamingTools" | "parallelTools",
  ) {
    if (cap[name] !== "unknown") return cap[name] === "yes";
    // The operator requested a synthetic nonce exchange on a private copy.
    if (name === "tools" && probing.has(p)) return true;
    if (p.capabilities?.[name] !== undefined) return false;
    legacyDefaults.push(name);
    return true;
  }
  const tools = enabled("tools");
  const streaming = enabled("streaming");
  return {
    tools,
    streaming,
    streamingTools: tools && streaming && enabled("streamingTools"),
    parallelTools: tools && enabled("parallelTools"),
    legacyDefaults,
  };
}
export const allowsTools = (p: Profile) => capabilityReport(p).policy.tools;

export function capabilityReport(p: Profile, live = true) {
  const now = Date.now();
  const id = key(p);
  const entry = live ? catalogue.get(id) : undefined;
  const catalogFresh = entry && current(entry, now);
  const row = entry?.models.find((m) => m.id === p.model)?.capabilities;
  const probe = !live || probing.has(p) ? undefined : probes.get(id + p.model);
  const asserted = p.capabilities;
  // v1 allowed stop sequences directly in params. Represent that explicit
  // choice in the report so a narrower catalog or protocol still wins.
  const legacyStop =
    asserted?.parameters === undefined && p.params?.stop !== undefined;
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
    parameters: legacyStop ? ["stop"] : [...(asserted?.parameters ?? [])],
    effort: builtin
      ? builtin.filter(
          (level) => !asserted?.effort || asserted.effort.includes(level),
        )
      : [...(asserted?.effort ?? [])],
  };
  const sources: Record<string, string[]> = {
    parameters: legacyStop
      ? ["params.stop"]
      : asserted?.parameters
        ? ["profile"]
        : [],
    effort: [
      ...(builtin ? ["preset"] : []),
      ...(asserted?.effort ? ["profile"] : []),
    ],
  };
  // Keep the full set of observations separate from the sources responsible
  // for a denial or a tighter limit. A successful probe can lose a conflict.
  const restrictedBy: Record<string, string[]> = {};
  // A catalog can narrow a trusted wire contract, never expand it. Retain
  // this restriction after expiry, like a negative capability observation.
  if (row?.effort) {
    const allowed = new Set(row.effort);
    if (effective.effort.some((level) => !allowed.has(level)))
      restrictedBy.effort = ["catalog"];
    effective.effort = effective.effort.filter((level) => allowed.has(level));
    sources.effort.push("catalog");
  }
  if (row?.parameters) {
    const allowed = new Set(row.parameters);
    if (effective.parameters!.some((n) => !allowed.has(n)))
      restrictedBy.parameters = ["catalog"];
    effective.parameters = effective.parameters!.filter((n) => allowed.has(n));
    sources.parameters.push("catalog");
  }
  if (p.protocol === "responses") {
    if (effective.parameters!.some((n) => n !== "top_p"))
      (restrictedBy.parameters ??= []).push("protocol");
    effective.parameters = effective.parameters!.filter((n) => n === "top_p");
    sources.parameters.push("protocol");
  }
  if (p.provider === "zai" || p.thinking !== undefined) {
    effective.effort = [];
    const reason = p.provider === "zai" ? "protocol" : "thinking";
    sources.effort.push(reason);
    (restrictedBy.effort ??= []).push(reason);
  }
  const textOnly = isJsonAdapter(p);
  for (const name of flags) {
    const values: Array<[string, Support | undefined]> = [
      ["profile", asserted?.[name]],
      ["catalog", row?.[name]],
    ];
    // Thinking is already restricted to specific protocols below.
    if (textOnly && name !== "thinking") values.push(["protocol", "no"]);
    if (probe && (name === "tools" || name === "streamingTools"))
      values.push(["probe", probe[name]]);
    // Stale observations may continue to restrict a request but never grant access.
    const allowed = values.filter(
      ([origin, v]) =>
        v === "no" ||
        (v === "yes" &&
          (origin === "profile" ||
            (origin === "probe" ? fresh(probe!.time, now) : catalogFresh))),
    );
    sources[name] = allowed.map(([origin]) => origin);
    const denied = allowed.filter(([, v]) => v === "no");
    if (denied.length) restrictedBy[name] = denied.map(([origin]) => origin);
    effective[name] = denied.length ? "no" : allowed.length ? "yes" : "unknown";
  }
  for (const name of limits) {
    const values = [asserted?.[name], row?.[name]].filter(
      (n): n is number => n !== undefined,
    );
    sources[name] = [
      ...(asserted?.[name] !== undefined ? ["profile"] : []),
      ...(row?.[name] !== undefined ? ["catalog"] : []),
    ];
    if (values.length) {
      effective[name] = Math.min(...values);
      restrictedBy[name] = sources[name].filter(
        (_, i) => values[i] === effective[name],
      );
    }
    // An expired large window cannot widen the unconfirmed fallback.
    if (
      entry &&
      !catalogFresh &&
      asserted?.[name] === undefined &&
      (row?.[name] ?? 0) > defaultLimits[name]
    ) {
      effective[name] = defaultLimits[name];
      sources[name] = ["fallback"];
      restrictedBy[name] = ["fallback"];
    }
  }
  const thinkingProtocol =
    p.protocol === "ollama" ||
    (p.provider === "zai" &&
      p.protocol === "chat-completions" &&
      !/^glm-5\.(3|4)/i.test(p.model));
  if (!thinkingProtocol || p.effort) {
    effective.thinking = "no";
    const reason = !thinkingProtocol ? "protocol" : "effort";
    sources.thinking.push(reason);
    (restrictedBy.thinking ??= []).push(reason);
  }
  if (effective.tools === "no" || effective.streaming === "no") {
    effective.streamingTools = "no";
    const reason = effective.tools === "no" ? "tools" : "streaming";
    sources.streamingTools.push(reason);
    (restrictedBy.streamingTools ??= []).push(reason);
  }
  if (effective.tools === "no") {
    effective.parallelTools = "no";
    sources.parallelTools.push("tools");
    (restrictedBy.parallelTools ??= []).push("tools");
  }
  return {
    model: p.model,
    protocol: p.protocol,
    outputLimit: runnerOutput(effective),
    policy: wirePolicy(p, effective),
    effective,
    sources,
    restrictedBy,
    catalogExpiresAt:
      row && entry ? new Date(entry.time + lifetime).toISOString() : undefined,
    catalogStale: row ? !catalogFresh : undefined,
    probeExpiresAt: probe
      ? new Date(probe.time + lifetime).toISOString()
      : undefined,
  };
}
export const capabilities = (p: Profile) => capabilityReport(p).effective;
export const contextLimit = (p?: Profile) =>
  (p && capabilities(p).contextTokens) ?? defaultLimits.contextTokens;
function runnerOutput(cap: Partial<Capabilities>) {
  return Math.max(
    1,
    Math.min(
      cap.maxOutputTokens ?? defaultLimits.maxOutputTokens,
      Math.floor((cap.contextTokens ?? defaultLimits.contextTokens) / 4),
    ),
  );
}
export function defaultOutput(p?: Profile) {
  return p ? capabilityReport(p).outputLimit : runnerOutput(defaultLimits);
}
export function requestedOutput(p: Profile, r: ModelRequest) {
  if (
    r.maxOutputTokens !== undefined &&
    (!Number.isSafeInteger(r.maxOutputTokens) || r.maxOutputTokens < 1)
  )
    throw new ProtocolError("maxOutputTokens must be a positive safe integer");
  const { effective, outputLimit } = capabilityReport(p);
  return Math.min(
    r.maxOutputTokens ?? Math.min(2048, outputLimit),
    effective.maxOutputTokens ?? Infinity,
  );
}
export function validateControls(
  p: Profile,
  path = "profile",
  source: "adapter" | "profile" | "request" = "request",
) {
  // Loading profiles or refreshing a catalog must remain possible when an
  // observation narrows a saved control. Revalidate it at serialization time.
  if (isJsonAdapter(p)) checkJsonProfile(p);
  const cap = capabilityReport(p, source === "request").effective;
  if (
    p.promptCache !== undefined &&
    (p.protocol !== "responses" ||
      p.promptCache?.model !== p.model ||
      p.promptCache.format !== "responses-explicit" ||
      !["off", "system"].includes(p.promptCache.mode) ||
      p.capabilities?.promptCaching !== "yes" ||
      cap.promptCaching !== "yes")
  )
    throw new ProtocolError(
      path +
        ".promptCache requires explicit Responses breakpoint support for this exact model",
    );
  if (p.thinking !== undefined) {
    if (typeof p.thinking !== "boolean")
      throw new ProtocolError(path + ".thinking must be boolean");
    if (p.effort !== undefined)
      throw new ProtocolError(path + ".thinking conflicts with effort");
    if (cap.thinking !== "yes")
      throw new ProtocolError(path + ".thinking unsupported");
  }
  if (p.provider === "zai" && p.effort)
    throw new ProtocolError(
      path + ".effort unsupported, configure thinking explicitly",
    );
  if (
    p.effort &&
    !cap.effort.includes(p.effort) &&
    !(source === "adapter" && p.provider === "hetzner" && !cap.effort.length)
  )
    throw new ProtocolError(path + ".effort unsupported");
  const params = p.params ?? {};
  for (const name of Object.keys(params)) {
    // Let v1 callers open an adapter for discovery even when switching
    // protocols. Persisted profiles, estimates and HTTP always revalidate.
    if (
      source === "adapter" &&
      name === "stop" &&
      p.capabilities?.parameters === undefined
    )
      continue;
    if (p.protocol === "responses" && !["temperature", "top_p"].includes(name))
      throw new ProtocolError(
        path + ".params." + name + " is unsupported by Responses",
      );
    if (
      name === "tool_stream" &&
      !(
        p.provider === "zai" &&
        p.protocol === "chat-completions" &&
        cap.streamingTools === "yes" &&
        wirePolicy(p, cap).streamingTools
      )
    )
      throw new ProtocolError(path + ".params.tool_stream unsupported");
    if (name === "temperature" && cap.temperature !== "yes")
      throw new ProtocolError(
        path + ".params.temperature not enabled for model",
      );
    if (
      !["temperature", "tool_stream"].includes(name) &&
      !cap.parameters?.includes(name)
    )
      throw new ProtocolError(
        path + ".params." + name + " not enabled for model",
      );
  }
}
