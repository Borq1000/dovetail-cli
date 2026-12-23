import type { Broker } from "../broker.js";
import type { Specialist } from "./registry.js";
import { Mcp } from "../mcp/index.js";

// Only external calls can ask the operator. File, shell and network checks
// retain the worker's independent, non-interactive approval callback.
export async function attachServers(
  parent: Broker,
  child: Broker,
  role: Specialist,
  agent: string,
  signal: AbortSignal,
  approve: (msg: string) => Promise<boolean>,
  guard: () => void,
) {
  guard();
  if (
    parent.db === child.db ||
    parent.permission !== "workspace" ||
    child.permission !== "workspace" ||
    role.mode !== "build" ||
    !role.mcp?.length ||
    child.extension
  )
    throw Error("Delegated server access disabled");
  const check = () => {
    guard();
    if (
      parent.permission !== "workspace" ||
      child.permission !== "workspace" ||
      !child.config.trusted
    )
      throw Error("Delegation revoked");
  };
  const ask = async (msg: string) => {
    check();
    const yes = await approve(
      parent.config.clean(agent + " (" + role.name + ") • " + msg),
    );
    check();
    return yes;
  };
  const client = new Mcp(parent.config.home, ask, {
    agent: role.name,
    project: parent.config.root,
    servers: [...role.mcp],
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
    child.approveExtension = ask;
    child.extension = {
      get tools() {
        return client.tools.filter(
          (tool) => !role.tools || role.tools.includes(tool.name),
        );
      },
      async call(request, abort, current) {
        check();
        if (!this.tools.some((t) => t.name === request.name))
          throw Error("Tool outside delegated scope");
        const content = await parent.effect(
          { agent, name: request.name, role: role.name },
          async () => {
            check();
            return {
              content: parent.config.clean(
                await client.call(request, abort, current),
              ),
            };
          },
          "mcp",
        );
        return content.content;
      },
    };
    return close;
  } catch (e) {
    await close();
    throw e;
  }
}
