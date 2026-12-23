import { RequestClock } from "./timing.js";
import { settlement } from "../store/ledger.js";
import { randomUUID } from "node:crypto";
import { capabilities, checkProfile } from "./config.js";
import {
  beforeDispatch,
  requestContract,
  generate,
  inputEstimate,
  prepare,
  scope,
} from "./protocol.js";
import { readJson, request, ProtocolError, credential } from "./transport.js";
import type {
  Profile,
  ProviderAdapter,
  ModelDescriptor,
  ModelRequest,
  Capabilities,
  Probe,
  ProbeHooks,
  HttpObserver,
  Message,
  Call,
  Usage,
} from "./types.js";
export * from "./types.js";
export { lastLimits } from "./transport.js";
export { parseProfiles, presets, capabilities } from "./config.js";

import {
  cachedModels,
  cacheModels,
  observedProbe,
  requestedOutput,
  probing,
  wirePolicy,
} from "./capabilities.js";
export { cachedModels, capabilityReport } from "./capabilities.js";

// Only consume explicit metadata. A boolean for reasoning support doesn't
// establish which levels the provider accepts.
function catalogCapabilities(row: any): Partial<Capabilities> {
  if (
    row.capabilities !== undefined &&
    (!row.capabilities ||
      typeof row.capabilities !== "object" ||
      Array.isArray(row.capabilities))
  )
    throw new ProtocolError("Invalid catalog capabilities");
  const c = row.capabilities ?? {};
  const result: Partial<Capabilities> = {
    tools: "unknown",
    images: "unknown",
    contextTokens: row.max_context_length ?? undefined,
    maxOutputTokens: row.max_output_tokens ?? undefined,
  };
  for (const [field, name] of [
    ["function_calling", "tools"],
    ["vision", "images"],
    ["streaming", "streaming"],
    ["streaming_tools", "streamingTools"],
    ["parallel_tool_calls", "parallelTools"],
    ["structured_output", "structuredOutput"],
    ["temperature", "temperature"],
    ["thinking", "thinking"],
  ] as const) {
    if (c[field] !== undefined && typeof c[field] !== "boolean")
      throw new ProtocolError("Invalid catalog capability " + field);
    if (typeof c[field] === "boolean") result[name] = c[field] ? "yes" : "no";
  }
  if (Array.isArray(c.reasoning_effort)) result.effort = c.reasoning_effort;
  else if (c.reasoning_effort === false) result.effort = [];
  else if (c.reasoning_effort !== undefined && c.reasoning_effort !== true)
    throw new ProtocolError("Invalid catalog capability reasoning_effort");
  if (c.parameters !== undefined) result.parameters = c.parameters;
  return result;
}

async function list(p: Profile, signal: AbortSignal, observe?: HttpObserver) {
  const key = scope(p);
  const cached = cachedModels(p);
  signal.throwIfAborted();
  if (cached) return cached.models;
  const fetchList = async (path: string) =>
    readJson(
      await request(
        p,
        path,
        signal,
        undefined,
        undefined,
        true,
        () => {
          if (scope(p) !== key) throw Error("Catalogue recipient changed");
        },
        observe,
      ),
    );
  const models: ModelDescriptor[] = [];
  try {
    if (p.protocol === "ollama") {
      const tags = await fetchList("/api/tags");
      const loaded = await fetchList("/api/ps");
      for (const row of tags.models) {
        const id = row.name ?? row.model;
        const current = loaded.models.find(
          (m: any) => m.name === id || m.model === id,
        );
        models.push({
          id,
          capabilities: { contextTokens: current?.context_length },
        });
      }
    } else {
      const data = await fetchList("/models");
      for (const row of data.data ?? data)
        models.push({ id: row.id, capabilities: catalogCapabilities(row) });
    }
  } catch (e) {
    if (signal.aborted) signal.throwIfAborted();
    if (e instanceof ProtocolError) throw e;
    throw new ProtocolError(
      "Invalid model catalogue, specify model ID manually",
    );
  }
  if (scope(p) !== key)
    throw new ProtocolError("Credential changed during catalog request");
  cacheModels(p, models);
  return models;
}

