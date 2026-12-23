import {
  OAuthSession,
  validateOAuth,
  type OAuth,
  type Notify,
} from "./oauth.js";
import { bindEnvironment } from "../providers/binding.js";
import { WorkspaceBinding } from "../security/workspace.js";
import { atomic, hash } from "../config.js";
import { redact } from "../security/path.js";
import {
  BrowserFailure,
  BrowserProbe,
  browserPermissions,
  type BrowserPermission,
  browserTools,
  browserSource,
  type BrowserSource,
} from "./browser.js";
import { BrowserProfile, profileTool } from "./browser-profile.js";
import { modernRequest, oauthFetch } from "./http.js";
import {
  McpDockerFailure,
  McpNotDispatched,
  McpResponseFormat,
  McpSuperseded,
  OAuthRequired,
  supersededResult,
} from "./errors.js";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Ajv } from "ajv";
import type { Extension } from "../broker.js";
import type { Call } from "../providers/index.js";
import type { Tool } from "../core/index.js";
import { validateDocker, type DockerServer } from "./docker.js";

type Endpoint =
  | { docker: DockerServer }
  | { command: string; args?: string[]; env?: string[] }
  | { url: string; oauth?: OAuth; bearerEnv?: string; protocol?: "2026-07-28" };
type Server = (Endpoint | {
  browser: BrowserSource;
  browserPermissions?: BrowserPermission[];
}) & {
  revision?: string;
  disabled?: boolean;
  allowTools?: string[];
  allowArguments?: Record<string, Record<string, unknown>[]>;
  agents?: string[];
};
type Configuration = {
  version: 1;
  servers: Record<string, Server>;
  // An absent registration also has a revision. Keep only a digest of its
  // ID and a nonce, never the removed endpoint or its arguments.
  removedRevisions?: Record<string, string>;
};
function registration(config: Configuration, id: string) {
  return Object.hasOwn(config.servers, id)
    ? JSON.stringify(config.servers[id])
    : config.removedRevisions?.[hash(id)];
}
type Remote = {
  client: Client;
  modern?: {
    url: string;
    signal: AbortSignal;
    fetchFn?: typeof fetch;
    authorization?: (signal: AbortSignal) => Promise<string | undefined>;
  };
  check: () => void;
};
const activeRpc = new AsyncLocalStorage<{
  remote: Remote;
  check: () => void;
}>();
type Link = {
  connecting?: Client;
  docker?: { failure?: McpDockerFailure };
  cancel?: AbortController;
  sameGrant?: () => boolean;
  generation?: string;
  remote?: Remote;
  browser?: BrowserProbe;
  profile?: BrowserProfile;
  tools: Tool[];
  source: string;
  secrets: string[];
};
type Scope = {
  credentialHome?: string;
  project?: string;
  agent?: string;
  servers?: string[];
  tools?: string[];
  guard?: () => void;
  trustVersion?: () => string;
  reviewResults?: boolean;
  authorize?: Notify;
};
const browserMethods = new Set([
  "take_screenshot",
  "evaluate_script",
  "navigate_page",
  "new_page",
  "take_snapshot",
  "browser_navigate",
  "browser_evaluate",
  "browser_take_screenshot",
]);
function isolatedChrome(s: Server) {
  if (
    !("command" in s) ||
    !s.args?.[0] ||
    !/(^|[\\/])chrome-devtools-mcp[.]js$/i.test(s.args[0])
  )
    return false;
  const supported = [
    "--headless",
    "--isolated",
    "--no-usage-statistics",
    "--no-performance-crux",
    "--chrome-arg=--disable-background-networking",
    "--chrome-arg=--disable-sync",
    "--chrome-arg=--no-first-run",
  ];
  assert(
    s.command === process.execPath &&
      isAbsolute(s.args[0]) &&
      !s.env?.length &&
      supported.slice(0, 4).every((flag) => s.args!.includes(flag)) &&
      s.args.slice(1).every((flag) => supported.includes(flag)),
    "Chrome browser requires isolated headless profile, no remote debugging endpoints",
  );
  return true;
}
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
function parseConfig(text: string, message: string) {
  try {
    return JSON.parse(text);
  } catch {
    // SyntaxError can quote sensitive fragments of a malformed registration.
    throw Error(message);
  }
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
  const keys = ["disabled", "allowTools", "agents", "revision", "allowArguments"];
  assert(
    s.revision === undefined ||
      (typeof s.revision === "string" && /^[0-9a-f-]{36}$/.test(s.revision)),
  );
  assert(
    !Array.isArray(s) &&
      (s.disabled === undefined || typeof s.disabled === "boolean"),
  );
  for (const value of [s.allowTools, s.agents])
    assert(
      value === undefined ||
        (Array.isArray(value) &&
          value.every(
            (v) => typeof v === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(v),
          )),
    );
  if (s.allowArguments !== undefined) {
    const rules = s.allowArguments;
    assert(rules && typeof rules === "object" && !Array.isArray(rules));
    for (const [name, variants] of Object.entries(rules)) {
      assert(/^[a-zA-Z0-9_-]{1,64}$/.test(name) && Array.isArray(variants));
      for (const args of variants) {
        assert(args && typeof args === "object" && !Array.isArray(args));
        checkArguments(args);
      }
    }
    const encoded = JSON.stringify(rules);
    assert(
      encoded.length <= 16000 && redact(encoded) === encoded,
      "Oversized MCP argument policy or inline credentials",
    );
  }
  if ("browser" in s) {
    assert(allowed(s, [...keys, "browser", "browserPermissions"]));
    browserSource(s.browser);
    browserPermissions(s.browserPermissions);
    return;
  }
  if ("url" in s) {
    assert(
      allowed(s, [...keys, "url", "bearerEnv", "protocol", "oauth"]) &&
        (s.protocol === undefined || s.protocol === "2026-07-28") &&
        typeof s.url === "string" &&
        (!s.bearerEnv || envName(s.bearerEnv)),
    );
    const u = new URL(s.url);
    if (s.oauth !== undefined) {
      assert(!s.bearerEnv);
      validateOAuth(s.oauth);
    }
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
    if ("docker" in s) {
      assert(allowed(s, [...keys, "docker"]));
      validateDocker(s.docker);
    } else {
      assert(
        allowed(s, [...keys, "command", "args", "env"]) &&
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
    const launch = "docker" in s ? s.docker : s;
    // Arguments are persisted in clear text and visible to process monitors.
    // Reject known credential forms before registration or spawning.
    const values = ("command" in s ? s.env ?? [] : [])
      .map((name) => process.env[name])
      .filter(Boolean);
    for (const arg of launch.args ?? []) {
      assert(
        !/^(?:--?|\/)(?:(?:access|refresh|auth)[_-]?)?(?:api[_-]?key|token|password|passwd|secret|authorization|client[_-]?secret)(?:[=:\s]|$)/i.test(arg) &&
        !/\b(?:basic|bearer)\s+\S|\b\w+:\/\/[^/\s@]+@/i.test(arg) &&
        !values.some(
          (value) => value && (arg === value || (value.length >= 6 && arg.includes(value))),
        ) &&
        !(("docker" in s || (arg.length < 4096 && !/[\r\n]/.test(arg))) &&
          redact(arg) !== arg),
        "docker" in s
          ? "Inline MCP credentials are not allowed. Docker servers cannot receive host environment variables."
          : "Inline MCP credentials are not allowed. Use env with dedicated variables.",
      );
    }
    if (
      [launch.command, ...(launch.args ?? [])].some((a) =>
        /chrome-devtools-mcp|playwright-mcp|@playwright\/mcp|--autoConnect|--browserUrl|--wsEndpoint|--user-data-dir/i.test(
          a,
        ),
      )
    )
      assert(
        isolatedChrome(s),
        "Browser endpoints require isolated local mode",
      );
  }
}
async function transport(
  s: Endpoint,
  home: string,
  check: () => void,
  authorization: (signal: AbortSignal) => Promise<string | undefined>,
) {
  if ("url" in s) {
    const { StreamableHTTPClientTransport } =
      await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const url = new URL(s.url);
    return new StreamableHTTPClientTransport(url, {
      requestInit: { redirect: "error" },
      fetch: async (input, init) => {
        assert(
          new URL(input instanceof Request ? input.url : String(input)).href ===
            url.href,
          "MCP destination changed",
        );
        check();
        const headers = new Headers(init?.headers);
        const token = await authorization(
          init?.signal ?? AbortSignal.timeout(15000),
        );
        check();
        if (token) headers.set("Authorization", token);
        const fetchFn = s.oauth ? oauthFetch : fetch;
        return fetchFn(input, { ...init, headers, redirect: "error" });
      },
      reconnectionOptions: {
        maxRetries: 0,
        maxReconnectionDelay: 0,
        initialReconnectionDelay: 0,
        reconnectionDelayGrowFactor: 1,
      },
    });
  }
  const { ManagedStdio } = await import("./stdio.js");
  if ("docker" in s) return new ManagedStdio(s, check);
  return new ManagedStdio(
    {
      command: s.command,
      args: s.args,
      cwd: home,
      env: Object.fromEntries((s.env ?? []).map((k) => [k, env(k)])),
    },
    check,
  );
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
// A configured map is exhaustive. An omitted method or an empty list grants
// no calls, even if allowTools or the remote schema is more permissive.
function permittedArguments(server: Server, method: string) {
  const rules = server.allowArguments;
  if (rules) return Object.hasOwn(rules, method) ? rules[method] : [];
}
const limit = (signal: AbortSignal) => ({
  signal,
  timeout: 15000,
  maxTotalTimeout: 15000,
});
async function rpc<T>(
  remote: Remote,
  method: string,
  params: Record<string, unknown>,
  schema: { parse(value: unknown): T },
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  remote.check();
  try {
    if (remote.modern) {
      signal = AbortSignal.any([signal, remote.modern.signal]);
      const authorization = await remote.modern.authorization?.(signal);
      remote.check();
      const result = await modernRequest(
        remote.modern.url,
        method,
        params,
        signal,
        authorization,
        remote.modern.fetchFn,
      );
      try {
        return schema.parse(result);
      } catch {
        throw new McpResponseFormat("method result");
      }
    }
    return (await remote.client.request(
      { method, params },
      schema as never,
      limit(signal),
    )) as T;
  } catch (e) {
    if (
      e instanceof OAuthRequired ||
      e instanceof McpSuperseded ||
      e instanceof McpResponseFormat
    )
      throw e;
    throw Error(
      "MCP RPC failed. Check /mcp doctor and /mcp auth. Reconcile any pending effects.",
    );
  }
}
async function discover(
  id: string,
  remote: Remote,
  signal: AbortSignal,
  server: Server,
  toolsInScope?: string[],
) {
  if (!remote.modern && !remote.client.getServerCapabilities()?.tools)
    return [];
  const chrome = isolatedChrome(server);
  const { ListToolsResultSchema } =
    await import("@modelcontextprotocol/sdk/types.js");
  const tools: Tool[] = [];
  const prefix = "mcp_" + id + "__";
  let cursor: string | undefined;
  const ajv = new Ajv({ strict: false, ownProperties: true });
  let page = 0;
  do {
    assert(++page <= 8, "MCP catalogue too large");
    const result = await rpc(
      remote,
      "tools/list",
      { cursor },
      ListToolsResultSchema,
      signal,
    );
    for (const t of result.tools) {
      if (!chrome && browserMethods.has(t.name))
        throw Error(
          "Browser MCP is restricted. Configure a local browser origin instead.",
        );
      if (
        (chrome && t.name !== "list_pages") ||
        (server.allowTools && !server.allowTools.includes(t.name)) ||
        permittedArguments(server, t.name)?.length === 0 ||
        (toolsInScope && !toolsInScope.includes(prefix + t.name))
      )
        continue;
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

function secretsFor(server: Server) {
  return (
    "command" in server
      ? (server.env ?? [])
      : "bearerEnv" in server && server.bearerEnv
        ? [server.bearerEnv]
        : []
  ).map(env);
}
// Never persist command arguments, addresses or credential values in MCP pins.
// Using the exact HTTP resource (including trailing slash) avoids crossing
// tenant paths. A stdio server is identified by its full launch command.
function checkDestination(home: string, server: Server, publish = false) {
  if ("command" in server && server.env?.length) {
    const target = "mcp:stdio:" + hash(JSON.stringify([server.command, server.args ?? []]));
    for (const name of server.env) bindEnvironment(home, name, target, publish);
  } else if ("url" in server && server.bearerEnv) {
    const target = "mcp:http:" + hash(new URL(server.url).href);
    bindEnvironment(home, server.bearerEnv, target, publish);
  }
}
function present(
  value: unknown,
  secrets: string[],
  page?: "resources" | "prompts",
) {
  const shown = JSON.stringify(value, (key, v) => {
    // Replacing a JSON value still exposes its key. Drop the entire field
    // when the peer has echoed a credential in the property name.
    if (key && clean(key, secrets) !== key) return undefined;
    if (typeof v === "string" && /^(?:uri|url|href)$/i.test(key)) {
      // A resource link must not smuggle inline media or active content
      // past the tool result's text-only release boundary.
      if (/^(?:data|blob|javascript|vbscript):/i.test(v.replace(/[\x00-\x20]/g, "")))
        return "[withheld]";
      v = v.replace(/[?#].*$/s, "[redacted]");
    }
    if (
      /cookie|password|token|secret|authorization|credential|api[-_]?key|session[-_]?id|headers|_meta|blob/i.test(
        key,
      )
    )
      return "[redacted]";
    // Prompt messages and structured tool data can contain the same typed
    // media as top-level content. Apply one policy before any local review.
    if (
      (v?.type === "image" || v?.type === "audio") &&
      typeof v.mimeType === "string" &&
      typeof v.data === "string"
    ) {
      assert(v.data.length < 2 ** 21, "MCP media too large");
      const bytes = Buffer.from(v.data, "base64");
      const canonical = bytes.toString("base64");
      assert(
        canonical === v.data || canonical.replace(/=+$/, "") === v.data,
        "Invalid MCP media encoding",
      );
      return {
        type: v.type,
        mimeType: v.mimeType,
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        binaryWithheld: true,
      };
    }
    return typeof v === "string"
      ? redact(clean(v, secrets))
          .replace(
            /\b(?:Cookie|Set-Cookie|Authorization|Proxy-Authorization|X-API-Key)\s*:[^\r\n]*/gi,
            "[redacted]",
          )
          .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/g, "$1[redacted]")
      : v;
  });
  if (shown.length > 16000 && page) {
    // Keep complete entries and the sanitized continuation, not a quoted
    // preview whose escaping can itself exceed the local display limit.
    const data = JSON.parse(shown);
    const entries: unknown[] = [];
    const result = {
      truncated: true,
      nextCursor: data.nextCursor,
      [page]: entries,
    };
    let remaining = 16000 - JSON.stringify(result).length;
    assert(remaining >= 0, "MCP catalogue cursor too large");
    for (const entry of data[page] ?? []) {
      remaining -= JSON.stringify(entry).length + (entries.length ? 1 : 0);
      if (remaining < 0) break;
      entries.push(entry);
    }
    return JSON.stringify(result);
  }
  if (shown.length > 16000) {
    // The preview contains serialized JSON. Only quotes and backslashes
    // need escaping again. Count whole Unicode code points within the cap.
    let remaining =
      16000 - JSON.stringify({ truncated: true, preview: "" }).length;
    let end = 0;
    for (const point of shown) {
      remaining -= point === '"' || point === "\\" ? 2 : point.length;
      if (remaining < 0) break;
      end += point.length;
    }
    return JSON.stringify({ truncated: true, preview: shown.slice(0, end) });
  }
  return shown;
}
async function listPage(
  remote: Remote,
  kind: "resources" | "prompts",
  cursor: string | undefined,
  signal: AbortSignal,
) {
  const api = await import("@modelcontextprotocol/sdk/types.js");
  return kind === "resources"
    ? rpc(
        remote,
        "resources/list",
        { cursor },
        api.ListResourcesResultSchema,
        signal,
      )
    : rpc(
        remote,
        "prompts/list",
        { cursor },
        api.ListPromptsResultSchema,
        signal,
      );
}
function checkArguments(value: unknown, depth = 0) {
  if (depth >= 12) throw new McpNotDispatched("MCP arguments too deep");
  if (typeof value === "number" && !Number.isFinite(value))
    throw new McpNotDispatched("Invalid MCP numeric argument");
  if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) {
      if (
        /^(?:file[_-]?path|output[_-]?(?:path|file)|cookie[s]?|password|authorization|access[_-]?token|refresh[_-]?token|headers)$/i.test(
          k,
        )
      )
        throw new McpNotDispatched(
          "MCP arguments include a protected path or credential field",
        );
      checkArguments(v, depth + 1);
    }
}
function toolResult(
  result: {
    content: unknown[];
    structuredContent?: unknown;
  },
  secrets: string[],
) {
  const blocks = result.content.map((v: any) => {
    if (v.type === "text") return v.text;
    if (v.type === "image" || v.type === "audio") return v;
    if (v.type === "resource")
      return {
        type: "resource",
        uri: v.resource?.uri,
        mimeType: v.resource?.mimeType,
        text: v.resource?.text,
      };
    if (v.type === "resource_link")
      return { type: v.type, uri: v.uri, name: v.name };
    return { type: "unsupported" };
  });
  return present(
    result.structuredContent === undefined
      ? blocks
      : { content: blocks, structuredContent: result.structuredContent },
    secrets,
  );
}

export class Mcp implements Extension {
  private links = new Map<string, Link>();
  // Keep the shutdown barrier until close or explicit reconnection.
  private retired = new Map<string, Promise<void>>();
  // Only local descriptions of failures, scoped to this configuration.
  private failures = new Map<string, { config: string; reason: string }>();
  private async failed(id: string, link: Link, reason: string) {
    if (this.links.get(id) !== link) return;
    this.failures.set(id, { config: hash(link.source), reason });
    await this.disconnect(id).catch(() => {});
  }
  private diagnosis(id: string, s: Server, link?: Link) {
    if ("command" in s && !existsSync(s.command)) return "Executable missing";
    try {
      secretsFor(s);
      if (this.session(id, s)?.hasGrant === false)
        return "No OAuth grant. Run /mcp auth " + id;
    } catch {
      return "missing credential";
    }
    const config = JSON.stringify(s);
    if (this.retired.has(id) || (link && link.source !== config))
      return "configuration changed, reconnect";
    const failure = this.failures.get(id);
    if (!link && failure?.config === hash(config)) return failure.reason;
    if (!link && "docker" in s) return "config valid, Docker not tested";
    return "config valid";
  }
  private readonly binding?: WorkspaceBinding;
  private get projectKey() {
    return this.binding?.check() ?? this.scope.project;
  }
  private denied = new Set<string>();
  private sessions = new Map<string, OAuthSession>();
  private session(id: string, s: Server) {
    if (!("url" in s) || !s.oauth) return;
    const scope = JSON.stringify([id, this.projectKey, this.scope.agent]);
    const key = hash(JSON.stringify([scope, s.url, s.oauth]));
    if (!this.sessions.has(key))
      this.sessions.set(
        key,
        new OAuthSession(this.home, scope, s.url, s.oauth),
      );
    return this.sessions.get(key)!;
  }
  constructor(
    private home: string,
    private approve: (detail: string) => Promise<boolean>,
    private scope: Scope = {},
  ) {
    if (scope.project && isAbsolute(scope.project))
      this.binding = new WorkspaceBinding(scope.project, home);
  }
  get tools() {
    this.scope.guard?.();
    const active = this.servers();
    return [...this.links].flatMap(([id, link]) =>
      this.live(id) === link && JSON.stringify(active[id]) === link.source
        ? link.tools
        : [],
    );
  }
  recipient(name: string) {
    const id = name.slice(4).split("__")[0];
    const link = this.live(id);
    if (!link || !link.tools.some(tool => tool.name === name))
      throw new McpNotDispatched("MCP tool unavailable");
    const server: Server = JSON.parse(link.source);
    // No headers, process arguments, environment or browser session data.
    const destination = "url" in server ? new URL(server.url).href
      : "browser" in server ? "local Chromium"
      : "command" in server ? "stdio " + server.command
      : "Docker stdio";
    return clean("MCP → " + id + " · " + destination, link.secrets);
  }
  private live(id: string) {
    const link = this.links.get(id);
    if (
      link &&
      (link.generation !== this.scope.trustVersion?.() ||
        link.sameGrant?.() === false)
    ) {
      // Neither re-granting trust nor signing in as another user can carry
      // an existing approval over to a different authority.
      if (link.docker) this.retire(id);
      else void this.disconnect(id).catch(() => {});
      return;
    }
    return link;
  }
  private path(project = false) {
    if (project) assert(this.scope.project, "A project is required");
    return join(
      this.home,
      project ? "mcp-" + hash(this.projectKey!) + ".json" : "mcp.json",
    );
  }
  private configuration(project: boolean): Configuration {
    const path = this.path(project);
    if (!existsSync(path)) return { version: 1, servers: {} };
    const data = parseConfig(
      readFileSync(path, "utf8").replace(/^\uFEFF/, ""),
      "Invalid mcp.json",
    );
    assert(
      data?.version === 1 &&
        data.servers &&
        typeof data.servers === "object" &&
        !Array.isArray(data.servers),
    );
    for (const [id, s] of Object.entries<Server>(data.servers)) {
      assert(/^[a-zA-Z0-9-]{1,20}$/.test(id));
      validate(s);
    }
    const removed = data.removedRevisions;
    if (removed !== undefined) {
      assert(removed && typeof removed === "object" && !Array.isArray(removed));
      for (const [key, revision] of Object.entries(removed))
        assert(
          /^[0-9a-f]{64}$/.test(key) &&
            typeof revision === "string" &&
            /^[0-9a-f-]{36}$/.test(revision),
        );
    }
    return data;
  }
  private load(project = false) {
    return this.configuration(project).servers;
  }
  private saveRegistration(
    project: boolean,
    id: string,
    original: string | undefined,
    next: Server | undefined,
    signal: AbortSignal,
  ) {
    const path = this.path(project);
    // Keep the lock on a stable sibling. Atomic rename replaces the JSON
    // inode, and deleting the lock file could split concurrent writers.
    const lock = new DatabaseSync(path + ".sqlite");
    try {
      try {
        lock.exec("PRAGMA busy_timeout=3000; BEGIN IMMEDIATE");
      } catch (e) {
        if (e instanceof Error && "errcode" in e && e.errcode === 5)
          throw Error("Config busy, retry");
        throw e;
      }
      signal.throwIfAborted();
      this.scope.guard?.();
      const current = this.configuration(project);
      // Merge only this ID into the latest validated document. Never
      // transfer an edit or removal to a superseding registration.
      assert(registration(current, id) === original, "Config changed, retry");
      if (next) {
        current.servers[id] = next;
        delete current.removedRevisions?.[hash(id)];
      } else {
        delete current.servers[id];
        (current.removedRevisions ??= {})[hash(id)] = randomUUID();
      }
      atomic(path, current);
    } finally {
      lock.close();
    }
  }
  private servers(projectOnly = false) {
    const global = this.load();
    const project = this.scope.project ? this.configuration(true) : undefined;
    if (projectOnly) assert(project, "A project is required");
    // In-memory only. Bind inherited approvals to the absence of an override,
    // even if another CLI added and removed it between consecutive checks.
    // The prefix also distinguishes identical legacy entries in both scopes.
    for (const [id, server] of Object.entries(global)) {
      if (!project || Object.hasOwn(project.servers, id)) continue;
      const removed = project.removedRevisions?.[hash(id)];
      server.revision =
        "global:" + (server.revision ?? "") + ":" + (removed ?? "");
    }
    const active = project ? { ...global, ...project.servers } : global;
    // A hand-edited registration can later be restored byte for byte. Once
    // drift is observed, retire even idle and pending approvals permanently.
    for (const [id, link] of this.links) {
      if (link.source === JSON.stringify(active[id])) continue;
      this.retire(id);
    }
    return projectOnly ? project!.servers : active;
  }
  private retire(id: string) {
    const shutdown = this.disconnect(id);
    this.retired.set(id, shutdown);
    void shutdown.catch(() => {}); // disconnect/close will await it
  }
  private check(id: string, source: string, signal?: AbortSignal) {
    this.scope.guard?.();
    signal?.throwIfAborted();
    const server = this.servers()[id];
    assert(
      JSON.stringify(server) === source,
      "MCP changed, reconnect to review capabilities",
    );
    assert(!server.disabled, "MCP disabled");
    assert(
      !server.agents || server.agents.includes(this.scope.agent ?? "main"),
      "MCP unavailable to this agent",
    );
    assert(
      !this.scope.servers || this.scope.servers.includes(id),
      "MCP outside agent scope",
    );
    assert(!this.denied.has(id), "MCP logged out");
  }
  private async disconnect(id: string) {
    const shutdown = this.retired.get(id);
    if (shutdown) {
      this.retired.delete(id);
      return shutdown;
    }
    const link = this.links.get(id);
    this.links.delete(id);
    link?.cancel?.abort();
    link?.browser?.close();
    if (link?.profile) await link.profile.close();
    await (link?.remote?.client ?? link?.connecting)?.close();
    if (link?.docker?.failure) {
      this.failures.set(id, {
        config: hash(link.source),
        reason: link.docker.failure.message,
      });
      throw link.docker.failure;
    }
  }
  private async openProfile(id: string, server: Server, signal: AbortSignal) {
    const source = JSON.stringify(server);
    const generation = this.scope.trustVersion?.();
    const tool = profileTool(id);
    const permitted = () =>
      !this.scope.tools || this.scope.tools.includes(tool.name);
    assert(
      this.binding &&
        this.scope.guard &&
        generation &&
        permitted() &&
        !this.scope.agent &&
        JSON.stringify(this.load(true)[id]) === source &&
        "browser" in server &&
        typeof server.browser === "string" &&
        server.browserPermissions === undefined &&
        server.allowArguments === undefined &&
        (!server.allowTools || server.allowTools.includes("measure")),
      "Test profile requires a directly trusted project browser and permission to measure",
    );
    const previous = this.disconnect(id);
    const link: Link = { generation, source, tools: [], secrets: [] };
    const check = () => {
      this.check(id, source);
      assert(
        this.live(id) === link &&
          JSON.stringify(this.load(true)[id]) === source,
        "Test profile revoked",
      );
    };
    const profile = new BrowserProfile(
      server.browser,
      check,
      () => {
        if (this.links.get(id) === link) this.links.delete(id);
      },
      this.approve,
    );
    link.profile = profile;
    link.sameGrant = () => permitted() && !profile.expired;
    // Reserve the identity before asking, so disconnect also revokes a
    // pending approval. Expose no tool until the exact tab is ready.
    this.links.set(id, link);
    try {
      await previous;
      signal.throwIfAborted();
      check();
      assert(
        await profile.confirm(
          "MCP " +
            id +
            " • " +
            this.scope.project +
            "\nOpen disposable Chrome test tab " +
            profile.tab +
            " at " +
            server.browser +
            " for up to 10 minutes? Local app scripts can send GET, HEAD and POST to this origin. Use synthetic test data only. No OS network sandbox." +
            "\nSign in by hand. Expose " +
            tool.name +
            " for one-time approved role counts only. No screenshots. Revoke with /mcp disconnect " +
            id,
          signal,
        ),
        "Test profile denied",
      );
      check();
      await profile.open(signal);
      signal.throwIfAborted();
      check();
      link.tools = [tool];
      return (
        "Test tab " +
        profile.tab +
        " • " +
        tool.name +
        " • sign in manually with test data only • /mcp disconnect " +
        id
      );
    } catch (e) {
      await profile.close();
      throw e;
    }
  }
  async close() {
    const ids = [...this.links.keys(), ...this.retired.keys()];
    await Promise.all(ids.map((id) => this.disconnect(id)));
  }
  async command(args: string, signal: AbortSignal) {
    const project = /^--project\s+/.test(args.trim());
    const command = args.trim().replace(/^--project\s+/, "");
    const [action, id, ...rest] = command.split(/\s+/);
    const input = command.replace(/^\S+\s+\S+\s*/, "");
    if (action === "disconnect" || action === "logout") {
      assert(
        id &&
          !rest.length &&
          (this.links.has(id) || Object.hasOwn(this.servers(), id)),
        "Unknown MCP server",
      );
      if (action === "logout") this.denied.add(id);
      await this.disconnect(id);
      const current = this.servers()[id];
      if (action === "logout" && current) {
        const session = this.session(id, current);
        if (session) {
          const remote = await this.approve(
            "Revoke OAuth credentials at configured issuer? Declining removes local access only.",
          );
          const revoked = await session.logout(signal, () => {
            assert(remote, "Local logout");
            this.scope.guard?.();
            assert(
              JSON.stringify(this.servers()[id]) === JSON.stringify(current),
              "MCP changed",
            );
          });
          return revoked
            ? "OAuth grants revoked"
            : "Local OAuth grant removed. Remote revocation unconfirmed.";
        }
      }
      return action === "logout"
        ? "Local access revoked for " +
            id +
            ". Revoke external credentials at issuer."
        : "Disconnected " + id;
    }
    this.scope.guard?.();
    signal.throwIfAborted();
    if (["add", "edit", "enable", "disable", "remove"].includes(action)) {
      assert(/^[a-zA-Z0-9-]{1,20}$/.test(id ?? ""), "Invalid MCP server ID");
      const config = this.configuration(project);
      const map = config.servers;
      const original = registration(config, id);
      assert(
        action === "add" ? !Object.hasOwn(map, id) : Object.hasOwn(map, id),
        "MCP registration conflict or unknown ID",
      );
      const previous =
        action === "edit" || action === "remove"
          ? this.session(id, map[id])
          : undefined;
      let next: Server | undefined;
      if (action === "add" || action === "edit") {
        const item = parseConfig(input, "Invalid MCP server JSON");
        validate(item);
        next = item;
      } else {
        assert(!rest.length);
        if (action !== "remove")
          next = { ...map[id], disabled: action === "disable" };
      }
      // Another session may miss the disabled state between two reads.
      // A fresh revision invalidates this registration only, even after
      // re-enabling or removing and re-adding identical settings.
      if (next) next.revision = randomUUID();
      await this.disconnect(id);
      signal.throwIfAborted();
      this.scope.guard?.();
      this.saveRegistration(project, id, original, next, signal);
      this.failures.delete(id);
      if (previous)
        await previous.logout(signal, () => {
          throw Error("Local cleanup only");
        });
      return (
        "MCP " + action + " " + id + " • " + (project ? "project" : "global")
      );
    }
    const servers = this.servers(project);
    if (id) assert(Object.hasOwn(servers, id), "Unknown MCP server");
    if (action === "tools")
      return JSON.stringify(
        id
          ? this.tools.filter((t) => t.name.startsWith("mcp_" + id + "__"))
          : this.tools,
      );
    if (!action || ["list", "status", "doctor"].includes(action)) {
      const health = new Map<string, string>();
      if (action === "doctor") {
        assert(!rest.length, "/mcp doctor [id]");
        // Do not start a child process or open an unapproved endpoint to probe it.
        for (const [name, server] of Object.entries(servers)) {
          if (id && id !== name) continue;
          const link = this.live(name);
          if (!link) continue;
          if (link.source !== JSON.stringify(server)) {
            health.set(name, "configuration changed, reconnect");
            continue;
          }
          this.check(name, link.source, signal);
          const remote = link.remote;
          if (!remote) {
            health.set(
              name,
              link.profile
                ? "disposable test profile, no page data read"
                : "local inspector configured, browser not tested",
            );
            continue;
          }
          try {
            const caps = remote.client.getServerCapabilities();
            if (!remote.modern && !caps?.tools) {
              const kind = caps?.resources
                ? "resources"
                : caps?.prompts
                  ? "prompts"
                  : undefined;
              if (!kind) {
                health.set(name, "no catalogue advertised, RPC not tested");
                continue;
              }
              if (
                !(await this.approve(
                  "MCP " +
                    name +
                    " doctor " +
                    kind +
                    "/list • check first page without displaying contents",
                ))
              ) {
                health.set(name, "probe declined, no RPC");
                continue;
              }
              this.check(name, link.source, signal);
              await listPage(
                remote,
                kind,
                undefined,
                AbortSignal.any([signal, AbortSignal.timeout(8000)]),
              );
              remote.check();
              this.check(name, link.source, signal);
              health.set(name, kind + "/list verified");
              continue;
            }
            const tools = await discover(
              name,
              remote,
              AbortSignal.any([signal, AbortSignal.timeout(8000)]),
              server,
              this.scope.tools,
            );
            remote.check();
            this.check(name, link.source, signal);
            if (JSON.stringify(tools) !== JSON.stringify(link.tools)) {
              health.set(name, "tool list changed, reconnect");
              await this.failed(name, link, "tool list changed, reconnect");
            } else health.set(name, "tools/list verified");
          } catch (e) {
            signal.throwIfAborted();
            this.scope.guard?.();
            const reason =
              e instanceof OAuthRequired
                ? e.message + " " + name
                : e instanceof McpResponseFormat
                  ? e.recovery(name)
                  : "RPC unavailable, check authorization and reconnect";
            if (this.links.has(name) && this.links.get(name) !== link) {
              health.set(name, "connection replaced, repeat /mcp doctor");
              continue;
            }
            await this.failed(name, link, reason);
            health.set(name, reason);
          }
        }
      }
      return JSON.stringify(
        Object.entries(servers)
          .filter(([name]) => !id || id === name)
          .map(([name, s]) => {
            const link = this.live(name);
            return {
              id: name,
              kind: "url" in s ? "http" : "browser" in s ? "browser" : "stdio",
              ...("docker" in s && {
                isolation: "docker",
                image: s.docker.image,
              }),
              status: s.disabled
                ? "disabled"
                : this.denied.has(name)
                  ? "logged out"
                  : this.retired.has(name)
                    ? "reconnect required"
                    : !link
                      ? "disconnected"
                      : !link.browser && !link.remote && !link.tools.length
                        ? "connecting"
                        : link.source === JSON.stringify(s)
                          ? "connected"
                          : "reconnect required",
              tools: link?.tools.length ?? 0,
              ...(link?.profile ? { profile: link.profile.tab } : {}),
              allowTools: s.allowTools,
              ...(s.allowArguments && {
                argumentVariants: Object.fromEntries(
                  Object.entries(s.allowArguments).map(([k, v]) => [k, v.length]),
                ),
              }),
              agents: s.agents,
              scope:
                this.scope.project && Object.hasOwn(this.load(true), name)
                  ? "project"
                  : "global",
              ...(action === "doctor"
                ? { probe: health.get(name) ?? "not connected, no RPC" }
                : {}),
              ...(action === "doctor" || action === "status"
                ? { diagnosis: this.diagnosis(name, s, link) }
                : {}),
            };
          }),
      );
    }
    assert(id, "Expected server ID");
    const server = servers[id],
      source = JSON.stringify(server);
    if (action === "auth") {
      assert(
        "url" in server && (server.oauth || server.bearerEnv),
        "Configure oauth or bearerEnv first",
      );
      secretsFor(server);
      this.denied.delete(id);
    }
    this.check(id, source, signal);
    if (action === "profile") {
      assert(!rest.length, "/mcp profile <project browser id>");
      return this.openProfile(id, server, signal);
    }
    if (
      ["resources", "prompts", "read", "prompt", "screenshot"].includes(action)
    ) {
      const link = this.live(id);
      assert(link && source === link.source, "Connect first");
      if (action === "screenshot") {
        assert(
          link.browser && rest.length === 1,
          "Expected local browser screenshot ID",
        );
        const name = link.browser.screenshotName(rest[0]);
        assert(
          await this.approve(
            "Export local screenshot " +
              name +
              " into Dovetail home. Page may contain private data.",
          ),
          "MCP export denied",
        );
        this.check(id, source, signal);
        return link.browser.export(this.home, rest[0]);
      }
      const remote = link.remote;
      assert(remote, "No remote catalogue");
      const capability =
        action === "read" || action === "resources" ? "resources" : "prompts";
      assert(
        remote.modern || remote.client.getServerCapabilities()?.[capability],
        "MCP " + capability + " not advertised",
      );
      assert(
        await this.approve(
          "MCP " +
            id +
            " " +
            action +
            " " +
            input +
            " • untrusted data for local review only",
        ),
        "MCP permission denied",
      );
      const api = await import("@modelcontextprotocol/sdk/types.js");
      this.check(id, source, signal);
      let request: Promise<unknown>;
      let page: "resources" | "prompts" | undefined;
      if (action === "read") {
        assert(rest.length === 1, "Expected resource URI");
        request = rpc(
          remote,
          "resources/read",
          { uri: rest[0] },
          api.ReadResourceResultSchema,
          signal,
        );
      } else if (action === "prompt") {
        assert(rest[0], "Expected prompt name");
        const fields = JSON.parse(input.slice(rest[0].length).trim() || "{}");
        assert(
          fields &&
            typeof fields === "object" &&
            !Array.isArray(fields) &&
            Object.values(fields).every((x) => typeof x === "string"),
        );
        request = rpc(
          remote,
          "prompts/get",
          { name: rest[0], arguments: fields },
          api.GetPromptResultSchema,
          signal,
        );
      } else {
        page = capability;
        request = listPage(remote, page, input || undefined, signal);
      }
      let value: unknown;
      try {
        value = await request;
        remote.check();
        this.check(id, source, signal);
      } catch (e) {
        const format =
          e instanceof McpResponseFormat ? e.recovery(id) : undefined;
        if (!signal.aborted)
          await this.failed(
            id,
            link,
            format ?? "RPC unavailable, check authorization and reconnect",
          );
        if (format) throw Error(format);
        if (e instanceof OAuthRequired) throw Error(e.message + " " + id);
        throw e;
      }
      return present(value, link.secrets, page);
    }
    assert(
      ["connect", "auth", "reconnect", "restart"].includes(action) &&
        !rest.length,
      "/mcp list | tools | add | edit | enable | disable | remove | connect | profile | reconnect | restart | disconnect | doctor | status | resources | read | prompts | prompt | auth | logout",
    );
    // Reserve the connection before yielding to the old client's shutdown
    // or to either permission prompt. A later disconnect wins even if the
    // operator eventually answers yes to the superseded prompt.
    const previous = this.disconnect(id);
    const pending: Link = {
      generation: this.scope.trustVersion?.(),
      source,
      tools: [],
      secrets: [],
    };
    this.links.set(id, pending);
    try {
      await previous;
      return await this.connect(id, server, signal, pending, action === "auth");
    } finally {
      if (this.links.get(id) === pending) this.links.delete(id);
    }
  }
  private async connect(
    id: string,
    server: Server,
    signal: AbortSignal,
    pending: Link,
    login: boolean,
  ) {
    const { source, generation } = pending;
    const connected = () =>
      assert(this.live(id) === pending, "MCP disconnected");
    connected();
    this.check(id, source, signal);
    if ("browser" in server && typeof server.browser !== "string") {
      assert(
        !this.scope.agent &&
          this.scope.project &&
          isAbsolute(this.scope.project),
        "Static preview requires a direct trusted project",
      );
    }
    const secrets = secretsFor(server);
    const envSecrets = JSON.stringify(secrets);
    const credentialHome = this.scope.credentialHome ?? this.home;
    let bound = false;
    const credentials = () => {
      if (bound) checkDestination(credentialHome, server);
      assert(
        JSON.stringify(secretsFor(server)) === envSecrets,
        "MCP credential changed",
      );
    };
    const check = () => {
      connected();
      this.check(id, source, signal);
      credentials();
    };
    assert(
      await this.approve(
        "MCP " +
          id +
          ("docker" in server
            ? " Docker stdio for " +
              (this.scope.agent ?? "main") +
              ", local pinned Linux image, no network, no host mounts or environment forwarding, read-only root, temporary /tmp, 10 minute limit."
            : "command" in server
              ? " UNISOLATED trusted process, user files and network, working directory " +
                this.home
              : "browser" in server
                ? typeof server.browser === "string"
                  ? " Local Chromium, fresh profile. Synthetic GET relay only. Not an OS network sandbox."
                  : " Local Chromium, fresh profile. Read listed static files from " +
                    this.scope.project +
                    " on each inspection. No dev-server process."
                : " External network destination") +
          ("browser" in server
            ? " Read and navigate. Additional browser permissions " +
              ([...browserPermissions(server.browserPermissions)].join(", ") ||
                "none")
            : "") +
          "\n" +
          clean(JSON.stringify({ ...server, revision: undefined }), secrets),
      ),
      "MCP permission denied",
    );
    check();
    checkDestination(credentialHome, server, true);
    bound = true;
    if ("browser" in server) {
      const tools = browserTools(
        "mcp_" + id + "__",
        server.browserPermissions,
        server.allowArguments !== undefined,
      ).filter(
        (t) =>
          (!server.allowTools || server.allowTools.includes("inspect")) &&
          permittedArguments(server, "inspect")?.length !== 0 &&
          (!this.scope.tools || this.scope.tools.includes(t.name)),
      );
      assert(
        await this.approve(
          "Expose local measurement tools to model " + JSON.stringify(tools),
        ),
        "MCP tools denied",
      );
      check();
      const link: Link = {
        generation,
        browser: new BrowserProbe(
          server.browser,
          () => {
            assert(this.live(id) === link, "MCP disconnected");
            this.check(id, source);
          },
          this.scope.project,
          this.home,
          server.browserPermissions,
          server.allowArguments !== undefined,
        ),
        tools,
        source,
        secrets,
      };
      this.links.set(id, link);
      return tools.map((t) => t.name).join("\n");
    }
    const { Client } =
      await import("@modelcontextprotocol/sdk/client/index.js");
    const client = new Client(
      { name: "dovetail-code", version: "1" },
      { capabilities: {} },
    );
    const remote: Remote = { client, check };
    const oauth = this.session(id, server);
    const cancel = (pending.cancel = new AbortController());
    signal = AbortSignal.any([signal, cancel.signal]);
    if (oauth) {
      let grant: string | undefined;
      if (login) {
        assert(this.scope.authorize, "Use an interactive console for OAuth");
        grant = await oauth.login(signal, check, this.scope.authorize);
      } else {
        try {
          grant = oauth.grantId;
        } catch {
          throw Error("Cannot read OAuth grant. Run /mcp auth " + id);
        }
      }
      pending.sameGrant = () => {
        try {
          return oauth.grantId === grant;
        } catch {
          // A broken grant must revoke only this link, not block the rest
          // of the tool registry or expose a parse error from the file.
          return false;
        }
      };
    }
    const authorization = async (signal: AbortSignal) => {
      remote.check();
      if (oauth)
        return await oauth.authorization(signal, () => remote.check(), secrets);
      if ("url" in server && server.bearerEnv)
        return "Bearer " + env(server.bearerEnv);
    };
    let closed = false;
    if ("docker" in server) {
      pending.docker = {};
      client.onerror = (error) => {
        if (error instanceof McpDockerFailure) pending.docker!.failure = error;
      };
    }
    client.onclose = () => {
      closed = true;
      if (this.links.get(id)?.remote?.client === client) {
        this.failures.set(id, {
          config: hash(source),
          reason:
            pending.docker?.failure?.message ??
            (pending.docker
              ? "MCP Docker connection closed. Check the 10 minute lifetime and reconnect."
              : "RPC unavailable, connection closed, reconnect"),
        });
        this.links.delete(id);
      }
    };
    try {
      if ("url" in server && server.protocol === "2026-07-28")
        remote.modern = {
          url: server.url,
          signal: cancel.signal,
          authorization,
          fetchFn: oauth ? oauthFetch : undefined,
        };
      else {
        const channel = await transport(
          server,
          this.home,
          () => remote.check(),
          authorization,
        );
        check();
        // A disconnect before schema consent must still close the process.
        // Do not publish a remote (or its resource APIs) until approved.
        pending.connecting = client;
        await client.connect(channel, limit(signal));
      }
      const tools = await discover(id, remote, signal, server, this.scope.tools);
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
            encoded,
        ),
        "MCP tools denied",
      );
      check();
      assert(!closed, "MCP server disconnected");
      remote.check = () => {
        this.scope.guard?.();
        assert(this.live(id)?.remote === remote, "MCP disconnected");
        assert(
          JSON.stringify(this.servers()[id]) === source,
          "MCP changed, reconnect",
        );
        credentials();
        const operation = activeRpc.getStore();
        if (operation?.remote === remote) operation.check();
      };
      this.links.set(id, {
        generation,
        remote,
        tools,
        source,
        secrets,
        cancel,
        docker: pending.docker,
        sameGrant: pending.sameGrant,
      });
      this.failures.delete(id);
      return tools.map((t) => t.name).join("\n") || "No MCP tools";
    } catch (e) {
      await client.close();
      if (pending.docker?.failure) e = pending.docker.failure;
      if (e instanceof OAuthRequired) throw Error(e.message + " " + id);
      if (e instanceof McpDockerFailure) {
        if (this.links.get(id) === pending)
          this.failures.set(id, { config: hash(source), reason: e.message });
        throw e;
      }
      if (e instanceof McpResponseFormat) {
        const reason = e.recovery(id);
        if (this.links.get(id) === pending)
          this.failures.set(id, { config: hash(source), reason });
        throw Error(reason);
      }
      if (e instanceof Error && e.message === "MCP Windows Job unavailable")
        throw Error(
          "MCP Windows Job unavailable. Check Windows PowerShell, Add-Type and Job Object support.",
        );
      if (
        e instanceof Error &&
        e.message === "MCP Windows server launch failed"
      ) {
        const reason =
          "MCP Windows server launch failed. Check the executable and working directory.";
        if (this.links.get(id) === pending)
          this.failures.set(id, { config: hash(source), reason });
        throw Error(reason);
      }
      if (
        e instanceof Error &&
        /^(?:MCP tools denied|MCP catalogue contains credentials|Browser MCP is restricted|MCP changed|MCP disabled|Unsupported MCP schema|Oversized MCP schema|MCP catalogue too large|Invalid MCP tool ID)/.test(
          e.message,
        )
      )
        throw Error(e.message.split(".")[0]);
      if ("docker" in server) {
        const reason =
          "MCP Docker connection failed. Check the image command, /usr/bin/timeout and MCP stdio protocol.";
        if (this.links.get(id) === pending)
          this.failures.set(id, { config: hash(source), reason });
        throw Error(reason);
      }
      if (this.links.get(id) === pending)
        this.failures.set(id, {
          config: hash(source),
          reason:
            "Connection failed. Check authorization and protocol, then reconnect",
        });
      throw Error(
        "MCP connection failed. Check credentials via /mcp auth and protocol with /mcp doctor.",
      );
    }
  }
  async call(call: Call, signal: AbortSignal, current?: () => void) {
    // Keep the exact method and arguments checked here across rediscovery.
    call = structuredClone(call);
    const id = call.name.slice(4).split("__")[0];
    const link = this.live(id),
      tool = link?.tools.find((t) => t.name === call.name);
    if (!link || !tool) throw new McpNotDispatched("MCP tool unavailable");
    checkArguments(call.arguments);
    const server: Server = JSON.parse(link.source);
    const method = call.name.slice(id.length + 6);
    const variants = permittedArguments(server, method);
    if (
      variants &&
      !variants.some((args) => isDeepStrictEqual(args, call.arguments))
    )
      throw new McpNotDispatched("MCP arguments outside allowed scope");
    if (signal.aborted && link.profile) await link.profile.close();
    signal.throwIfAborted();
    if (
      !new Ajv({ strict: false, ownProperties: true }).validate(
        tool.parameters,
        call.arguments,
      )
    )
      throw new McpNotDispatched("Invalid MCP arguments");
    let phase: "discovery" | "request" | "effect" = link.remote
      ? "discovery"
      : "effect";
    try {
      const guard = () => {
        assert(this.live(id) === link, "MCP disconnected");
        this.check(id, link.source, signal);
        link.remote?.check();
        current?.();
      };
      const release = async (text: string) => {
        // Only a validated, successful response reaches this point. Mail can
        // supersede the result before or during review. Never turn a lost
        // response, a failed approval journal or a revoked grant into success.
        const fresh = () => {
          try {
            guard();
            return true;
          } catch (e) {
            if (e instanceof McpSuperseded) return false;
            throw e;
          }
        };
        if (!fresh()) return supersededResult;
        if (
          this.scope.reviewResults &&
          !(await this.approve(
            "Release untrusted MCP result to model and local history?\n" + text,
          ))
        )
          return "MCP effect performed. Result withheld by user. Do not retry.";
        return fresh() ? text : supersededResult;
      };
      guard();
      if (link.profile) {
        const response = await link.profile.measure(signal, guard);
        guard();
        assert(this.links.get(id) === link, "Test profile revoked");
        return response;
      }
      if (link.browser) {
        const response = await link.browser.inspect(
          call.arguments as unknown as Parameters<BrowserProbe["inspect"]>[0],
          signal,
          current,
        );
        return await release(response);
      }
      // SDK fetch and OAuth capture the original connection at setup. Carry
      // this call's guard through their awaits without mutating shared state.
      const remote = link.remote!;
      const operation = {
        remote,
        check: () => {
          signal.throwIfAborted();
          current?.();
        },
      };
      const catalogue = await activeRpc.run(operation, () =>
        discover(id, remote, signal, server, this.scope.tools),
      );
      assert(
        JSON.stringify(catalogue) === JSON.stringify(link.tools),
        "MCP changed, reconnect to review capabilities",
      );
      const api = await import("@modelcontextprotocol/sdk/types.js");
      guard();
      phase = "request";
      const result = await activeRpc.run(operation, () =>
        rpc(
          remote,
          "tools/call",
          { name: method, arguments: call.arguments },
          api.CallToolResultSchema,
          signal,
        ),
      );
      phase = "effect";
      assert(!result.isError, "MCP invocation failed");
      const text = isolatedChrome(server)
        ? JSON.stringify([
            JSON.stringify(result.content).includes("about:blank")
              ? "about:blank"
              : "Nonblank page withheld",
          ])
        : toolResult(result, link.secrets);
      return await release(text);
    } catch (e) {
      if (e instanceof McpResponseFormat) {
        const reason = e.recovery(id, phase !== "discovery");
        await this.failed(id, link, reason);
        if (phase === "discovery") throw new McpNotDispatched(reason);
        throw Error(reason);
      }
      if (link.profile) await link.profile.close();
      else if (this.links.get(id) === link) {
        if (link.remote && e instanceof Error && /^MCP changed/.test(e.message))
          this.failures.set(id, {
            config: hash(link.source),
            reason: "MCP changed, reconnect to review capabilities",
          });
        else if (
          link.remote &&
          e instanceof Error &&
          e.message.startsWith("MCP RPC failed.")
        )
          this.failures.set(id, {
            config: hash(link.source),
            reason:
              "RPC unavailable. Reconcile pending effects before reconnecting",
          });
        await this.disconnect(id);
      }
      // SDK HTTP obtains its token inside client.request. Only a local
      // pre-send refusal here proves that no tool body was sent.
      // HTTP 401 and other remote errors still have an unknown outcome.
      if (
        phase === "discovery" ||
        (phase === "request" &&
          (e instanceof OAuthRequired || e instanceof McpSuperseded))
      ) {
        if (e instanceof OAuthRequired)
          throw new McpNotDispatched(e.message + " " + id);
        if (e instanceof Error && /^MCP changed/.test(e.message))
          throw new McpNotDispatched(
            "MCP changed, reconnect to review capabilities",
          );
        throw new McpNotDispatched(
          "MCP operation failed or cancelled before tools/call. Check /mcp doctor and /mcp auth " +
            id,
        );
      }
      if (e instanceof BrowserFailure) throw e;
      if (e instanceof Error && e.message.startsWith("MCP RPC failed."))
        throw Error(
          "MCP RPC failed. Check /mcp auth. Reconcile pending effects before retrying.",
        );
      if (e instanceof Error && /^MCP changed/.test(e.message))
        throw Error("MCP changed, reconnect");
      throw Error(
        "MCP operation failed or cancelled. Reconcile possible effects before retrying.",
      );
    }
  }
}
