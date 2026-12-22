import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { Mcp } from "../src/mcp/index.js";

function reply(msg: any, name = "echo", text = "ok") {
  if (msg.id === undefined) return;
  const result =
    msg.method === "initialize"
      ? {
          protocolVersion: msg.params.protocolVersion,
          serverInfo: { name: "example", version: "1" },
          capabilities: { tools: {} },
        }
      : msg.method === "tools/list"
        ? {
            tools: [
              {
                name,
                inputSchema: {
                  type: "object",
                  properties: { word: { type: "string" } },
                  required: ["word"],
                },
              },
            ],
          }
        : msg.method === "tools/call" && msg.params.name === "echo"
          ? {
              content: [
                { type: "text", text: text + " " + msg.params.arguments.word },
              ],
            }
          : { isError: true, content: [] };
  return { jsonrpc: "2.0", id: msg.id, result };
}
const call = {
  name: "mcp_lab__echo",
  id: "local",
  arguments: { word: "Привет" },
};
function setup(t: TestContext, server: object, approve = async () => true) {
  const home = mkdtempSync(join(tmpdir(), "dovetail-mcp-"));
  writeFileSync(
    join(home, "mcp.json"),
    JSON.stringify({ version: 1, servers: { lab: server } }),
  );
  const mcp = new Mcp(home, approve);
  t.after(async () => {
    await mcp.close();
    rmSync(home, { recursive: true, force: true });
  });
  return mcp;
}
test("MCP stdio approvals, restricted environment, namespaces, reconnect and disconnect", async (t) => {
  const script =
    "const reply=" +
    reply.toString() +
    ';require("node:readline").createInterface({input:process.stdin}).on("line",line=>{const r=reply(JSON.parse(line),"echo",String(process.env.PRIVATE_UNRELATED));if(r)console.log(JSON.stringify(r))})';
  process.env.PRIVATE_UNRELATED = "should never appear";
  t.after(() => {
    delete process.env.PRIVATE_UNRELATED;
  });
  let n = 0;
  const mcp = setup(
    t,
    { command: process.execPath, args: ["-e", script] },
    async () => ++n > 1,
  );
  const signal = AbortSignal.timeout(10000);
  await assert.rejects(mcp.command("connect lab", signal), /permission denied/);
  assert.equal(mcp.tools.length, 0);
  for (const action of ["connect", "reconnect"]) {
    assert.equal(await mcp.command(action + " lab", signal), call.name);
    assert.equal(await mcp.call(call, signal), '["undefined Привет"]');
  }
  assert.equal(n, 5);
  await mcp.command("disconnect lab", signal);
  assert.equal(mcp.tools.length, 0);
  await assert.rejects(mcp.call(call, signal), /unavailable/);
});
test("MCP Streamable HTTP authorization, redaction, cancellation and capability change", async (t) => {
  let name = "echo",
    count = 0;
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer private");
    if (req.method !== "POST") return res.writeHead(405).end();
    let text = "";
    for await (const b of req) text += b;
    const msg = JSON.parse(text);
    if (msg.method === "tools/call") count++;
    const r = reply(msg, name, "private");
    if (!r) return res.writeHead(202).end();
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify(r));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.MCP_TEST_KEY = "private";
  t.after(() => {
    delete process.env.MCP_TEST_KEY;
    server.closeAllConnections();
    server.close();
  });
  const url =
    "http://127.0.0.1:" + (server.address() as { port: number }).port + "/mcp";
  const mcp = setup(t, { url, bearerEnv: "MCP_TEST_KEY" });
  const signal = AbortSignal.timeout(10000);
  assert.equal(await mcp.command("connect lab", signal), call.name);
  assert.equal(await mcp.call(call, signal), '["[secret] Привет"]');
  await assert.rejects(mcp.call(call, AbortSignal.abort()), /abort/i);
  name = "different";
  await assert.rejects(mcp.call(call, signal), /changed/);
  assert.equal(mcp.tools.length, 0);
  assert.equal(count, 1);
});
