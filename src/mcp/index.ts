import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Ajv } from "ajv";
import type { Extension } from "../broker.js";
import type { Call } from "../providers/index.js";
import type { Tool } from "../core/index.js";

type Server =
  | { command: string; args?: string[]; env?: string[] }
  | { url: string; bearerEnv?: string };
type Link = {
  client: Client;
  tools: Tool[];
  source: string;
  secrets: string[];
};
function clean(text: string, secrets: string[]) {
  for (const value of secrets)
    text = text
      .replaceAll(value, "[secret]")
      .replaceAll(JSON.stringify(value).slice(1, -1), "[secret]");
  return text;
}
function assert(ok: unknown, message = "Invalid mcp.json"): asserts ok {
  if (!ok) throw new Error(message);
}
const envName = (x: unknown) =>
  typeof x === "string" && /^[a-zA-Z_][a-zA-Z_0-9]*$/.test(x);
function env(name: string) {
  const value = process.env[name];
  assert(value && !/[\r\n]/.test(value), "Missing environment key " + name);
  return value;
}
const allowed = (obj: object, keys: string[]) =>
  Object.keys(obj).every((k) => keys.includes(k));
function validate(s: Server) {
  assert(s && typeof s === "object");
  if ("url" in s) {
    assert(
      allowed(s, ["url", "bearerEnv"]) &&
        typeof s.url === "string" &&
        (!s.bearerEnv || envName(s.bearerEnv)),
    );
    const u = new URL(s.url);
    assert(
      !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        (u.protocol === "https:" ||
          (u.protocol === "http:" &&
            ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname))),
      "MCP requires HTTPS or loopback",
    );
  } else {
    assert(
      allowed(s, ["command", "args", "env"]) &&
        typeof s.command === "string" &&
        isAbsolute(s.command) &&
        !/[.](cmd|bat)$/i.test(s.command),
    );
    assert(
      !s.args ||
        (Array.isArray(s.args) && s.args.every((a) => typeof a === "string")),
    );
    assert(!s.env || (Array.isArray(s.env) && s.env.every(envName)));
  }
}
async function transport(s: Server, home: string) {
  if ("url" in s) {
    const { StreamableHTTPClientTransport } =
      await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const url = new URL(s.url);
    return new StreamableHTTPClientTransport(url, {
      requestInit: {
        redirect: "error",
        headers: s.bearerEnv
          ? { Authorization: "Bearer " + env(s.bearerEnv) }
          : {},
      },
      fetch: (input, init) => {
        assert(
          new URL(input instanceof Request ? input.url : String(input)).href ===
            url.href,
          "MCP destination changed",
        );
        return fetch(input, { ...init, redirect: "error" });
      },
      reconnectionOptions: {
        maxRetries: 0,
        maxReconnectionDelay: 0,
        initialReconnectionDelay: 0,
        reconnectionDelayGrowFactor: 1,
      },
    });
  }
  const { StdioClientTransport } =
    await import("@modelcontextprotocol/sdk/client/stdio.js");
  return new StdioClientTransport({
    command: s.command,
    args: s.args,
    cwd: home,
    stderr: "ignore",
    maxBufferSize: 2 ** 20,
    env: Object.fromEntries((s.env ?? []).map((k) => [k, env(k)])),
  });
}

// Restrict schemas before passing external data to the JSON Schema compiler.
// In particular, never accept regexes, references or recursive combinators.
function schema(x: any, depth = 0) {
  assert(
    depth <= 6 &&
      x &&
      typeof x === "object" &&
      allowed(x, [
        "type",
        "description",
        "properties",
        "required",
        "additionalProperties",
        "enum",
        "items",
        "title",
        "default",
        "minimum",
        "maximum",
        "exclusiveMinimum",
        "exclusiveMaximum",
        "minLength",
        "maxLength",
        "minItems",
        "maxItems",
      ]),
    "Unsupported MCP schema",
  );
  if (x.properties)
    for (const [k, v] of Object.entries(x.properties)) {
      assert(!["__proto__", "constructor", "prototype"].includes(k));
      schema(v, depth + 1);
    }
  if (x.additionalProperties !== undefined)
    assert(typeof x.additionalProperties === "boolean");
  if (x.items) schema(x.items, depth + 1);
}
const limit = (signal: AbortSignal) => ({
  signal,
  timeout: 15000,
  maxTotalTimeout: 15000,
});
async function discover(id: string, client: Client, signal: AbortSignal) {
  const { ListToolsResultSchema } =
    await import("@modelcontextprotocol/sdk/types.js");
  const tools: Tool[] = [];
  const prefix = "mcp_" + id + "__";
  let cursor: string | undefined;
  const ajv = new Ajv({ strict: false, ownProperties: true });
  let page = 0;
  do {
    assert(++page <= 8, "MCP catalogue too large");
    const result = await client.request(
      { method: "tools/list", params: { cursor } },
      ListToolsResultSchema,
      limit(signal),
    );
    for (const t of result.tools) {
      const name = prefix + t.name;
      assert(
        /^[a-zA-Z0-9_-]{1,64}$/.test(name) &&
          !tools.some((x) => x.name === name),
        "Invalid MCP tool ID",
      );
      const parameters = t.inputSchema;
      delete parameters.$schema;
      assert(
        JSON.stringify(parameters).length <= 12000,
        "Oversized MCP schema",
      );
      schema(parameters);
      ajv.compile(parameters);
      tools.push({
        name,
        parameters,
        description: "Untrusted MCP: " + (t.description ?? "").slice(0, 800),
      });
      assert(
        tools.length <= 64 && JSON.stringify(tools).length <= 64000,
        "MCP catalogue too large",
      );
    }
    cursor = result.nextCursor;
  } while (cursor);
  return tools;
}

