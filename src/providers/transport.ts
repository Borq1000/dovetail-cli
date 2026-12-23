import { BudgetError } from "../store/ledger.js";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Profile, HttpObserver } from "./types.js";

export class ProtocolError extends Error {}
// Only explicit refusal before the generation stream can release a reservation.
// Timeouts, failed bodies and transport errors have unknown billing status.
export class RequestRefused extends ProtocolError {}

export function credential(p: Profile) {
  if (!p.apiKeyEnv) return "";
  const key = process.env[p.apiKeyEnv];
  if (!key || /[\r\n]/.test(key))
    throw new ProtocolError("Missing or invalid " + p.apiKeyEnv);
  return key;
}

// Do not retain arbitrary headers, URLs or credentials. Rate-limit counters are
// observations for one response, not an account balance or an enforceable cap.
const limits = new Map<
  string,
  { time: number; httpStatus: number; headers: Record<string, string> }
>();
function limitKey(p: Profile, token: string) {
  return createHash("sha256")
    .update(JSON.stringify([p.provider, p.protocol, p.baseURL, p.model, token]))
    .digest("hex");
}
export function lastLimits(p: Profile) {
  const token = p.apiKeyEnv ? process.env[p.apiKeyEnv] : "";
  if (p.apiKeyEnv && (!token || /[\r\n]/.test(token))) return;
  const last = limits.get(limitKey(p, token ?? ""));
  if (!last) return;
  const age = Date.now() - last.time;
  return {
    source: "HTTP response headers",
    httpStatus: last.httpStatus,
    time: new Date(last.time).toISOString(),
    ageMs: age >= 0 ? age : null,
    headers: { ...last.headers },
  };
}
// A duration must cover the entire value, in descending units, with at
// most one fractional component at the end. Never infer a reset instant.
const resetUnits = { d: 86400000, h: 3600000, m: 60000, s: 1000, ms: 1 };
function validReset(value: string) {
  let offset = 0,
    prior = Infinity,
    total = 0;
  for (const part of value.matchAll(/(\d+(?:\.\d+)?)(ms|[smhd])/g)) {
    const unit = resetUnits[part[2] as keyof typeof resetUnits];
    if (part.index !== offset || unit >= prior) return false;
    offset += part[0].length;
    if (part[1].includes(".") && offset !== value.length) return false;
    total += Number(part[1]) * unit;
    prior = unit;
  }
  return offset === value.length && total <= Number.MAX_SAFE_INTEGER;
}
function track(key: string, response: Response, time: number) {
  const headers: Record<string, string> = {};
  for (const kind of ["requests", "tokens"]) {
    for (const field of ["limit", "remaining", "reset"]) {
      const name = "x-ratelimit-" + field + "-" + kind;
      const v = response.headers.get(name);
      if (
        v &&
        v.length <= 64 &&
        (field === "reset"
          ? validReset(v)
          : /^[0-9]+$/.test(v) && Number.isSafeInteger(Number(v)))
      )
        headers[name] = v;
    }
    const remaining = "x-ratelimit-remaining-" + kind;
    if (
      Number(headers[remaining]) > Number(headers["x-ratelimit-limit-" + kind])
    )
      delete headers[remaining];
  }
  if (Object.keys(headers).length)
    limits.set(key, { time, httpStatus: response.status, headers });
  else limits.delete(key);
}
function retryMs(value: string | null) {
  if (!value) return 300;
  const ms = /^\d+$/.test(value)
    ? 1000 * Number(value)
    : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : 300;
}

