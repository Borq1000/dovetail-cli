import type { Broker } from "../broker.js";
import type { Specialist } from "./registry.js";
import { Mcp } from "../mcp/index.js";
import { McpNotDispatched } from "../mcp/errors.js";

export type WorkerApproval = "MCP setup" | "MCP call" | "MCP result";

// These callbacks are restricted to the named MCP servers. The Broker
// handles file and process decisions through separate approval channels.
export async function attachServers(
  parent: Broker,
  child: Broker,
  role: Specialist,
  agent: string,
  signal: AbortSignal,
  approve: (
    msg: string,
    action: WorkerApproval,
    operation?: string,
    denyProject?: () => string,
  ) => Promise<boolean>,
  guard: () => void,
  exclusive: <T>(run: () => Promise<T>) => Promise<T> = (run) => run(),
) {
  guard();
  // The unqualified server principal "main" belongs only to the operator.
  if (role.name === "main")
    throw Error("MCP principal main is reserved. Use another specialist name.");
  const permission = parent.permission;
  const parentVersion = parent.permissionVersion;
  const childVersion = child.permissionVersion;
  if (
    parent.db === child.db ||
    !["workspace", "ask"].includes(permission) ||
    child.permission !== permission ||
    role.mode !== "build" ||
    !role.mcp?.length ||
    child.extension
  )
    throw Error("Delegated server access disabled");
  const check = () => {
    guard();
    if (
      parent.permissionVersion !== parentVersion ||
      child.permissionVersion !== childVersion ||
      !child.config.trusted
    )
      throw Error("Delegation revoked");
  };
  let operation: string | undefined;
  const ask = async (msg: string, invocation = false, denyProject?: () => string) => {
    check();
    const yes = await approve(
      parent.config.clean(agent + " (" + role.name + ") • " + msg),
      invocation ? "MCP call" : operation ? "MCP result" : "MCP setup",
      invocation ? undefined : operation,
      denyProject,
    );
    check();
    return yes;
  };
  const client = new Mcp(parent.config.home, ask, {
    credentialHome: parent.config.credentialHome,
    agent: role.name,
    project: parent.config.root,
    servers: [...role.mcp],
    tools: role.tools?.slice(),
    guard: check,
    reviewResults: true,
  });
  const close = async () => {
    child.extension = undefined;
    child.approveExtension = undefined;
    await client.close();
  };
  try {
    for (const id of role.mcp) await client.command("connect " + id, signal);
    check();
    child.approveExtension = (msg, _s, _r, _e, deny) => ask(msg, true, deny);
    child.extension = {
      recipient: (name) => client.recipient(name),
      get tools() {
        return client.tools.filter(
          (tool) => !role.tools || role.tools.includes(tool.name),
        );
      },
      async call(request, abort, current, operationId) {
        return exclusive(async () => {
          // A sibling's result review or a journal write can outlive consent.
          // Only local checks prove non-dispatch. Never classify client.call
          // or a failure to persist the journal using this catch.
          const beforeDispatch = () => {
            try {
              abort.throwIfAborted();
              current?.();
              check();
              if (!this.tools.some((t) => t.name === request.name))
                throw Error("Tool outside delegated scope");
            } catch (error) {
              throw new McpNotDispatched(
                error instanceof Error ? error.message : "Delegation revoked",
              );
            }
          };
          beforeDispatch();
          const content = await parent.effect(
            { agent, name: request.name, role: role.name },
            async (id) => {
              operation = id;
              try {
                beforeDispatch();
                return {
                  content: parent.config.clean(
                    await client.call(request, abort, current),
                  ),
                };
              } finally {
                operation = undefined;
              }
            },
            "mcp",
            operationId,
          );
          return content.content;
        });
      },
    };
    return close;
  } catch (e) {
    await close();
    throw e;
  }
}
