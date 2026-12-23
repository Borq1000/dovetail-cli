// Offline compatibility probe. Only a loopback fixture and a throwaway directory.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mcp } from "../../dist/src/mcp/index.js";
import { template, discover } from "../../dist/src/extensions/index.js";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
const home = mkdtempSync(join(tmpdir(), "dovetail-contract-"));
const signal = AbortSignal.timeout(20000);
let kind = "normal";
const requests = [];
const server = createServer(async (req, res) => {
  if (req.method !== "POST") return res.writeHead(405).end();
  let body = "";
  for await (const chunk of req) body += chunk;
  const { method, id, params } = JSON.parse(body);
  requests.push([kind, method, params?.protocolVersion]);
  if (id === undefined) return res.writeHead(202).end();
  const respond = (obj) =>
    res
      .writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id, ...obj }));
  const unavailable = () =>
    respond({ error: { code: -32601, message: "Unsupported fixture method" } });
  if (kind === "no-init" && method === "initialize") return unavailable();
  if (method === "initialize")
    return respond({
      result: {
        protocolVersion: params.protocolVersion,
        serverInfo: { name: "Dovetail synthetic fixture", version: "1" },
        capabilities:
          kind === "resources"
            ? { resources: {} }
            : { tools: {}, prompts: {}, resources: {} },
      },
    });
  if (method === "tools/list" && kind !== "resources")
    return respond({
      result: {
        tools: [
          {
            name: "observe",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
            },
          },
        ],
      },
    });
  if (method === "tools/call")
    return respond({
      result: {
        content: [{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }],
        structuredContent: { value: 42 },
      },
    });
  if (method === "resources/list")
    return respond({ result: { resources: [] } });
  if (method === "prompts/list") return respond({ result: { prompts: [] } });
  return unavailable();
});
const mcp = new Mcp(home, async () => true);
try {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port + "/mcp";
  writeFileSync(
    join(home, "mcp.json"),
    JSON.stringify({ version: 1, servers: { lab: { url } } }),
  );
  const cmd = (name) => mcp.command(name, signal);
  const invoke = (args) =>
    mcp.call({ id: "tool", name: "mcp_lab__observe", arguments: args }, signal);
  await cmd("connect lab");
  assert.equal(await invoke({ text: "test" }), "[]");
  assert.equal(
    requests.filter(([, method]) => method === "tools/list").length,
    2,
  );
  assert.equal(
    requests.filter(([, method]) => method === "tools/call").length,
    1,
  );
  for (const verb of [
    "add",
    "remove",
    "enable",
    "disable",
    "auth",
    "logout",
    "doctor",
    "status",
    "prompts",
    "resources",
  ])
    await assert.rejects(cmd(verb + " lab"), /mcp list/);
  await assert.rejects(invoke({}), /Invalid MCP arguments/);
  assert.equal(mcp.tools.length, 0);
  assert.equal(
    requests.filter(([, method]) => method === "tools/call").length,
    1,
  );
  kind = "resources";
  await assert.rejects(cmd("connect lab"));
  kind = "no-init";
  await assert.rejects(cmd("connect lab"));
  assert.deepEqual(
    requests.filter(([k]) => k === "no-init").map(([, m]) => m),
    ["initialize"],
  );
  const root = join(home, "synthetic");
  const skill = join(root, ".agents", "skills", "sample");
  mkdirSync(skill, { recursive: true });
  const prompt =
    "---\nname: sample\ndescription: read examples\n---\nTask {{args}}";
  writeFileSync(join(skill, "SKILL.md"), prompt);
  assert.deepEqual(discover(root), []);
  assert.deepEqual(await template(home, root, "skills", "", async () => true), {
    run: false,
    text: "project:sample",
  });
  const { text, run } = await template(
    home,
    root,
    "skills",
    "sample hello",
    async () => true,
  );
  assert(run);
  assert.equal(text, prompt.replace("{{args}}", "hello"));
  console.log(
    JSON.stringify(
      {
        sdkProtocols: SUPPORTED_PROTOCOL_VERSIONS,
        requests,
        imageAndStructuredResult: "[]",
        afterInvalidArguments: mcp.tools.length,
        rejectedSubcommands: 10,
        skillFrontmatterRendered: true,
      },
      null,
      2,
    ),
  );
} finally {
  await mcp.close();
  server.closeAllConnections();
  server.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
