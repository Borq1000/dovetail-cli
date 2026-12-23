import { observeFrame } from "./timing.js";
import { randomUUID, createHash } from "node:crypto";
import type {
  Call,
  Profile,
  ModelRequest,
  HttpObserver,
  ModelEvent,
  Usage,
} from "./types.js";
import {
  ProtocolError,
  RequestRefused,
  frames,
  credential,
  request,
} from "./transport.js";
import {
  capabilities,
  requestedOutput,
  contextLimit,
  validateControls,
} from "./capabilities.js";

// A request-local callback is never serialized or included in a replay.
const dispatchGuards = new WeakMap<ModelRequest, {
  check: () => void;
  observe?: HttpObserver;
  contract?: string;
}>();
export function beforeDispatch(
  request: ModelRequest,
  check: () => void,
  observe?: HttpObserver,
  contract?: string,
) {
  dispatchGuards.set(request, { check, observe, contract });
}
export function scope(p: Profile) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        p.provider,
        p.baseURL,
        p.protocol,
        p.model,
        credential(p),
      ]),
    )
    .digest("hex");
}

function ensure(valid: unknown): asserts valid {
  if (!valid)
    throw new ProtocolError("Malformed or ambiguous provider response");
}

function messages(p: Profile, r: ModelRequest) {
  if (r.image) {
    if (
      !["responses", "chat-completions", "ollama"].includes(p.protocol) ||
      capabilities(p).images !== "yes"
    )
      throw new ProtocolError("Image input unsupported by this profile");
    ensure(
      r.messages.length === 1 &&
        r.messages[0].role === "user" &&
        !r.tools?.length &&
        !r.toolChoice,
    );
    const text = r.messages[0].content;
    const data = r.image.base64();
    const url = "data:image/png;base64," + data;
    if (p.protocol === "ollama")
      return [{ role: "user", content: text, images: [data] }];
    const content =
      p.protocol === "responses"
        ? [
            { type: "input_text", text },
            { type: "input_image", image_url: url },
          ]
        : [
            { type: "text", text },
            { type: "image_url", image_url: { url } },
          ];
    return [{ role: "user", content }];
  }
  const pending = new Map<string, string>();
  const encoded: unknown[] = [];
  for (const m of r.messages) {
    if (m.role === "tool") {
      const id = m.callId && pending.get(m.callId);
      ensure(id);
      pending.delete(m.callId!);
      encoded.push(
        p.protocol === "responses"
          ? { type: "function_call_output", call_id: id, output: m.content }
          : p.protocol === "ollama"
            ? { role: "tool", tool_name: id, content: m.content }
            : { role: "tool", tool_call_id: id, content: m.content },
      );
      continue;
    }
    ensure(!pending.size);
    if (m.role === "assistant" && m.calls?.length) {
      const packet = m.native?.[0] as {
        scope: string;
        items: unknown[];
        ids: string[];
      };
      ensure(
        packet?.scope === scope(p) && packet.ids.length === m.calls.length,
      );
      m.calls.forEach((c, i) => pending.set(c.id, packet.ids[i]));
      encoded.push(...packet.items);
    } else encoded.push({ role: m.role, content: m.content });
  }
  ensure(!pending.size);
  return encoded;
}

// Base64 represents pixels on the wire, not text tokens. With visual input
// reserve the full context as a conservative local billing estimate. The
// provider still decides how many visual tokens fit. No generic token formula.
export function inputEstimate(p: Profile, r: ModelRequest, body: unknown) {
  const size = Buffer.byteLength(JSON.stringify(body)) + 64;
  if (!r.image) return size;
  const capacity = contextLimit(p) - requestedOutput(p, r);
  if (size - r.image.base64().length >= capacity)
    throw new ProtocolError("Image prompt exceeds context window");
  return capacity;
}

