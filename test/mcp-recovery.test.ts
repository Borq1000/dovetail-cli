import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { Mcp } from "../src/mcp/index.js";

type Frame = { method: string; id?: number; params?: Record<string, string> };
const handshake = ["initialize", "notifications/initialized"];
const version = "2025-03-26";

// Shared by the loopback HTTP handler and a disposable Node stdio process.
function response({ id, method, params }: Frame, mode: string) {
  if (id === undefined) return;
  const result = () => {
    if (method === "initialize")
      return {
        protocolVersion:
          mode === "unknown" ? "UNSUPPORTED_PRIVATE" : "2025-03-26",
        serverInfo: { name: "lab", version: "1" },
        capabilities:
          mode === "resources"
            ? { resources: {} }
            : mode === "prompts"
              ? { prompts: {} }
              : { tools: {} },
      };
    if (method === "tools/list")
      return {
        tools: [
          {
            name: "echo",
            inputSchema: {
              type: "object",
              properties: {
                x: { type: "integer", minimum: mode === "changed" ? 2 : 1 },
              },
            },
          },
        ],
      };
    if (method === "resources/list")
      return params?.cursor === "page  two"
        ? { resources: [{ uri: "local://two", name: "two" }] }
        : {
            resources: Array.from({ length: 500 }, (_, i) => ({
              uri: "local://" + i,
              name: "resource-" + i,
            })),
            nextCursor: "page  two",
          };
    if (method === "resources/read")
      return {
        contents: [
          {
            uri: params?.uri,
            text:
              params?.uri === "local://quoted"
                ? '"'.repeat(20000)
                : "PRIVATE_RESOURCE",
          },
        ],
      };
    if (method === "prompts/list")
      return params?.cursor === "next"
        ? { prompts: [{ name: "two" }] }
        : { prompts: [{ name: "one" }], nextCursor: "next" };
    if (method === "prompts/get")
      return {
        messages: [
          {
            role: "user",
            content: { type: "text", text: JSON.stringify(params?.arguments) },
          },
        ],
      };
    throw Error("Unexpected RPC " + method);
  };
  return { jsonrpc: "2.0", id, result: result() };
}

