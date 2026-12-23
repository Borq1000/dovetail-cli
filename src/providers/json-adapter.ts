import { isDeepStrictEqual } from "node:util";
import { parseWireJson, ProtocolError, readJson } from "./transport.js";
import type { ModelRequest, Profile } from "./types.js";

// Keep the digest in the protocol identity. Recipient grants, SDK consent,
// tariff ceilings and history all bind to this exact edition of the mapping.
export const adapterName = /^json-[a-z][a-z0-9-]{0,47}$/;
// Preserve existing in-process factories, including names such as json-test.
export const isJsonAdapter = (p: Profile) =>
  p.protocol.startsWith("json-") && p.protocol.includes("@");

export function checkJsonProfile(p: Profile) {
  const [name, digest, extra] = p.protocol.split("@");
  if (
    !adapterName.test(name) ||
    !digest ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    extra !== undefined
  )
    throw new ProtocolError(
      "Invalid protocol pin. Use dovetail adapter connect",
    );
  if (
    p.model !== p.model.trim() ||
    /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(p.model)
  )
    throw new ProtocolError("Invalid JSON adapter model ID");
  if (
    p.apiKeyEnv !== undefined ||
    p.effort !== undefined ||
    p.thinking !== undefined ||
    Object.keys(p.params ?? {}).length ||
    Object.keys(p.capabilities ?? {}).some(
      (key) => key !== "contextTokens" && key !== "maxOutputTokens",
    )
  )
    throw new ProtocolError(
      "JSON adapters support only text and token limits, without credentials",
    );
}

function exact(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

type Paths<K extends string> = Record<K, string[]>;
function paths<K extends string>(
  value: unknown,
  fields: readonly K[],
): Paths<K> {
  if (!exact(value, fields)) throw new Error();
  const result = {} as Paths<K>;
  const prior: string[] = [];
  for (const field of fields) {
    const path = value[field];
    if (typeof path !== "string") throw new Error();
    const parts = path.split(".");
    if (
      parts.length > 8 ||
      parts.some(
        (key) =>
          !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key) ||
          key === "prototype" ||
          Object.hasOwn(Object.prototype, key),
      ) ||
      prior.some(
        (p) =>
          p === path || p.startsWith(path + ".") || path.startsWith(p + "."),
      )
    )
      throw new Error();
    prior.push(path);
    result[field] = parts;
  }
  return result;
}

// Only write to a fresh object along validated, prefix-free paths.
function packet<K extends string>(map: Paths<K>, values: Record<K, unknown>) {
  const data: Record<string, unknown> = {};
  for (const key of Object.keys(map) as K[]) {
    const parts = map[key];
    let dest = data;
    for (const part of parts.slice(0, -1)) {
      if (!Object.hasOwn(dest, part)) dest[part] = {};
      dest = dest[part] as Record<string, unknown>;
    }
    dest[parts.at(-1)!] = values[key];
  }
  return data;
}

export function parseMapping(data: Uint8Array) {
  try {
    const raw = parseWireJson(
      new TextDecoder("utf-8", { fatal: true }).decode(data),
    );
    if (
      !exact(raw, ["version", "protocol", "request", "response"]) ||
      raw.version !== 1 ||
      typeof raw.protocol !== "string" ||
      !adapterName.test(raw.protocol)
    )
      throw new Error();
    return {
      protocol: raw.protocol,
      request: paths(raw.request, ["model", "messages", "maxOutputTokens"]),
      response: paths(raw.response, ["completed", "text", "input", "output"]),
    };
  } catch {
    // Neither validation errors nor JSON syntax errors should echo file bytes.
    throw new ProtocolError(
      "Invalid JSON adapter manifest. Check version, protocol and field paths",
    );
  }
}

type Mapping = ReturnType<typeof parseMapping>;
export type JsonAdapter = Mapping & { id: string; verify(): void };

export function encodeJson(
  adapter: JsonAdapter,
  model: string,
  r: ModelRequest,
  maxOutputTokens: number,
) {
  if (
    r.image ||
    r.outputSchema ||
    r.toolChoice ||
    r.tools?.length ||
    !r.messages.length ||
    r.messages.some(
      (m) =>
        !["system", "assistant", "user"].includes(m.role) ||
        typeof m.content !== "string" ||
        m.calls?.length ||
        m.callId ||
        m.native,
    )
  )
    throw new ProtocolError("JSON adapter requires plain text messages");
  return packet(adapter.request, {
    model,
    maxOutputTokens,
    messages: r.messages.map(({ role, content }) => ({ role, content })),
  });
}

export async function readAdapterResponse(
  adapter: Mapping,
  response: Response,
) {
  const mediaType = response.headers.get("content-type")?.split(";")[0].trim();
  if (
    response.status !== 200 ||
    mediaType?.toLowerCase() !== "application/json"
  ) {
    await response.body?.cancel();
    throw new ProtocolError("Expected HTTP 200 and application/json");
  }
  return decodeJson(adapter, await readJson(response));
}

export function decodeJson(adapter: Mapping, data: unknown) {
  function get(path: string[]): unknown {
    let node = data;
    for (const key of path) {
      if (!node || typeof node !== "object" || !Object.hasOwn(node, key))
        return;
      node = (node as Record<string, unknown>)[key];
    }
    return node;
  }
  const map = adapter.response;
  const text = get(map.text),
    input = get(map.input),
    output = get(map.output);
  const count = (n: unknown): n is number =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  // Compare the entire envelope, including an explicit terminal marker.
  // A failure payload with incidental text or a partial bill cannot settle.
  if (
    typeof text !== "string" ||
    !text.trim() ||
    /\p{Cs}/u.test(text) ||
    !count(input) ||
    !count(output) ||
    !isDeepStrictEqual(
      data,
      packet(map, { text, input, output, completed: true }),
    )
  )
    throw new ProtocolError("Invalid or incomplete JSON adapter response");
  return { text, usage: { input, output } };
}
