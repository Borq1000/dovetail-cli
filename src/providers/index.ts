import { price } from "../store/ledger.js";
import { randomUUID } from "node:crypto";
import { capabilities, checkProfile } from "./config.js";
import { generate, prepare, scope } from "./protocol.js";
import { readJson, request, ProtocolError, credential } from "./transport.js";
import type {
  Profile,
  ProviderAdapter,
  ModelDescriptor,
  ModelRequest,
  Probe,
  ProbeHooks,
  Message,
  Call,
  Usage,
} from "./types.js";
export * from "./types.js";
export { parseProfiles, presets, capabilities } from "./config.js";

const catalog = new Map<string, { time: number; models: ModelDescriptor[] }>();
export function cachedModels(p: Profile) {
  return structuredClone(catalog.get(scope(p)));
}

async function list(p: Profile, signal: AbortSignal) {
  const key = scope(p);
  const cached = catalog.get(key);
  signal.throwIfAborted();
  if (cached && Date.now() - cached.time < 300000)
    return structuredClone(cached.models);
  const fetchList = async (path: string) =>
    readJson(await request(p, path, signal));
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
      for (const row of data.data ?? data) {
        const supports = row.capabilities?.function_calling;
        models.push({
          id: row.id,
          capabilities: {
            tools:
              typeof supports === "boolean"
                ? supports
                  ? "yes"
                  : "no"
                : "unknown",
            contextTokens: row.max_context_length,
          },
        });
      }
    }
    for (const m of models)
      if (typeof m.id !== "string" || /[\u0000-\u001f]/.test(m.id))
        throw Error();
  } catch (e) {
    if (signal.aborted) signal.throwIfAborted();
    if (e instanceof ProtocolError) throw e;
    throw new ProtocolError(
      "Invalid model catalogue, specify model ID manually",
    );
  }
  catalog.set(key, { time: Date.now(), models: structuredClone(models) });
  return models;
}

async function probe(
  p: Profile,
  signal: AbortSignal,
  hooks?: ProbeHooks,
): Promise<Probe> {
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
  const total: Usage = { input: 0, output: 0, cached: 0, reasoning: 0 };
  let metered = true,
    streamed = true;
  let billedMicros = 0;
  async function turn() {
    signal.throwIfAborted();
    credential(p);
    const estimate = {
      input: Buffer.byteLength(JSON.stringify(prepare(p, r).body)) + 64,
      output: Math.min(512, cap.maxOutputTokens ?? Infinity),
    };
    if (estimate.input + estimate.output > (cap.contextTokens ?? 32768))
      throw new Error("Probe context exceeds model window");
    const key = hooks?.reserve(estimate);
    const started = performance.now();
    let firstMs: number | undefined,
      retries = 0;
    const settle = (usage: Usage, completed: boolean) => {
      if (hooks && key !== undefined)
        hooks.settle(key, usage, {
          probe: true,
          model: p.model,
          durationMs: performance.now() - started,
          firstMs,
          ...(retries ? { retries } : {}),
          completed,
          ...(!completed ? { rejected: true as const } : {}),
        });
    };
    const calls: Call[] = [];
    const msg: Message = { role: "assistant", content: "", calls };
    let usage: Usage | undefined;
    for await (const e of generate(p, r, signal, (value) => {
      streamed &&= value;
    })) {
      firstMs ??= performance.now() - started;
      if ("retries" in e && e.retries) retries = e.retries;
      if (e.type === "usage") usage = e.usage;
      if (e.type === "text.delta") msg.content += e.text;
      if (e.type === "tool.complete") calls.push(e.call);
      if (e.type === "completed") msg.native = e.native;
      if (e.type === "error") {
        if (e.rejected) settle({ input: 0, output: 0 }, false);
        throw new Error(e.message);
      }
      if (e.type === "cancelled") signal.throwIfAborted();
    }
    if (!usage) metered = false;
    else {
      settle(usage, true);
      billedMicros += price(usage, p.tariff) ?? 0;
      for (const k of Object.keys(total) as (keyof Usage)[])
        total[k] = total[k]! + (usage[k] ?? 0);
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
  return {
    ...cap,
    tools: ok ? "yes" : "no",
    streamingTools: ok
      ? !streamed || cap.streaming === "no" || cap.streamingTools === "no"
        ? "no"
        : "yes"
      : "unknown",
    usage: metered ? total : undefined,
    time: new Date(start).toISOString(),
    durationMs: Date.now() - start,
    currency: t?.currency,
    cost: micros === null ? undefined : micros / 1e6,
  };
}

type Factory = (profile: Profile) => ProviderAdapter;
const builtin: Factory = (p) => ({
  listModels: (signal) =>
    list(
      p,
      AbortSignal.any([signal, AbortSignal.timeout(p.timeoutMs ?? 15000)]),
    ),
  probe: (model, signal, hooks) =>
    probe(
      { ...p, model, capabilities: { ...p.capabilities, tools: "unknown" } },
      signal,
      hooks,
    ),
  generate: (r, signal) => generate(p, r, signal),
  estimate: (r) => ({
    input: Buffer.byteLength(JSON.stringify(prepare(p, r).body)) + 64,
    output: Math.min(
      r.maxOutputTokens ?? 2048,
      p.capabilities?.maxOutputTokens ?? Infinity,
    ),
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
  checkProfile(p);
  const factory = factories.get(p.protocol);
  if (!factory) throw new Error("Unsupported protocol " + p.protocol);
  return factory(p);
}