export function prepare(p: Profile, r: ModelRequest) {
  validateControls(p);
  const cap = capabilities(p);
  if (r.toolChoice === "required" && (!r.tools?.length || cap.tools === "no"))
    throw new ProtocolError("Required tools unsupported for model");

  if (r.outputSchema && cap.structuredOutput !== "yes")
    throw new ProtocolError("Structured output unsupported or unconfirmed");
  const format = r.outputSchema
    ? { name: "dovetail_result", strict: true, schema: r.outputSchema }
    : undefined;
  const tools =
    cap.tools === "no" || !r.tools?.length
      ? undefined
      : r.tools.map(({ name, description, parameters }) => ({
          name,
          description,
          parameters,
        }));
  const stream =
    cap.streaming !== "no" && (!tools || cap.streamingTools !== "no");
  const base = { model: p.model, stream };
  const limit = requestedOutput(p, r);
  const serial = tools && cap.parallelTools === "no";
  const enforceSerial = serial ? { parallel_tool_calls: false } : {};
  // Ollama's native chat request has no parallel_tool_calls switch. Keep
  // its instruction in the estimated wire body and reject violations below.
  if (serial && p.protocol === "ollama") {
    const [first, ...rest] = r.messages;
    const existing = first?.role === "system";
    const content =
      (existing ? first.content + "\n" : "") +
      "Return at most one tool call per response.";
    r = {
      ...r,
      messages: [{ role: "system", content }, ...(existing ? rest : r.messages)],
    };
  }
  const input = messages(p, r);
  ensure(Number.isSafeInteger(limit) && limit > 0);
  if (p.protocol === "responses")
    return {
      suffix: "/responses",
      body: {
        ...p.params,
        ...base,
        ...enforceSerial,
        store: false,
        input,
        ...(format
          ? { text: { format: { type: "json_schema", ...format } } }
          : {}),
        include: ["reasoning.encrypted_content"],
        reasoning: p.effort ? { effort: p.effort } : undefined,
        max_output_tokens: limit,
        tool_choice:
          p.provider === "openai" && tools ? r.toolChoice : undefined,
        tools: tools?.map((t) => ({
          type: "function",
          ...t,
          // Closed zero-argument functions have no optional fields to normalize.
          strict:
            p.provider === "openai" &&
            t.parameters.type === "object" &&
            t.parameters.additionalProperties === false &&
            JSON.stringify(t.parameters.properties) === "{}" &&
            JSON.stringify(t.parameters.required) === "[]" &&
            Object.keys(t.parameters).length === 4,
        })),
      },
    };
  const chat = {
    ...base,
    messages: input,
    tools: tools?.map((t) => ({ type: "function", function: t })),
  };
  if (p.protocol === "ollama")
    return {
      suffix: "/api/chat",
      body: {
        ...chat,
        ...(format ? { format: format.schema } : {}),
        think: p.effort ?? p.thinking,
        options: { ...p.params, num_predict: limit },
      },
    };
  return {
    suffix: "/chat/completions",
    body: {
      ...p.params,
      ...chat,
      ...(format
        ? { response_format: { type: "json_schema", json_schema: format } }
        : {}),
      ...enforceSerial,
      ...(p.thinking !== undefined
        ? { thinking: { type: p.thinking ? "enabled" : "disabled" } }
        : {}),
      reasoning_effort: p.effort,
      ...(p.provider === "openai"
        ? { store: false, max_completion_tokens: limit }
        : { max_tokens: limit }),
      tool_choice:
        p.provider === "custom" && tools && r.toolChoice === "required"
          ? "required"
          : undefined,
      stream_options:
        stream && ["openai", "hetzner"].includes(p.provider)
          ? { include_usage: true }
          : undefined,
    },
  };
}

function normalize(u: any): Usage | undefined {
  if (!u) return;
  const input = u.input_tokens ?? u.prompt_tokens ?? u.prompt_eval_count;
  const output = u.output_tokens ?? u.completion_tokens ?? u.eval_count;
  if (input == null || output == null) return;
  const cached =
    u.input_tokens_details?.cached_tokens ??
    u.prompt_tokens_details?.cached_tokens ??
    undefined;
  const cacheWrite =
    u.input_tokens_details?.cache_write_tokens ??
    u.prompt_tokens_details?.cache_write_tokens ??
    undefined;
  const reasoning =
    u.output_tokens_details?.reasoning_tokens ??
    u.completion_tokens_details?.reasoning_tokens ??
    undefined;
  ensure(
    [input, output, cached ?? 0, reasoning ?? 0, cacheWrite ?? 0].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) &&
      (cached ?? 0) + (cacheWrite ?? 0) <= input &&
      (reasoning ?? 0) <= output,
  );
  return {
    input,
    output,
    ...(cached !== undefined ? { cached } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
  };
}

