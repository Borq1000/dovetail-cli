import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mcp } from "../src/mcp/index.js";
import { bindCredential } from "../src/providers/binding.js";
import { presets } from "../src/providers/index.js";

const ref = "DT_TEST_MCP_BINDING_F114";
async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "dt-pin-"));
  const signal = AbortSignal.timeout(20000);
  const clients: Mcp[] = [];
  const observed: string[] = [];
  const target = createServer(async (req, res) => {
    observed.push(req.url + " " + req.headers.authorization);
    if (req.url === "/redirect") {
      res.writeHead(307, { location: "/other" }).end();
      return;
    }
    let body = "";
    for await (const b of req) body += b;
    const msg = JSON.parse(body);
    const result =
      msg.method === "tools/list"
        ? { tools: [{ name: "mark", inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: "safe content" }] };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
  });
  const old = process.env[ref];
  process.env[ref] = "fixture-only-a";
  t.after(async () => {
    for (const c of clients) await c.close();
    target.closeAllConnections();
    target.close();
    if (old === undefined) delete process.env[ref];
    else process.env[ref] = old;
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  const addr = target.address();
  assert.ok(addr && typeof addr !== "string");
  const baseURL = "http://127.0.0.1:" + addr.port;
  const server = (path: string) => ({
    url: baseURL + path,
    protocol: "2026-07-28",
    bearerEnv: ref,
  });
  const client = (
    endpoint: object,
    approve: (s: string) => Promise<boolean> = async () => true,
  ) => {
    writeFileSync(
      join(home, "mcp.json"),
      JSON.stringify({ version: 1, servers: { lab: endpoint } }),
    );
    const c = new Mcp(home, approve);
    clients.push(c);
    return c;
  };
  return { home, signal, client, server, observed, baseURL };
}

test("F114 deny, credential rotation and restart cannot redirect one environment variable", async (t) => {
  const { home, signal, client, server, observed, baseURL } = await fixture(t);
  const blocked = client(server("/other"), async () => false);
  await assert.rejects(blocked.command("connect lab", signal), /denied/);
  assert.equal(existsSync(join(home, "credentials")), false);
  const first = client(server("/mcp"));
  assert.equal(await first.command("connect lab", signal), "mcp_lab__mark");
  process.env[ref] = "fixture-only-b";
  await assert.rejects(
    first.call({ name: "mcp_lab__mark", arguments: {}, id: "1" }, signal),
  );
  assert.deepEqual(observed, ["/mcp Bearer fixture-only-a"]);
  await first.close();
  const second = client(server("/mcp"));
  assert.equal(await second.command("connect lab", signal), "mcp_lab__mark");
  await second.close();
  const other = client(server("/other"));
  await assert.rejects(
    other.command("connect lab", signal),
    /destination changed/,
  );
  assert.deepEqual(observed, [
    "/mcp Bearer fixture-only-a",
    "/mcp Bearer fixture-only-b",
  ]);
  assert.throws(
    () => bindCredential(home, { ...presets.custom, baseURL, apiKeyEnv: ref }),
    /destination changed/,
  );
  const files = readdirSync(join(home, "credentials"));
  assert.equal(files.length, 1);
  assert.doesNotMatch(
    readFileSync(join(home, "credentials", files[0]), "utf8"),
    /fixture-only|127\.0\.0\.1|DT_TEST/,
  );
});

test("F114 rejected redirect cannot send bearer to a sibling URL", async (t) => {
  const { signal, client, server, observed } = await fixture(t);
  await assert.rejects(
    client(server("/redirect")).command("connect lab", signal),
  );
  assert.deepEqual(observed, ["/redirect Bearer fixture-only-a"]);
});

test("F114 stdio cannot reuse an API variable or change the approved command line", async (t) => {
  const { home, signal, client, server, observed, baseURL } = await fixture(t);
  const marker = join(home, "unexpected");
  const config = {
    command: process.execPath,
    env: [ref],
    args: ["-e", "require('node:fs').writeFileSync('unexpected','x')"],
  };
  bindCredential(home, { ...presets.custom, baseURL, apiKeyEnv: ref });
  await assert.rejects(
    client(config).command("connect lab", signal),
    /destination changed/,
  );
  assert.equal(existsSync(marker), false);
  await assert.rejects(
    client(server("/mcp")).command("connect lab", signal),
    /destination changed/,
  );
  assert.deepEqual(observed, []);
});

test("F114 only designated stdio variables reach the approved launch, changing argv requires another name", async (t) => {
  const { home, signal, client } = await fixture(t);
  const marker = join(home, "received");
  const extra = "DOVETAIL_F114_OTHER_VAR";
  process.env[extra] = "must-not-leak";
  t.after(() => {
    delete process.env[extra];
  });
  const script = `
  const allowed=process.env.DT_TEST_MCP_BINDING_F114?.length===14&&!process.env.DOVETAIL_F114_OTHER_VAR;
  require("node:fs").appendFileSync("received",allowed?"Y":"N");
  require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
    const {id,method,params}=JSON.parse(line);
    if(id===undefined)return;
    const result=method==="initialize"?{capabilities:{tools:{}},serverInfo:{name:"fixture",version:"1"},protocolVersion:params.protocolVersion}:{tools:[]};
    console.log(JSON.stringify({id,jsonrpc:"2.0",result}));
  });
  `;
  const server = {
    command: process.execPath,
    env: [ref],
    args: ["-e", script],
  };
  const first = client(server);
  assert.equal(await first.command("connect lab", signal), "No MCP tools");
  await first.close();
  assert.equal(readFileSync(marker, "utf8"), "Y");
  await assert.rejects(
    client({ ...server, args: [...server.args, "new"] }).command(
      "connect lab",
      signal,
    ),
    /destination changed/,
  );
  assert.equal(readFileSync(marker, "utf8"), "Y");
});

test("F116 refuse inline credentials before saving MCP arguments", async (t) => {
  const { home, signal, client, server } = await fixture(t);
  const c = client(server("/ok"));
  const file = join(home, "mcp.json");
  const original = readFileSync(file, "utf8");
  for (const args of [
    ["--api-key", "inline-demo"],
    ["--token=inline-demo"],
    ["--header", "Authorization: Bearer inline-demo"],
    ["--url", "https://user:inline-demo@example.test/"],
    ["fixture-only-a"],
  ]) {
    const data = { command: process.execPath, env: [ref], args };
    await assert.rejects(
      c.command("add extra " + JSON.stringify(data), signal),
      (err: Error) =>
        /use env/i.test(err.message) &&
        !/inline-demo|fixture-only-a/.test(err.message),
    );
    assert.equal(readFileSync(file, "utf8"), original);
  }
  assert.equal(existsSync(join(home, "credentials")), false);
});