async function probe(
  p: Profile,
  signal: AbortSignal,
  hooks?: ProbeHooks,
): Promise<Probe> {
  const account = scope(p);
  probing.add(p);
  const start = Date.now();
  const nonce = randomUUID();
  const r: ModelRequest = {
    messages: [
      {
        role: "user",
        content:
          "Call echo_nonce once with nonce " +
          nonce +
          " then reply only with the exact returned value.",
      },
    ],
    tools: [
      {
        name: "echo_nonce",
        description: "Get challenge response",
        parameters: {
          type: "object",
          properties: { nonce: { type: "string" } },
          required: ["nonce"],
          additionalProperties: false,
        },
      },
    ],
    maxOutputTokens: 512,
  };
  const cap = capabilities(p);
  const contract = requestContract(p, cap);
  if (cap.tools === "no")
    throw new ProtocolError(
      "Profile or catalogue excludes tools. Choose another profile before probing.",
    );
  const total: Usage = {
    input: 0,
    output: 0,
    cached: 0,
    reasoning: 0,
    cacheWrite: 0,
  };
  let metered = true,
    streamed = true;
  let billedMicros = 0,
    conservative = false;
  async function turn() {
    signal.throwIfAborted();
    credential(p);
    if (requestContract(p) !== contract)
      throw new ProtocolError("Model capabilities changed during probe");
    const estimate = {
      input: Buffer.byteLength(JSON.stringify(prepare(p, r).body)) + 64,
      output: requestedOutput(p, r),
    };
    if (estimate.input + estimate.output > (cap.contextTokens ?? 32768))
      throw new Error("Probe context exceeds model window");
    const key = hooks?.reserve(estimate);
    beforeDispatch(
      r,
      () => {
        if (scope(p) !== account) throw Error("Probe recipient changed");
        if (key !== undefined) hooks?.beforeDispatch?.(key);
      },
      key === undefined ? undefined : hooks?.observeHttp?.(key),
      contract,
    );
    const clock = new RequestClock(r);
    let retries = 0;
    const receipt = (usage: Usage | undefined, completed: boolean) => {
      if (!hooks || key === undefined) return;
      const timing = {
        ...clock.report(),
        ...(retries ? { retries } : {}),
        completed,
      };
      if (!usage) return hooks.unknown?.(key, timing);
      hooks.settle(key, usage, {
        ...timing,
        probe: true,
        model: p.model,
        ...(!completed ? { rejected: true as const } : {}),
      });
    };
    const calls: Call[] = [];
    const msg: Message = { role: "assistant", content: "", calls };
    let usage: Usage | undefined;
    for await (const e of generate(p, r, signal, (value) => {
      streamed &&= value;
    })) {
      clock.event(e);
      if ("retries" in e && e.retries) retries = e.retries;
      if (e.type === "usage") usage = e.usage;
      if (e.type === "text.delta") msg.content += e.text;
      if (e.type === "tool.complete") calls.push(e.call);
      if (e.type === "completed") msg.native = e.native;
      if (e.type === "error" || e.type === "cancelled") {
        receipt(e.rejected ? { input: 0, output: 0 } : undefined, false);
        if (e.type === "error") throw new Error(e.message);
        signal.throwIfAborted();
      }
    }
    receipt(usage, true);
    if (!usage) metered = false;
    else {
      const charge = settlement(usage, p.tariff);
      billedMicros += charge.cost ?? 0;
      conservative ||= charge.unclassifiedInput !== undefined;
      for (const k of Object.keys(total) as (keyof Usage)[])
        if (usage[k] === undefined) delete total[k];
        else total[k] = total[k]! + usage[k]!;
    }
    r.messages.push(msg);
    return { msg, calls };
  }
  const first = await turn();
  const call = first.calls[0];
  let ok = false;
  if (
    first.calls.length === 1 &&
    call.arguments.nonce === nonce &&
    Object.keys(call.arguments).length === 1
  ) {
    const secret = randomUUID();
    r.messages.push({ role: "tool", callId: call.id, content: secret });
    const second = await turn();
    ok = !second.calls.length && second.msg.content.trim() === secret;
  }
  const t = p.tariff,
    micros = metered && t ? billedMicros : null;
  const result: Probe = {
    ...cap,
    tools: ok ? "yes" : "no",
    // Not requesting a stream tells us nothing about a sibling profile
    // that targets the same account and model with streaming enabled.
    streamingTools:
      ok && wirePolicy(p, cap).streamingTools
        ? streamed
          ? "yes"
          : "no"
        : "unknown",
    usage: metered ? total : undefined,
    time: new Date(start).toISOString(),
    durationMs: Date.now() - start,
    currency: t?.currency,
    cost: micros === null ? undefined : micros / 1e6,
    costBasis:
      micros === null
        ? undefined
        : conservative
          ? "conservative-estimate"
          : "tariff-estimate",
  };
  if (scope(p) === account) observedProbe(p, result);
  return result;
}

type Factory = (profile: Profile) => ProviderAdapter;
const builtin: Factory = (p) => ({
  listModels: (signal, observe) =>
    list(
      p,
      AbortSignal.any([signal, AbortSignal.timeout(p.timeoutMs ?? 15000)]),
      observe,
    ),
  probe: (model, signal, hooks) => probe({ ...p, model }, signal, hooks),
  generate: (r, signal) => generate(p, r, signal),
  estimate: (r) => ({
    input: inputEstimate(p, r, prepare(p, r).body),
    output: requestedOutput(p, r),
  }),
});
const factories = new Map<string, Factory>(
  ["chat-completions", "responses", "ollama"].map((id) => [id, builtin]),
);
export function registerAdapter(protocol: string, factory: Factory) {
  if (factories.has(protocol)) throw Error("Adapter already registered");
  factories.set(protocol, factory);
}
export function createAdapter(profile: Profile): ProviderAdapter {
  const p = structuredClone(profile);
  checkProfile(p, "profile", true);
  const factory = factories.get(p.protocol);
  if (!factory) throw new Error("Unsupported protocol " + p.protocol);
  return factory(p);
}
