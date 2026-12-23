import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { Broker } from "../src/broker.js";
import { Mcp } from "../src/mcp/index.js";
import { attachServers } from "../src/runtime/worker-mcp.js";

const signal = () => AbortSignal.timeout(30000);
const call = { id: "first", name: "mcp_lab__increment", arguments: {} };
type Transport = "stdio" | "sdk" | "modern";

// Also embedded into the disposable stdio server below. The server commits by
// appending tools/call to its own file before sending even one response byte.
function reply({
  id,
  method,
  params,
}: {
  id?: number | string;
  method: string;
  params: { protocolVersion: string };
}) {
  if (id === undefined) return;
  const result =
    method === "initialize"
      ? {
          protocolVersion: params.protocolVersion,
          serverInfo: { name: "lab", version: "1" },
          capabilities: { tools: {} },
        }
      : method === "tools/list"
        ? {
            tools: ["increment", "read", "private"].map((name) => ({
              name,
              inputSchema: { type: "object", properties: {} },
            })),
          }
        : { content: [{ type: "text", text: "done" }] };
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}
async function fixture(
  t: TestContext,
  kind: Transport,
  failure?: "drop" | "hold",
) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-mcp49-")));
  const home = join(base, "home"),
    root = join(base, "repo");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(root);
  const trace = join(home, "trace");
  writeFileSync(trace, "");
  const events = () => readFileSync(trace, "utf8").split("\n").filter(Boolean);
  const key = "DT_TEST_MCP_F104";
  const authenticated = new Set<string>();
  if (failure && kind !== "stdio") {
    const old = process.env[key];
    process.env[key] = "fixture-initial";
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  const http = createServer(async (req, res) => {
    if (req.method !== "POST") {
      appendFileSync(trace, req.method + "\n");
      return res.writeHead(405).end();
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const frame = JSON.parse(body);
    appendFileSync(trace, frame.method + "\n");
    if (failure && frame.method === "tools/list")
      authenticated.add(req.headers.authorization ?? "");
    const data = reply(frame);
    if (!data) return res.writeHead(202).end();
    res.writeHead(200, { "Content-Type": "application/json" });
    if (frame.method !== "tools/call" || !failure) return res.end(data);
    res.write(data.slice(0, -1), () => {
      if (failure === "drop") res.destroy();
    });
  });
  const register = async () => {
    if (kind === "stdio") {
      writeFileSync(
        join(home, "peer.cjs"),
        [
          'const log = x => require("node:fs").appendFileSync("trace", x+"\\n")',
          'log("spawn")',
          "const reply = " + reply.toString(),
          'require("node:readline").createInterface({input:process.stdin}).on("line",line=>{',
          "const frame=JSON.parse(line)",
          "log(frame.method)",
          "const data=reply(frame)",
          "if(!data) return",
          'if(frame.method!=="tools/call" || !' +
            Boolean(failure) +
            ") return console.log(data)",
          "process.stdout.write(data.slice(0,-1),()=>{ if(" +
            (failure === "drop") +
            ") process.exit(0) })",
          "})",
        ].join(";\n"),
      );
      return { command: process.execPath, args: ["peer.cjs"] };
    }
    await new Promise<void>((ok) => http.listen(0, "127.0.0.1", ok));
    return {
      url:
        "http://127.0.0.1:" +
        (http.address() as { port: number }).port +
        "/mcp",
      protocol: kind === "modern" ? "2026-07-28" : undefined,
      bearerEnv: failure ? key : undefined,
    };
  };
  const server = await register();
  const configure = (agents = ["main", "author"], disabled = false) =>
    writeFileSync(
      join(home, "mcp.json"),
      JSON.stringify({
        version: 1,
        servers: {
          lab: {
            ...server,
            agents,
            disabled,
            allowTools: ["increment", "read"],
          },
        },
      }),
    );
  configure();
  const config = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  const memory = new Store(root, ":memory:");
  const parent = new Broker(
    config,
    db,
    db.create("lead", "build").id,
    async () => true,
    "workspace",
  );
  const child = new Broker(
    config,
    memory,
    memory.create("worker", "build").id,
    async () => false,
    "workspace",
  );
  const prompts: string[] = [];
  let deny = 0;
  const approve = async (detail: string) => prompts.push(detail) !== deny;
  const main = new Mcp(home, approve, {
    project: root,
    trustVersion: () => config.trustVersion,
  });
  parent.extension = main;
  let detach: (() => Promise<void>) | undefined;
  const connect = async (target: Broker, refusal = 0) => {
    prompts.length = 0;
    deny = refusal;
    if (target === parent) {
      await main.command("connect lab", signal());
      return;
    }
    detach = await attachServers(
      parent,
      child,
      {
        name: "author",
        role: "author",
        description: "author",
        mode: "build",
        instructions: "edit",
        tools: [call.name],
        mcp: ["lab"],
      },
      "worker",
      signal(),
      approve,
      () => assert.ok(config.trusted),
    );
  };
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await detach?.();
    await main.close();
    memory.close();
    db.close();
  };
  t.after(async () => {
    await close();
    if (http.listening) {
      http.closeAllConnections();
      http.close();
    }
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    root,
    home,
    parent,
    child,
    main,
    db,
    prompts,
    connect,
    configure,
    events,
    authenticated,
    key,
    close,
  };
}

for (const kind of ["stdio", "sdk", "modern"] as const) {
  test(
    "F061 F108 " +
      kind +
      " requires endpoint and filtered schema consent per role",
    async (t) => {
      const f = await fixture(t, kind);
      f.configure([]);
      for (const broker of [f.parent, f.child]) {
        await assert.rejects(f.connect(broker), /unavailable to this agent/);
        assert.deepEqual(f.prompts, []);
        assert.deepEqual(f.events(), []);
      }
      f.configure();
      for (const broker of [f.parent, f.child]) {
        const before = f.events();
        await assert.rejects(f.connect(broker, 1), /permission denied/);
        assert.equal(f.prompts.length, 1);
        assert.match(
          f.prompts[0],
          kind === "stdio"
            ? /UNISOLATED.*\n.*peer\.cjs/
            : /External network destination.*\n.*127\.0\.0\.1/,
        );
        assert.deepEqual(f.events(), before);
        await assert.rejects(f.connect(broker, 2), /tools denied/);
        assert.equal(f.events().at(-1), "tools/list");
        assert.deepEqual(broker.extension?.tools ?? [], []);
        const reviewed = [...f.prompts];
        assert.equal(reviewed.length, 2);
        assert.match(
          reviewed[1],
          /Enable untrusted MCP tools.*\n.*mcp_lab__increment/,
        );
        assert.doesNotMatch(reviewed[1], /mcp_lab__private/);
        if (broker === f.child)
          assert.doesNotMatch(reviewed[1], /mcp_lab__read/);
        await f.connect(broker);
        assert.deepEqual(f.prompts, reviewed);
        const names = broker.extension?.tools.map((tool) => tool.name);
        assert.deepEqual(
          names,
          broker === f.parent ? [call.name, "mcp_lab__read"] : [call.name],
        );
        assert.equal((await broker.execute(call, "build", signal())).ok, true);
      }
      const before = f.events();
      assert.equal(before.filter((x) => x === "tools/call").length, 2);
      const handles = [f.parent, f.child].map((broker) =>
        broker
          .registry("build", false)
          .find(({ tool }) => tool.name === call.name)!,
      );
      // A direct edit can restore the exact previous bytes, including revision.
      // Once observed, revocation must still invalidate the approved link.
      f.configure(undefined, true);
      const status = JSON.parse(
        await f.main.command("status lab", signal()),
      )[0];
      assert.equal(status.status, "disabled");
      assert.deepEqual(f.child.extension?.tools, []);
      f.configure();
      for (const handle of handles)
        await assert.rejects(
          handle.handle(call, signal(), () => {}),
          /registration changed/,
        );
      assert.deepEqual(f.events(), before);
      assert.equal(status.tools, 0);
      assert.deepEqual(f.main.tools, []);
      assert.deepEqual(f.child.extension?.tools, []);
      await f.connect(f.parent);
      assert.equal(f.prompts.length, 2);
      assert.equal((await f.parent.execute(call, "build", signal())).ok, true);
      assert.deepEqual(f.child.extension?.tools, []);
    },
  );
  for (const failure of ["drop", "hold"] as const) {
    test(
      "F104 " +
        kind +
        " " +
        failure +
        " after effect prevents replay in a new process",
      async (t) => {
        const f = await fixture(t, kind, failure);
        const broker = failure === "drop" ? f.parent : f.child;
        await f.connect(broker);
        const abort = new AbortController();
        const deadline = signal();
        const pending = assert.rejects(
          broker.execute(
            call,
            "build",
            AbortSignal.any([deadline, abort.signal]),
          ),
          /Reconcile/,
        );
        if (failure === "hold") {
          while (!f.events().includes("tools/call"))
            await delay(20, undefined, { signal: deadline });
          abort.abort();
        }
        await pending;
        const unknown = f.db.unknown(f.parent.id);
        assert.equal(unknown.length, 1);
        assert.equal(unknown[0].status, "unknown");
        const { operationId } = unknown[0];
        if (broker === f.child)
          assert.deepEqual(
            f.child.db.unknown(f.child.id).map((op) => op.operationId),
            [operationId],
          );
        const count = () => f.events().filter((x) => x === "tools/call").length;
        assert.equal(count(), 1);
        await f.close();
        await promisify(execFile)(
          process.execPath,
          [
            join(import.meta.dirname, "mcp49-client.js"),
            f.root,
            f.home,
            f.parent.id,
            operationId,
            kind === "stdio" ? "connect" : "auth",
          ],
          {
            windowsHide: true,
            timeout: 60000,
            env: { ...process.env, [f.key]: "fixture-restarted" },
          },
        );
        if (kind !== "stdio")
          assert.deepEqual(
            [...f.authenticated],
            ["Bearer fixture-initial", "Bearer fixture-restarted"],
          );
        assert.equal(count(), 1);
      },
    );
  }
}