// Never retry transport failures with unknown completion state. Only 429
// explicitly rejects generation. 5xx retry is restricted to catalogue GETs.
export async function request(
  p: Profile,
  suffix: string,
  signal: AbortSignal,
  body?: unknown,
  onRetry?: (count: number) => void,
  retry = true,
  beforeDispatch?: () => void,
  observe?: HttpObserver,
) {
  const token = credential(p);
  // A mutable profile may point at a different model when headers arrive.
  const quotaKey = limitKey(p, token);
  const request = randomUUID();
  for (let i = 0; ; i++) {
    let response: Response;
    const info = { request, number: i + 1, started: Date.now() };
    // The generation may have changed while waiting for the first dispatch
    // or a retry after an explicit HTTP 429. No request has been accepted.
    try {
      observe?.({ ...info, result: "intent" });
      // The write may have waited on SQLite. Validate after it.
      beforeDispatch?.();
      signal.throwIfAborted();
    } catch (error) {
      observe?.({ ...info, result: "withheld", time: Date.now() });
      if (error instanceof RequestRefused) throw error;
      if (error instanceof BudgetError)
        throw new RequestRefused(
          "Budget policy changed or provider ceiling expired before dispatch",
        );
      throw new RequestRefused(
        "Recipient, memory or permission changed before dispatch",
      );
    }
    try {
      signal.throwIfAborted();
      if (i > 0) onRetry?.(i);
      response = await fetch(p.baseURL.replace(/\/+$/, "") + suffix, {
        signal,
        redirect: "manual",
        method: body ? "POST" : "GET",
        headers: {
          "Content-Type": "application/json",
          // Avoid reusing a retiring local model worker's socket for an
          // irreversible POST. Never replay a possibly accepted request.
          ...(body && p.baseURL.startsWith("http://")
            ? { Connection: "close" }
            : {}),
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      observe?.({
        ...info,
        result: signal.aborted
          ? signal.reason?.name === "TimeoutError"
            ? "timeout"
            : "aborted"
          : "network",
        time: Date.now(),
      });
      throw new ProtocolError(
        signal.aborted
          ? "Provider timeout or cancellation"
          : "Network failure, result unknown",
      );
    }
    const code = response.status;
    const received = Date.now();
    const ms = retryMs(response.headers.get("retry-after"));
    try {
      observe?.({
        ...info,
        result: "headers",
        time: received,
        status: code,
        ...(code === 429 || (!body && code >= 500) ? { retryAfterMs: ms } : {}),
      });
    } catch (error) {
      await response.body?.cancel().catch(() => {});
      throw error;
    }
    track(quotaKey, response, received);
    if (response.ok) return response;
    await response.body?.cancel();
    if (
      retry &&
      i === 0 &&
      (code === 429 || (!body && code >= 500)) &&
      ms <= 2000
    ) {
      try {
        await delay(ms, undefined, { signal });
      } catch (error) {
        // The rejected POST was the only attempt. An interruption during
        // backoff cannot turn that refusal into a possibly accepted retry.
        if (code === 429 && signal.aborted)
          throw new RequestRefused("HTTP 429 retry cancelled before dispatch");
        throw error;
      }
      continue;
    }
    const reason =
      code === 401
        ? "check API key"
        : code === 403
          ? "check account and model access"
          : code === 429
            ? "rate limited, retry after " + ms + " ms"
            : code >= 300 && code < 400
              ? "redirect refused"
              : "provider request failed";
    const ErrorType = [401, 403, 404, 405, 413, 415, 422, 429].includes(code)
      ? RequestRefused
      : ProtocolError;
    throw new ErrorType("HTTP " + code + " " + reason);
  }
}

async function* chunks(response: Response) {
  if (!response.body) throw new ProtocolError("Empty response");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const reader = response.body.getReader();
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 16 * 1024 * 1024)
        throw new ProtocolError("Response too large");
      yield decoder.decode(value, { stream: true });
    }
    yield decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// JSON.parse keeps only the last value of duplicate keys and maps a huge
// exponent to Infinity. Either can change a call between validation and replay.
// In valid JSON each colon outside a string denotes one object member. Compare
// that count with the parsed objects, including keys written with escapes.
export function parseWireJson(text: string) {
  let members = 0;
  const parsed = JSON.parse(text, (_, value) => {
    if (typeof value === "number" && !Number.isFinite(value))
      throw new ProtocolError("Invalid provider number");
    if (value && typeof value === "object" && !Array.isArray(value))
      members += Object.keys(value).length;
    return value;
  });
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ":") members--;
  }
  if (members !== 0) throw new ProtocolError("Duplicate provider JSON key");
  return parsed;
}

export async function readJson(response: Response) {
  let text = "";
  for await (const chunk of chunks(response)) text += chunk;
  return parseWireJson(text);
}

export function ensure(valid: unknown): asserts valid {
  if (!valid)
    throw new ProtocolError("Malformed or ambiguous provider response");
}

export function validId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= 2048 &&
    id.trim() === id &&
    !/[\u0000-\u001f\u007f]/.test(id)
  );
}

// null is reserved for the SSE [DONE] marker. A JSON literal must never
// masquerade as an end-of-stream event in another framing mode.
function record(value: unknown): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ProtocolError("Invalid event payload");
  return value;
}

export async function* frames(
  response: Response,
  mode: "sse" | "ndjson" | "json",
) {
  if (mode === "json") {
    yield record(await readJson(response));
    return;
  }
  const separator = mode === "sse" ? /\r\n?|\n/g : /\n/g;
  let skipLF = false,
    buffer = "",
    data: string[] = [];
  for await (const chunk of chunks(response)) {
    if (!chunk) continue;
    // SSE accepts CR, LF and CRLF. Consume a CR immediately and suppress
    // the optional second byte even when it arrives in another chunk.
    let start = skipLF && chunk.startsWith("\n") ? 1 : 0;
    skipLF = mode === "sse" && chunk.endsWith("\r");
    separator.lastIndex = start;
    let match;
    while ((match = separator.exec(chunk))) {
      const line = buffer + chunk.slice(start, match.index);
      buffer = "";
      start = separator.lastIndex;
      if (mode === "ndjson") {
        if (line.trim()) yield record(parseWireJson(line));
      } else if (line === "") {
        if (data.length) {
          const value = data.join("\n");
          data = [];
          if (value.trim() === "[DONE]") {
            yield null;
            return;
          }
          yield record(parseWireJson(value));
        }
      } else if (line.startsWith("data:"))
        data.push(line.slice(5).replace(/^ /, ""));
    }
    buffer += chunk.slice(start);
  }
  if (mode === "ndjson" && buffer.trim()) yield record(parseWireJson(buffer));
  else if (data.length || buffer.trim())
    throw new ProtocolError("Truncated event");
}