export class Mcp implements Extension {
  private links = new Map<string, Link>();
  constructor(
    private home: string,
    private approve: (detail: string) => Promise<boolean>,
  ) {}
  get tools() {
    return [...this.links.values()].flatMap((link) => link.tools);
  }
  private servers(): Record<string, Server> {
    const path = join(this.home, "mcp.json");
    if (!existsSync(path)) return {};
    const data = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    assert(
      data.version === 1 && data.servers && typeof data.servers === "object",
    );
    for (const [id, s] of Object.entries<Server>(data.servers)) {
      assert(/^[a-zA-Z0-9-]{1,20}$/.test(id));
      validate(s);
    }
    return data.servers;
  }
  private async disconnect(id: string) {
    const link = this.links.get(id);
    this.links.delete(id);
    await link?.client.close();
  }
  async close() {
    await Promise.all([...this.links.keys()].map((id) => this.disconnect(id)));
  }
  async command(args: string, signal: AbortSignal) {
    const [action, id, ...rest] = args.trim().split(/\s+/);
    if (action === "disconnect") {
      await this.disconnect(id);
      return "Disconnected " + id;
    }
    if (action === "tools") return JSON.stringify(this.tools);
    const servers = this.servers();
    if (!action || action === "list")
      return JSON.stringify({
        registered: servers,
        connected: [...this.links.keys()],
      });
    assert(
      ["connect", "reconnect"].includes(action) &&
        Object.hasOwn(servers, id) &&
        !rest.length,
      "/mcp list | tools | connect ID | reconnect ID | disconnect ID",
    );
    const server = servers[id];
    const source = JSON.stringify(server);
    await this.disconnect(id);
    assert(
      await this.approve(
        "MCP " +
          id +
          ("command" in server
            ? " UNISOLATED process, user files and network, working directory " +
              this.home
            : " external network destination") +
          "\n" +
          source,
      ),
      "MCP permission denied",
    );
    signal.throwIfAborted();
    const { Client } =
      await import("@modelcontextprotocol/sdk/client/index.js");
    const client = new Client(
      { name: "dovetail-code", version: "1" },
      { capabilities: {} },
    );
    const secrets = (
      "command" in server
        ? (server.env ?? [])
        : server.bearerEnv
          ? [server.bearerEnv]
          : []
    ).map(env);
    let closed = false;
    client.onclose = () => {
      closed = true;
      if (this.links.get(id)?.client === client) this.links.delete(id);
    };
    try {
      await client.connect(await transport(server, this.home), limit(signal));
      const tools = await discover(id, client, signal);
      const encoded = JSON.stringify(tools);
      assert(
        encoded === clean(encoded, secrets),
        "MCP catalogue contains credentials",
      );
      assert(
        await this.approve(
          "Enable untrusted MCP tools (schemas sent to model, calls may have external effects) " +
            id +
            "\n" +
            JSON.stringify(tools),
        ),
        "MCP tools denied",
      );
      signal.throwIfAborted();
      assert(!closed, "MCP server disconnected");
      this.links.set(id, { client, tools, source, secrets });
      return tools.map((t) => t.name).join("\n") || "No MCP tools";
    } catch (e) {
      await client.close();
      throw new Error(clean(String(e), secrets));
    }
  }
  async call(call: Call, signal: AbortSignal) {
    const id = call.name.slice(4).split("__")[0];
    const link = this.links.get(id);
    const tool = link?.tools.find((t) => t.name === call.name);
    assert(link && tool, "MCP tool unavailable");
    signal.throwIfAborted();
    try {
      if (
        JSON.stringify(this.servers()[id]) !== link.source ||
        JSON.stringify(await discover(id, link.client, signal)) !==
          JSON.stringify(link.tools)
      ) {
        throw Error("MCP changed, reconnect to review capabilities");
      }
      assert(
        new Ajv({ strict: false, ownProperties: true }).validate(
          tool.parameters,
          call.arguments,
        ),
        "Invalid MCP arguments",
      );
      signal.throwIfAborted();
      const result = await link.client.callTool(
        { name: call.name.slice(id.length + 6), arguments: call.arguments },
        undefined,
        limit(signal),
      );
      assert(!result.isError, "MCP invocation failed");
      assert(Array.isArray(result.content), "Invalid MCP content");
      let text = JSON.stringify(
        result.content.filter((c) => c.type === "text").map((c) => c.text),
      );
      const server: Server = JSON.parse(link.source);
      const names =
        "command" in server
          ? (server.env ?? [])
          : server.bearerEnv
            ? [server.bearerEnv]
            : [];
      for (const k of names) text = text.replaceAll(env(k), "[secret]");
      return clean(text, link.secrets).slice(0, 16000);
    } catch (e) {
      await this.disconnect(id);
      throw new Error(clean(String(e), link.secrets));
    }
  }
}