async function fixture(
  t: TestContext,
  kind: "stdio" | "http" | "modern" = "http",
) {
  const home = mkdtempSync(join(tmpdir(), "dt-mcp-recovery-"));
  const log = join(home, "trace");
  writeFileSync(log, "");
  const mode = (value: string) => writeFileSync(join(home, "mode"), value);
  mode("tools");
  const trace = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Frame & { header?: string });
  const methods = () => trace().map((frame) => frame.method);
  const script = [
    "const reply=" + response.toString(),
    'const fs=require("node:fs")',
    'require("node:readline").createInterface({input:process.stdin}).on("line",line=>{',
    'fs.appendFileSync("trace",line+"\\n")',
    'const mode=fs.readFileSync("mode","utf8")',
    'if(mode==="drop") process.exit(0)',
    "const result=reply(JSON.parse(line),mode)",
    "if(result) console.log(JSON.stringify(result))",
    "})",
  ].join(";\n");
  let notify!: () => void, resume!: () => void;
  const arrived = new Promise<void>((ok) => {
    notify = ok;
  });
  const paused = new Promise<void>((ok) => {
    resume = ok;
  });
  let closed!: () => void;
  const cancelled = new Promise<void>((ok) => {
    closed = ok;
  });
  const http = createServer(async (req, res) => {
    if (req.method !== "POST") return res.writeHead(405).end();
    let data = "";
    for await (const chunk of req) data += chunk;
    const frame = JSON.parse(data);
    appendFileSync(
      log,
      JSON.stringify({
        ...frame,
        header: req.headers["mcp-protocol-version"],
      }) + "\n",
    );
    const mode = readFileSync(join(home, "mode"), "utf8");
    if (mode === "drop") return res.destroy();
    if (mode === "refuse") return res.writeHead(401).end("PRIVATE_DENIAL");
    if (mode === "hold") {
      res.once("close", () => {
        if (!res.writableEnded) closed();
      });
      notify();
      await paused;
    }
    const result = response(frame, mode === "hold" ? "changed" : mode);
    if (!result) return res.writeHead(202).end();
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify(result));
  });
  if (kind !== "stdio")
    await new Promise<void>((ok) => http.listen(0, "127.0.0.1", ok));
  const url =
    kind === "stdio"
      ? ""
      : "http://127.0.0.1:" + (http.address() as { port: number }).port;
  let allowed = true;
  const approvals: string[] = [];
  const mcp = new Mcp(home, async (detail) => {
    approvals.push(detail);
    return allowed;
  });
  t.after(async () => {
    resume();
    await mcp.close();
    http.closeAllConnections();
    if (http.listening) http.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const cmd = (arg: string) => mcp.command(arg, AbortSignal.timeout(15000));
  const config =
    kind === "stdio"
      ? { command: process.execPath, args: ["-e", script] }
      : { url, protocol: kind === "modern" ? "2026-07-28" : undefined };
  await cmd("add lab " + JSON.stringify(config));
  return {
    cmd,
    mode,
    methods,
    trace,
    url,
    approvals,
    allow: (yes: boolean) => {
      allowed = yes;
    },
    arrived,
    resume,
    cancelled,
  };
}

for (const kind of ["stdio", "http"] as const) {
  test(
    "F098 F113 " +
      kind +
      " renegotiates after loss and stops at denied or unsupported reconnect",
    async (t) => {
      const f = await fixture(t, kind);
      assert.equal(await f.cmd("connect lab"), "mcp_lab__echo");
      assert.deepEqual(f.methods(), [...handshake, "tools/list"]);
      assert.equal(
        f.trace()[0].params?.protocolVersion,
        LATEST_PROTOCOL_VERSION,
      );
      if (kind === "http")
        assert.deepEqual(
          f.trace().map((x) => x.header),
          [undefined, version, version],
        );
      f.mode("drop");
      assert.match(await f.cmd("doctor lab"), /unavailable.*reconnect/i);
      assert.equal(
        JSON.parse(await f.cmd("status lab"))[0].status,
        "disconnected",
      );
      const before = f.methods();
      f.allow(false);
      await assert.rejects(f.cmd("reconnect lab"), /permission denied/);
      assert.deepEqual(f.methods(), before);
      f.allow(true);
      f.mode("unknown");
      await assert.rejects(
        f.cmd("reconnect lab"),
        (e) => /protocol/.test(String(e)) && !String(e).includes("PRIVATE"),
      );
      assert.equal(await f.cmd("tools lab"), "[]");
      const diagnosis = await f.cmd("doctor lab");
      assert.match(diagnosis, /protocol.*reconnect/i);
      assert.doesNotMatch(diagnosis, /PRIVATE/);
      assert.deepEqual(f.methods(), [...before, "initialize"]);
      f.mode("tools");
      const n = f.approvals.length;
      assert.equal(await f.cmd("reconnect lab"), "mcp_lab__echo");
      assert.equal(
        JSON.parse(await f.cmd("status lab"))[0].diagnosis,
        "config valid",
      );
      assert.equal(f.approvals.length, n + 2);
      assert.deepEqual(f.methods(), [
        ...before,
        "initialize",
        ...handshake,
        "tools/list",
      ]);
      if (kind === "http") assert.equal(f.trace().at(-1)?.header, version);
    },
  );
}

test("F098 HTTP refusal at initialize sends no notification or catalogue request", async (t) => {
  const f = await fixture(t);
  f.mode("refuse");
  await assert.rejects(
    f.cmd("connect lab"),
    (e) => /auth/i.test(String(e)) && !String(e).includes("PRIVATE"),
  );
  assert.equal(await f.cmd("tools lab"), "[]");
  assert.deepEqual(f.methods(), ["initialize"]);
});

test("F100 resource-only pages preserve an opaque cursor across truncation and require access after loss", async (t) => {
  const f = await fixture(t);
  f.mode("resources");
  assert.match(await f.cmd("connect lab"), /No MCP tools/);
  await assert.rejects(f.cmd("prompts lab"), /not advertised/);
  const first = await f.cmd("resources lab");
  assert.ok(first.length <= 16000);
  assert.equal(JSON.parse(first).truncated, true);
  assert.equal(JSON.parse(first).resources[0].uri, "local://0");
  assert.equal(JSON.parse(first).nextCursor, "page  two");
  const page = JSON.parse(
    await f.cmd("resources lab " + JSON.parse(first).nextCursor),
  );
  const read = "read lab " + page.resources[0].uri;
  assert.equal(read, "read lab local://two");
  assert.match(await f.cmd(read), /PRIVATE_RESOURCE/);
  assert.deepEqual(f.methods(), [
    ...handshake,
    "resources/list",
    "resources/list",
    "resources/read",
  ]);
  f.mode("drop");
  await assert.rejects(f.cmd(read), /RPC failed/);
  assert.equal(JSON.parse(await f.cmd("status lab"))[0].status, "disconnected");
  const before = f.methods();
  f.allow(false);
  await assert.rejects(f.cmd("reconnect lab"), /permission denied/);
  await assert.rejects(f.cmd(read), /Connect first/);
  assert.deepEqual(f.methods(), before);
  f.mode("resources");
  f.allow(true);
  await f.cmd("reconnect lab");
  f.allow(false);
  await assert.rejects(f.cmd(read), /permission denied/);
  assert.deepEqual(f.methods(), [...before, ...handshake]);
  f.allow(true);
  assert.match(await f.cmd(read), /PRIVATE_RESOURCE/);
  assert.deepEqual(f.methods(), [...before, ...handshake, "resources/read"]);
  const quoted = await f.cmd("read lab local://quoted");
  assert.ok(quoted.length <= 16000);
  assert.equal(JSON.parse(quoted).truncated, true);
});

test("F113 resource-only doctor requires consent, withholds results and remembers link failure", async (t) => {
  const f = await fixture(t);
  f.mode("resources");
  await f.cmd("connect lab");
  f.allow(false);
  assert.match(await f.cmd("doctor lab"), /declined/);
  assert.deepEqual(f.methods(), handshake);
  f.allow(true);
  const report = await f.cmd("doctor lab");
  assert.match(report, /resources\/list verified/);
  assert.doesNotMatch(report, /local:\/\/|resource-0/);
  f.mode("drop");
  assert.match(await f.cmd("doctor lab"), /unavailable.*reconnect/i);
  for (const action of ["status", "doctor"])
    assert.match(await f.cmd(action + " lab"), /unavailable.*reconnect/i);
  assert.deepEqual(f.methods(), [
    ...handshake,
    "resources/list",
    "resources/list",
  ]);
});

test("F113 status reports drift or absent OAuth grant without probing disconnected links", async (t) => {
  const f = await fixture(t);
  await f.cmd(
    "add auth " +
      JSON.stringify({
        url: f.url + "/mcp",
        oauth: { issuer: f.url, clientId: "qa", scopes: ["read"] },
      }),
  );
  await f.cmd("connect lab");
  f.mode("changed");
  assert.match(await f.cmd("doctor lab"), /tool list changed.*reconnect/);
  for (const action of ["status", "doctor"]) {
    const [lab, auth] = JSON.parse(await f.cmd(action));
    assert.equal(lab.status, "disconnected");
    assert.equal(lab.tools, 0);
    assert.match(lab.diagnosis, /tool list changed.*reconnect/);
    assert.match(auth.diagnosis, /No OAuth grant.*\/mcp auth auth/);
  }
  assert.deepEqual(f.methods(), [...handshake, "tools/list", "tools/list"]);
});

for (const action of ["connect lab", "read lab local://old"]) {
  test(
    "F109 disconnect cancels pending modern HTTP " + action,
    { timeout: 10000 },
    async (t) => {
      const f = await fixture(t, "modern");
      if (action !== "connect lab") await f.cmd("connect lab");
      f.mode("hold");
      const pending = assert.rejects(f.cmd(action));
      await f.arrived;
      await f.cmd("disconnect lab");
      await f.cancelled;
      await pending;
      assert.equal(await f.cmd("tools lab"), "[]");
    },
  );
}

for (const action of ["doctor lab", "read lab local://old"]) {
  test(
    "F100 F113 stale " +
      action +
      " cannot release data or revoke a replacement link",
    { timeout: 30000 },
    async (t) => {
      const f = await fixture(t, "modern");
      await f.cmd("connect lab");
      f.mode("hold");
      const pending = f.cmd(action).catch((e) => String(e));
      await f.arrived;
      f.mode("changed");
      await f.cmd("reconnect lab");
      f.resume();
      assert.doesNotMatch(
        await pending,
        /PRIVATE_RESOURCE|tools\/list verified/,
      );
      assert.equal(
        JSON.parse(await f.cmd("status lab"))[0].status,
        "connected",
      );
      assert.equal(
        JSON.parse(await f.cmd("tools lab"))[0].parameters.properties.x.minimum,
        2,
      );
    },
  );
}

test("F112 prompts follow the server cursor and require approval for arguments", async (t) => {
  const f = await fixture(t);
  f.mode("prompts");
  await f.cmd("connect lab");
  const next = JSON.parse(await f.cmd("prompts lab")).nextCursor;
  const name = JSON.parse(await f.cmd("prompts lab " + next)).prompts[0].name;
  assert.equal(name, "two");
  const get = "prompt lab " + name + ' {"format":"example  with spaces"}';
  f.allow(false);
  await assert.rejects(f.cmd(get), /permission denied/);
  f.allow(true);
  assert.match(await f.cmd(get), /example  with spaces/);
  assert.deepEqual(f.methods(), [
    ...handshake,
    "prompts/list",
    "prompts/list",
    "prompts/get",
  ]);
});
