import { randomUUID } from "node:crypto";
import { createParser } from "eventsource-parser";

type ErrorBody = { code: number };
type Envelope = {
  jsonrpc: string;
  id: string;
  result?: unknown;
  error?: ErrorBody;
};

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
          if (done) return;
          const value = JSON.parse(data);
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
  if (type !== "application/json" && type !== "text/event-stream") {
    await response.body?.cancel();
    throw Error("Unexpected MCP HTTP " + response.status);
  }
  const message: Envelope = JSON.parse(
    await boundedStream(response.body, 2 ** 20, type === "text/event-stream"),
  );
  if (message.jsonrpc !== "2.0" || id !== message.id)
    throw Error("MCP ID mismatch");
  if (
    response.status === 404 &&
    message.error?.code === -32601 &&
    method === "tools/list"
  )
    return { tools: [] };
  if (!response.ok || message.error || !message.result)
    throw Error("MCP RPC failure " + (message.error?.code ?? response.status));
  return message.result;
}
