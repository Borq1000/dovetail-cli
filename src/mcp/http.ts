import { randomUUID } from "node:crypto";
import { createParser } from "eventsource-parser";
import { McpResponseFormat } from "./errors.js";

type ErrorBody = { code: number };
type Envelope = {
  jsonrpc: string;
  id?: string;
  result?: unknown;
  error?: ErrorBody;
};

function envelope(data: string): Envelope {
  let value;
  try {
    value = JSON.parse(data);
  } catch {
    throw new McpResponseFormat("JSON-RPC");
  }
  if (value?.jsonrpc !== "2.0") throw new McpResponseFormat("JSON-RPC");
  return value;
}

// Grant checks (including Windows DPAPI) and consent can outlive the peer's
// idle timeout. Don't leave OAuth sockets in the shared HTTP/1.1 pool for
// the next operation. A failed POST may already have taken effect.
export const oauthFetch: typeof fetch = (input, init) => {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  headers.set("Connection", "close");
  return fetch(input, { ...init, headers });
};

export async function boundedStream(
  body: ReadableStream<Uint8Array> | null,
  bytes: number,
  sse = false,
) {
  if (!body) throw Error("Missing MCP body");
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "",
    done = false;
  const parser = sse
    ? createParser({
        onEvent: ({ data }) => {
          // A priming event can set a stream ID without an RPC payload.
          if (done || data === "") return;
          const value = envelope(data);
          if (value.id !== undefined) {
            text = data;
            done = true;
          }
        },
      })
    : null;
  try {
    while (!done) {
      const chunk = await reader.read();
      if (chunk.done) {
        if (!parser) text += decoder.decode();
        break;
      }
      bytes -= chunk.value.byteLength;
      if (bytes < 0) throw Error("MCP response too large");
      const decoded = decoder.decode(chunk.value, { stream: true });
      if (parser) parser.feed(decoded);
      else text += decoded;
    }
    return text;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function headerName(value: string) {
  return /^[!-~](?:[ -~]*[!-~])?$/.test(value) &&
    !/^=\?base64\?.*\?=$/.test(value)
    ? value
    : "=?base64?" + Buffer.from(value).toString("base64") + "?=";
}

// Explicit binding. Never retry a request in another protocol after an uncertain effect.
export async function modernRequest(
  url: string,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
  authorization?: string,
  fetchFn: typeof fetch = fetch,
) {
  const version = "2026-07-28",
    id = randomUUID(),
    name = params.name ?? params.uri;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": version,
    "Mcp-Method": method,
  };
  if (authorization) headers.Authorization = authorization;
  if (typeof name === "string") headers["Mcp-Name"] = headerName(name);
  const response = await fetchFn(url, {
    method: "POST",
    headers,
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": version,
          "io.modelcontextprotocol/clientInfo": {
            name: "dovetail-code",
            version: "1",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const type = response.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  // Keep HTTP failures (including JSON 401 pages) on the normal auth path.
  // Only a missing tools/list method can describe a tool-less server.
  const missingTools = response.status === 404 && method === "tools/list";
  if (
    (!response.ok && !missingTools) ||
    (type !== "application/json" && type !== "text/event-stream")
  ) {
    await response.body?.cancel();
    if (response.ok) throw new McpResponseFormat("Content-Type");
    throw Error("Unexpected MCP HTTP " + response.status);
  }
  const message = envelope(
    await boundedStream(response.body, 2 ** 20, type === "text/event-stream"),
  );
  const hasError = Object.hasOwn(message, "error");
  if (
    id !== message.id ||
    Object.hasOwn(message, "result") === hasError ||
    (hasError && !Number.isInteger(message.error?.code))
  )
    throw new McpResponseFormat("JSON-RPC");
  if (missingTools && message.error?.code === -32601) return { tools: [] };
  if (!response.ok || hasError)
    throw Error("MCP RPC failure " + (message.error?.code ?? response.status));
  return message.result;
}