type Part = { name: string; args: string; id: string };
export async function* generate(
  p: Profile,
  r: ModelRequest,
  external: AbortSignal,
  onTransport?: (streaming: boolean) => void,
): AsyncGenerator<ModelEvent> {
  const signal = AbortSignal.any([
    external,
    AbortSignal.timeout(p.timeoutMs ?? 120000),
  ]);
  let usage: Usage | undefined;
  const attempts: { retries?: number } = {};
  const guard = dispatchGuards.get(r);
  const observe = guard?.observe;
  let accepted: Parameters<HttpObserver>[0] | undefined;
  try {
    signal.throwIfAborted();
    const account = scope(p);
    const requested = capabilities(p);
    const contract = JSON.stringify(requested);
    // A listener can refresh the catalogue between reservation and generation.
    // Withhold the request before serialization so the hold can settle at zero.
    if (guard?.contract !== undefined && guard.contract !== contract)
      throw new RequestRefused(
        "Model capabilities changed after reservation. Review /profile and retry.",
      );
    const { suffix, body } = prepare(p, r);
    const output = requestedOutput(p, r);
    if (inputEstimate(p, r, body) + output > contextLimit(p))
      throw new ProtocolError("Serialized request exceeds context window");
    const response = await request(
      p,
      suffix,
      signal,
      body,
      (count) => {
        attempts.retries = count;
      },
      !r.image,
      () => {
        guard?.check();
        // A 429 backoff or a slow ledger write can outlive an observation.
        // Never retry a serialized request under a different model contract.
        if (scope(p) !== account || JSON.stringify(capabilities(p)) !== contract)
          throw new RequestRefused(
            "Model account or capabilities changed. Review /profile and retry.",
          );
      },
      observe &&
        ((receipt) => {
          observe(receipt);
          const status = receipt.status ?? 0;
          if (receipt.result === "headers" && status >= 200 && status < 300)
            accepted = receipt;
        }),
    );
    const ollama = p.protocol === "ollama",
      responses = p.protocol === "responses";
    const json =
      !body.stream ||
      response.headers.get("content-type")?.split(";")[0] ===
        "application/json";
    onTransport?.(!json);
    const parts = new Map<number, Part>();
    const deltas = new Map<number, { id: string; args: string }>();
    let items: unknown[] = [],
      text = "",
      thinking = "",
      finished = false,
      done = json;
    for await (const frame of frames(
      response,
      json ? "json" : ollama ? "ndjson" : "sse",
    )) {
      signal.throwIfAborted();
      observeFrame(r);
      if (frame === null) {
        done = true;
        break;
      }
      ensure(!frame.error);
      let delta = "";
      if (responses) {
        if (frame.type === "response.output_text.delta") delta = frame.delta;
        if (frame.type === "response.function_call_arguments.delta") {
          ensure(
            Number.isSafeInteger(frame.output_index) &&
              frame.output_index >= 0 &&
              typeof frame.delta === "string" &&
              typeof frame.item_id === "string" &&
              frame.item_id,
          );
          const partial = deltas.get(frame.output_index) ?? {
            id: frame.item_id,
            args: "",
          };
          ensure(partial.id === frame.item_id);
          partial.args += frame.delta;
          deltas.set(frame.output_index, partial);
          yield {
            type: "tool.delta",
            index: frame.output_index,
            delta: frame.delta,
          };
        }
        if (frame.type === "response.completed" || json) {
          const result = json ? frame : frame.response;
          usage = normalize(result.usage);
          ensure(result.status === "completed" && Array.isArray(result.output));
          for (const [index, partial] of deltas) {
            const item = result.output[index];
            ensure(
              item?.type === "function_call" &&
                item.id === partial.id &&
                item.arguments === partial.args,
            );
          }
          items = result.output;
          for (const item of result.output) {
            ensure(
              ["message", "reasoning", "function_call"].includes(item.type),
            );
            ensure(item.role === undefined || item.role === "assistant");
            if (item.type === "function_call") {
              ensure(!item.status || item.status === "completed");
              parts.set(parts.size, {
                name: item.name,
                id: item.call_id,
                args: item.arguments,
              });
            }
            if (item.type === "message" && !text)
              for (const block of item.content)
                delta += block.text ?? block.refusal ?? "";
          }
          finished = done = true;
        } else
          ensure(
            !["response.failed", "response.incomplete", "error"].includes(
              frame.type,
            ),
          );
      } else {
        const choices = frame.choices;
        if (!ollama) {
          // A cumulative receipt is valid only through the most recent output.
          // An empty stop frame can follow the last metered delta.
          const payload = choices?.[0]?.message ?? choices?.[0]?.delta ?? {};
          const emitted = Object.entries(payload).some(
            ([key, value]) =>
              key !== "role" &&
              value != null &&
              value !== "" &&
              (!Array.isArray(value) || value.length > 0),
          );
          if (frame.usage != null || emitted) usage = normalize(frame.usage);
          ensure(Array.isArray(choices) && choices.length <= 1);
          if (!choices.length) continue;
        }
        ensure(!finished);
        const choice = ollama ? frame : choices[0];
        ensure(choice.index == null || choice.index === 0);
        const m = choice.message ?? choice.delta ?? {};
        delta = Array.isArray(m.content)
          ? m.content
              .filter((b: any) => b.type === "text")
              .map((b: any) => b.text)
              .join("")
          : (m.content ?? "");
        if (ollama) thinking += m.thinking ?? "";
        const calls = m.tool_calls ?? [];
        ensure(Array.isArray(calls));
        for (const [i, t] of calls.entries()) {
          const index = ollama ? parts.size : (t.index ?? (json ? i : 0));
          ensure(Number.isSafeInteger(index) && index >= 0 && index < 128);
          const part = parts.get(index) ?? { name: "", args: "", id: "" };
          if (t.id) {
            ensure(!part.id || part.id === t.id);
            part.id = t.id;
          }
          const f = t.function;
          ensure(f);
          if (f.name) {
            ensure(!part.name || part.name === f.name);
            part.name = f.name;
          }
          const arg =
            typeof f.arguments === "string"
              ? f.arguments
              : JSON.stringify(f.arguments ?? "");
          if (f.arguments != null) {
            part.args += arg;
            yield { type: "tool.delta", index, delta: arg };
          }
          parts.set(index, part);
        }
        if (ollama && frame.done) {
          usage = normalize(frame);
          ensure(!frame.done_reason || frame.done_reason === "stop");
          finished = done = true;
        } else if (choice.finish_reason) {
          ensure(["stop", "tool_calls"].includes(choice.finish_reason));
          ensure(choice.finish_reason !== "tool_calls" || parts.size);
          finished = true;
        }
      }
      ensure(typeof delta === "string");
      if (delta) {
        text += delta;
        yield { type: "text.delta", text: delta };
      }
      if (finished && (ollama || responses)) break;
    }
    signal.throwIfAborted();
    if (!finished || !done)
      throw new ProtocolError("Incomplete provider stream");
    const ids: string[] = [],
      calls: Call[] = [];
    for (const [i, part] of [...parts].sort(([a], [b]) => a - b)) {
      const id = ollama ? part.name : part.id;
      ensure(
        i === calls.length &&
          typeof id === "string" &&
          id &&
          !ids.includes(id) &&
          typeof part.args === "string",
      );
      ensure(body.tools && r.tools?.some((t) => t.name === part.name));
      const args = JSON.parse(part.args);
      ensure(args && typeof args === "object" && !Array.isArray(args));
      ids.push(id);
      calls.push({ id: randomUUID(), name: part.name, arguments: args });
    }
    ensure(calls.length || text);
    // A catalogue refresh during generation cannot relax the sent contract.
    ensure(
      calls.length <= 1 ||
        (requested.parallelTools !== "no" &&
          capabilities(p).parallelTools !== "no"),
    );
    if (!responses)
      items = [
        {
          role: "assistant",
          content: text,
          ...(thinking ? { thinking } : {}),
          tool_calls: calls.map((c, i) =>
            ollama
              ? { function: { name: c.name, arguments: c.arguments } }
              : {
                  type: "function",
                  id: ids[i],
                  function: {
                    name: c.name,
                    arguments: JSON.stringify(c.arguments),
                  },
                },
          ),
        },
      ];
    if (usage) yield { type: "usage", usage, ...attempts };
    for (const call of calls) yield { type: "tool.complete", call };
    yield {
      type: "completed",
      ...attempts,
      ...(calls.length ? { native: [{ scope: scope(p), items, ids }] } : {}),
    };
  } catch (e) {
    // The request may have been accepted long before the stream failed.
    // Amend that attempt without overwriting the original header timestamp.
    if (accepted)
      observe?.({
        ...accepted,
        failedAt: Date.now(),
        bodyError: signal.aborted
          ? signal.reason?.name === "TimeoutError"
            ? "timeout"
            : "aborted"
          : "incomplete",
      });
    // Intermediate cumulative counters are not final receipts. Keep the
    // reservation open if completion was lost or the response is malformed.
    const refusal =
      e instanceof RequestRefused ? { rejected: true as const } : {};
    if (external.aborted) yield { type: "cancelled", ...attempts, ...refusal };
    else
      yield {
        type: "error",
        ...attempts,
        ...refusal,
        message: signal.aborted
          ? "Provider timeout"
          : e instanceof ProtocolError
            ? e.message
            : "Invalid provider response or broken transport",
      };
  }
}
