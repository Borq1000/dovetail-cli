import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { Mcp } from "../src/mcp/index.js";
import { run } from "../src/runner.js";
import { denialKey } from "../src/security/denials.js";

const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const sound = Buffer.from(
  "524946462600000057415645666d74201000000001000100401f0000401f00000100080064617461020000008080",
  "hex",
);
const signal = () => AbortSignal.timeout(15000);
async function fixture(t: TestContext, kind = "normal") {
  const home = mkdtempSync(join(tmpdir(), "dovetail-contract-"));
  let calls = 0;
  const received: unknown[] = [];
  let schemaChanged = false;
  const methods: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") return res.writeHead(405).end();
    let body = "";
    for await (const b of req) body += b;
    const { method, id, params } = JSON.parse(body);
    methods.push(method);
    const respond = (result: unknown) =>
      kind === "sse"
        ? res
            .writeHead(200, { "Content-Type": "text/event-stream" })
            .end(
              "event: message\ndata: " +
                JSON.stringify({ jsonrpc: "2.0", id, result }) +
                "\n\n",
            )
        : res
            .writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    if (kind === "modern") {
      assert.equal(req.headers["mcp-protocol-version"], "2026-07-28");
      assert.equal(req.headers["mcp-method"], method);
      assert.equal(
        params._meta["io.modelcontextprotocol/protocolVersion"],
        "2026-07-28",
      );
      if (method === "tools/call")
        assert.equal(req.headers["mcp-name"], "observe");
    }
    if (id === undefined) return res.writeHead(202).end();
    if (method === "initialize")
      return respond({
        protocolVersion: params.protocolVersion,
        serverInfo: { name: "fixture", version: "1" },
        capabilities:
          kind === "resources" ? { resources: {}, prompts: {} } : { tools: {} },
      });
    if (method === "tools/list")
      return respond({
        tools: (kind === "browser"
          ? [
              "take_screenshot",
              "evaluate_script",
              "list_pages",
              "navigate_page",
            ]
          : ["observe"]
        ).map((name) => ({
          name,
          inputSchema: {
            type: "object",
            properties: {
              text: schemaChanged ? { type: "number" } : { type: "string" },
            },
            required: ["text"],
          },
        })),
      });
    if (method === "tools/call") {
      calls++;
      received.push(params.arguments);
      if (kind === "media")
        return respond({
          content: [
            {
              type: "image",
              mimeType: "image/png",
              data: pixel.toString("base64"),
            },
            {
              type: "audio",
              mimeType: "audio/wav",
              data: sound.toString("base64"),
            },
            {
              type: "resource_link",
              uri: "https://example.test/a?token=forbidden",
              name: "asset",
            },
            {
              type: "resource_link",
              uri: "data:audio/wav;base64," + sound.toString("base64"),
              name: "direct",
            },
          ],
          structuredContent: {
            value: 42,
            password: "forbidden",
            attachments: [
              {
                type: "image",
                mimeType: "image/png",
                data: pixel.toString("base64"),
              },
              {
                type: "audio",
                mimeType: "audio/wav",
                data: sound.toString("base64"),
              },
            ],
            ordinary: { type: "row", data: "ok" },
          },
        });
      if (kind === "lost") return res.destroy();
      if (kind === "failed") return respond({ isError: true, content: [] });
      return respond({
        content: [
          { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
          {
            type: "text",
            text: "Cookie: PRIVATE\nhttps://local/?token=PRIVATE",
          },
        ],
        structuredContent: { value: 42, password: "PRIVATE" },
      });
    }
    if (method === "resources/list")
      return respond({
        resources: [{ uri: "fixture://example", name: "example" }],
      });
    if (method === "resources/read")
      return respond({
        contents: [{ uri: "fixture://example", text: "resource text" }],
      });
    if (method === "prompts/list")
      return respond({ prompts: [{ name: "example" }] });
    if (method === "prompts/get")
      return respond({
        messages: [
          { role: "user", content: { type: "text", text: "prompt text" } },
          {
            role: "user",
            content: {
              type: "image",
              mimeType: "image/png",
              data: pixel.toString("base64"),
            },
          },
        ],
      });
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url =
    "http://127.0.0.1:" + (server.address() as { port: number }).port + "/mcp";
  const mcp = new Mcp(home, async () => true);
  const configure = (options: object = {}) =>
    writeFileSync(
      join(home, "mcp.json"),
      JSON.stringify({ version: 1, servers: { lab: { url, ...options } } }),
    );
  configure(
    kind === "modern" || kind === "sse" ? { protocol: "2026-07-28" } : {},
  );
  const cmd = (arg: string) => mcp.command(arg, signal());
  const invoke = (args: Record<string, unknown>, name = "observe") =>
    mcp.call({ id: "c", name: "mcp_lab__" + name, arguments: args }, signal());
  t.after(async () => {
    await mcp.close();
    server.closeAllConnections();
    server.close();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    home,
    mcp,
    cmd,
    invoke,
    received,
    changeSchema() {
      schemaChanged = true;
    },
    methods,
    url,
    configure,
    count: () => calls,
  };
}
test("G04 G11 superseded approval during MCP rediscovery must prevent tools/call", async (t) => {
  const f = await fixture(t);
  const config = new Config(f.home, f.home);
  config.trust(true);
  const db = new Store(f.home, ":memory:");
  t.after(() => db.close());
  const broker = new Broker(
    config,
    db,
    db.create("lead").id,
    async () => true,
    "workspace",
  );
  await f.cmd("connect lab");
  broker.extension = f.mcp;
  const discoveries = () =>
    f.methods.filter((method) => method === "tools/list").length;
  assert.equal(discoveries(), 1);
  const name = "mcp_lab__observe";
  const command = broker
    .registry("build", false, () => discoveries() === 1)
    .find((r) => r.tool.name === name)!;
  let outcome;
  try {
    outcome = await command.handle(
      { name, id: "c", arguments: { text: "test" } },
      signal(),
      () => {},
    );
  } catch (error) {
    assert.match(
      String(error),
      /MCP operation failed or cancelled|Permission changed/,
    );
  }
  assert.equal(discoveries(), 2);
  assert.equal(f.count(), 0);
  assert(!outcome?.ok);
});
for (const kind of ["normal", "review", "lost", "failed", "revoked"]) {
  test(`G01 superseded MCP result (${kind}) closes only confirmed effects`, async (t) => {
    const f = await fixture(t, kind);
    const config = new Config(f.home, f.home);
    config.trust(true);
    const db = new Store(f.home, ":memory:");
    t.after(() => db.close());
    const b = new Broker(
      config,
      db,
      db.create("lead").id,
      async () => true,
      "workspace",
    );
    let reviewing = false;
    const client = new Mcp(
      f.home,
      async (msg) => {
        if (msg.includes("Release untrusted")) {
          reviewing = true;
          if (kind === "revoked") config.trust(false);
        }
        return true;
      },
      { reviewResults: true },
    );
    t.after(() => client.close());
    await client.command("connect lab", signal());
    b.extension = client;
    const call = b.execute(
      { id: "c", name: "mcp_lab__observe", arguments: { text: "test" } },
      "build",
      signal(),
      undefined,
      false,
      () => (kind === "review" || kind === "revoked" ? !reviewing : !f.count()),
    );
    if (kind === "normal" || kind === "review") {
      const result = await call;
      assert.equal(result.ok, true);
      assert.match(result.content, /withheld due to newer instructions/);
      assert.deepEqual(db.unknown(b.id), []);
    } else {
      await assert.rejects(call, /Reconcile/);
      assert.equal(db.unknown(b.id).length, 1);
    }
    assert.equal(f.count(), 1);
    assert.equal(reviewing, kind === "review" || kind === "revoked");
    assert.doesNotMatch(
      JSON.stringify(db.events(b.id)),
      /structuredContent|binaryWithheld/,
    );
  });
}

test("G11 MCP typed results, local validation and secret boundary", async (t) => {
  const f = await fixture(t);
  await f.cmd("connect lab");
  await assert.rejects(f.invoke({}), /Invalid MCP arguments/);
  assert.equal(f.count(), 0);
  assert.equal(f.mcp.tools.length, 1);
  const result = await f.invoke({ text: "hello" });
  assert.equal(JSON.parse(result).structuredContent.value, 42);
  assert.match(result, /image\/png/);
  assert.doesNotMatch(result, /PRIVATE|aW1hZ2U/);
  assert.equal(f.count(), 1);
});
test("MCP resources and prompts without tools", async (t) => {
  const f = await fixture(t, "resources");
  await f.cmd("connect lab");
  assert(!f.methods.includes("tools/list"));
  assert.match(await f.cmd("resources lab"), /fixture:\/\/example/);
  assert.match(await f.cmd("read lab fixture://example"), /resource text/);
  assert.match(await f.cmd("prompts lab"), /example/);
  const prompt = await f.cmd("prompt lab example");
  assert.match(prompt, /prompt text/);
  assert.ok(!prompt.includes(pixel.toString("base64")));
  assert.equal(JSON.parse(prompt).messages[1].content.binaryWithheld, true);
});
test("MCP lifecycle, disabled state, agent allowlist and mutation", async (t) => {
  const f = await fixture(t);
  await f.cmd("connect lab");
  assert.match(await f.cmd("doctor lab"), /connected/);
  await f.cmd("disable lab");
  assert.equal(f.mcp.tools.length, 0);
  await assert.rejects(f.cmd("connect lab"), /disabled/);
  await f.cmd("enable lab");
  await f.cmd("restart lab");
  await f.cmd("remove lab");
  assert.equal(f.mcp.tools.length, 0);
  await f.cmd("add lab " + JSON.stringify({ url: f.url, allowTools: [] }));
  await f.cmd("connect lab");
  assert.equal(f.mcp.tools.length, 0);
  await f.cmd(
    "edit lab " + JSON.stringify({ url: f.url, allowTools: ["observe"] }),
  );
  await f.cmd("connect lab");
  assert.equal(f.mcp.tools.length, 1);
  f.configure({ disabled: true });
  await assert.rejects(f.invoke({ text: "hi" }), /changed/);
  assert.equal(f.count(), 0);
});
test("G11 unknown browser RPC endpoint cannot return raw page content or write to a path", async (t) => {
  const f = await fixture(t, "browser");
  await assert.rejects(f.cmd("connect lab"), /browser/i);
  assert.equal(f.mcp.tools.length, 0);
  await assert.rejects(
    f.invoke({ filePath: join(f.home, "foo.png") }, "take_screenshot"),
  );
  assert.equal(f.count(), 0);
  assert.equal(existsSync(join(f.home, "foo.png")), false);
});
test("modern MCP HTTP contract without initialization", async (t) => {
  const f = await fixture(t, "modern");
  await f.cmd("connect lab");
  await f.invoke({ text: "hello" });
  assert.deepEqual(f.methods, ["tools/list", "tools/list", "tools/call"]);
});

test(
  "live local Chrome measurement relay, no raw page release, local-only screenshot, viewport, fresh verification",
  { skip: !process.env.DOVETAIL_CHROME_MCP },
  async (t) => {
    const f = await fixture(t);
    let fixed = false,
      forbidden = 0;
    const app = createServer((req, res) => {
      if (req.url !== "/") forbidden++;
      assert.equal(req.headers.cookie, undefined);
      res
        .writeHead(200, {
          "content-type": "text/html",
          "set-cookie": "F=PRIVATE; HttpOnly",
        })
        .end(
          "<!doctype html><style>body{margin:0}main{width:" +
            (fixed ? "100%" : "850px") +
            '}</style><main>PRIVATE <input><button onclick="this.remove()">Do it</button></main><script>fetch("/hidden?token=PRIVATE").catch(()=>{});' +
            (fixed ? "" : 'console.error("PRIVATE")') +
            "</script>",
        );
    });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    t.after(() => {
      app.closeAllConnections();
      app.close();
    });
    const browser =
      "http://127.0.0.1:" + (app.address() as { port: number }).port;
    await f.cmd("add page " + JSON.stringify({ browser }));
    await f.cmd("connect page");
    const inspect = async (width: number) => {
      const raw = await f.mcp.call(
        {
          id: "i",
          name: "mcp_page__inspect",
          arguments: {
            width,
            height: 720,
            screenshot: true,
            actions: [
              { role: "textbox", index: 0, text: "sample" },
              { role: "button", index: 0 },
            ],
          },
        },
        AbortSignal.timeout(45000),
      );
      assert.doesNotMatch(raw, /PRIVATE|sample|iVBOR/);
      const x = JSON.parse(raw);
      assert.equal(x.width, width);
      assert.equal(x.height, 720);
      assert.equal(x.roles.buttons, 0);
      assert(x.blocked > 0);
      assert.equal(x.requests, 1);
      return x;
    };
    const before = await inspect(375);
    assert(before.overflow);
    assert(before.consoleErrors);
    assert(existsSync(await f.cmd("screenshot page " + before.screenshotId)));
    fixed = true;
    for (const width of [375, 768, 1440])
      assert.equal((await inspect(width)).overflow, false);
    assert.equal(forbidden, 0);
  },
);
test("MCP rechecks current trust at RPC boundary and before returning an external result", async (t) => {
  const f = await fixture(t);
  let trust = true,
    reviews = 0;
  const client = new Mcp(
    f.home,
    async (text) => {
      if (text.includes("Release untrusted")) {
        reviews++;
        trust = false;
      }
      return true;
    },
    {
      guard: () => {
        if (!trust) throw Error("revoked");
      },
      reviewResults: true,
    },
  );
  t.after(() => client.close());
  await client.command("connect lab", signal());
  const invoke = () =>
    client.call(
      { name: "mcp_lab__observe", id: "1", arguments: { text: "hello" } },
      signal(),
    );
  trust = false;
  await assert.rejects(invoke());
  assert.equal(f.count(), 0);
  trust = true;
  await client.command("connect lab", signal());
  await assert.rejects(invoke());
  assert.equal(f.count(), 1);
  assert.equal(reviews, 1);
});

test("F118 MCP exact argument variants intersect the tool list and cannot be changed during discovery", async (t) => {
  const f = await fixture(t);
  const args = { text: "ok", filters: [true, null, 3, { count: 2 }] };
  const allowArguments = { observe: [args, { text: "other" }] };
  f.configure({ allowArguments, allowTools: ["observe"] });
  await f.cmd("connect lab");
  assert.doesNotMatch(await f.cmd("status lab"), /filters/);
  const previous = f.methods.length;
  for (const other of [
    { text: "ok" },
    { ...args, unexpected: 0 },
    { ...args, filters: [true, null, 3, { count: "2" }] },
    { ...args, filters: [null, true, 3, { count: 2 }] },
  ])
    await assert.rejects(f.invoke(other), /outside allowed scope/);
  await assert.rejects(f.invoke(args, "hidden"), /unavailable/);
  assert.equal(f.methods.length, previous);
  const request = structuredClone({ filters: args.filters, text: "ok" });
  const pending = f.invoke(request);
  request.filters.pop();
  await pending;
  await f.invoke({ text: "other" });
  assert.deepEqual(f.received, [args, { text: "other" }]);
  f.changeSchema();
  await assert.rejects(f.invoke(args), /changed/);
  assert.equal(f.count(), 2);
  assert.deepEqual(f.mcp.tools, []);
});

test("F118 missing, empty and malformed MCP argument grants fail closed", async (t) => {
  const f = await fixture(t);
  for (const options of [
    { allowArguments: {} },
    { allowArguments: { observe: [] } },
    { allowArguments: { observe: [{ text: "ok" }] }, allowTools: [] },
  ]) {
    f.configure(options);
    await f.cmd("connect lab");
    assert.deepEqual(f.mcp.tools, []);
    await assert.rejects(f.invoke({ text: "ok" }), /unavailable/);
  }
  for (const allowArguments of [
    null,
    [],
    { observe: {} },
    { observe: [null] },
    { observe: [[]] },
    { observe: [{ nested: { password: "example" } }] },
    { observe: [{ text: "Bearer example" }] },
  ])
    await assert.rejects(
      f.cmd("edit lab " + JSON.stringify({ url: f.url, allowArguments })),
    );
  await assert.rejects(
    f.cmd(
      'edit lab {"url":"' +
        f.url +
        '","allowArguments":{"observe":[{"count":1e999}]}}',
    ),
    /numeric argument/,
  );
  assert.equal(f.count(), 0);
});

test("F118 MCP rechecks argument policy while a returned result is being reviewed", async (t) => {
  const f = await fixture(t);
  f.configure({ allowArguments: { observe: [{ text: "ok" }] } });
  const client = new Mcp(
    f.home,
    async (text) => {
      if (text.startsWith("Release untrusted"))
        f.configure({ allowArguments: {} });
      return true;
    },
    { reviewResults: true },
  );
  t.after(() => client.close());
  await client.command("connect lab", signal());
  const request = {
    name: "mcp_lab__observe",
    id: "c",
    arguments: { text: "ok" },
  };
  await assert.rejects(client.call(request, signal()), /changed/);
  await assert.rejects(client.call(request, signal()), /unavailable/);
  assert.equal(f.count(), 1);
});

test("modern SSE and indirect protected arguments", async (t) => {
  const f = await fixture(t, "sse");
  await f.cmd("connect lab");
  await assert.rejects(
    f.invoke({ text: "hello", nested: [{ filePath: "output.png" }] }),
    /protected/,
  );
  assert.equal(f.count(), 0);
  assert.match(await f.invoke({ text: "hello" }), /structuredContent/);
  assert.equal(f.count(), 1);
});
test("F117 removing a legacy override requires fresh consent even for identical global settings", async (t) => {
  const f = await fixture(t);
  const project = "legacy";
  const key = createHash("sha256").update(project).digest("hex");
  writeFileSync(
    join(f.home, "mcp-" + key + ".json"),
    JSON.stringify({ version: 1, servers: { lab: { url: f.url } } }),
  );
  const client = new Mcp(f.home, async () => true, { project });
  const editor = new Mcp(f.home, async () => false, { project });
  t.after(async () => {
    await Promise.all([client.close(), editor.close()]);
  });
  await client.command("--project connect lab", signal());
  assert.equal(client.tools.length, 1);
  await editor.command("--project remove lab", signal());
  assert.deepEqual(client.tools, []);
  const status = JSON.parse(await client.command("status lab", signal()));
  assert.equal(status[0].scope, "global");
  assert.equal(status[0].status, "reconnect required");
  await client.command("connect lab", signal());
  assert.equal(client.tools.length, 1);
});

for (const stage of ["dispatch", "release"]) {
  test(
    "F117–F119 transient project override revokes inherited approval at " +
      stage,
    async (t) => {
      const f = await fixture(t);
      const approve = async () => true;
      const project = "project-a";
      const editor = new Mcp(f.home, approve, { project });
      const change = async (id: string) => {
        await editor.command(
          "--project add " +
            id +
            " " +
            JSON.stringify({ url: f.url, agents: [] }),
          signal(),
        );
        await editor.command("--project remove " + id, signal());
      };
      const scope = {
        project,
        agent: "qa",
        servers: ["lab"],
        reviewResults: true,
      };
      let revoked = false;
      const agent = new Mcp(
        f.home,
        async (msg) => {
          if (
            !revoked &&
            stage === "release" &&
            msg.startsWith("Release untrusted")
          ) {
            await change("lab");
            revoked = true;
          }
          return true;
        },
        scope,
      );
      const sibling = new Mcp(f.home, approve, {
        ...scope,
        project: "project-b",
      });
      t.after(async () => {
        await Promise.all([agent.close(), sibling.close(), editor.close()]);
      });
      f.configure({ agents: ["qa"] });
      const request = {
        id: "c",
        name: "mcp_lab__observe",
        arguments: { text: "hello" },
      };
      const connect = (client: Mcp) => client.command("connect lab", signal());
      await connect(agent);
      await connect(sibling);
      const original = agent.tools[0];
      assert.equal(original.name, request.name);
      await change("other");
      assert.equal(agent.tools[0], original);
      // Both writes finish between authorization checks. The effective URL,
      // schema, role and global registration are identical to the originals.
      if (stage === "dispatch") await change("lab");
      const before = f.methods.length;
      await assert.rejects(agent.call(request, signal()), /MCP changed/);
      assert.equal(revoked, stage === "release");
      assert.deepEqual(
        f.methods.slice(before),
        stage === "release" ? ["tools/list", "tools/call"] : [],
      );
      assert.deepEqual(agent.tools, []);
      assert.match(await sibling.call(request, signal()), /structuredContent/);
      await connect(agent);
      assert.notEqual(agent.tools[0], original);
      assert.match(await agent.call(request, signal()), /structuredContent/);
      assert.equal(f.count(), stage === "release" ? 3 : 2);
    },
  );
}

test("MCP project override, agent allowlist, explicit tool scope, consent to release", async (t) => {
  const f = await fixture(t);
  const scope = {
    project: "example",
    agent: "qa",
    servers: ["lab"],
    reviewResults: true,
  };
  const mcp = new Mcp(
    f.home,
    async (text) => !text.includes("Release untrusted"),
    scope,
  );
  const main = new Mcp(f.home, async () => true, { project: "example" });
  const child = new Mcp(f.home, async () => true, { ...scope, servers: [] });
  t.after(async () => {
    await Promise.all([mcp.close(), main.close(), child.close()]);
  });
  const cfg = { url: f.url, allowTools: ["observe"], agents: ["qa"] };
  await mcp.command("--project add lab " + JSON.stringify(cfg), signal());
  await assert.rejects(main.command("connect lab", signal()), /this agent/);
  await assert.rejects(
    child.command("connect lab", signal()),
    /outside agent scope/,
  );
  await mcp.command("connect lab", signal());
  assert.equal(mcp.tools.length, 1);
  const result = await mcp.call(
    { id: "c", name: "mcp_lab__observe", arguments: { text: "hello" } },
    signal(),
  );
  assert.match(result, /withheld/);
  assert.doesNotMatch(result, /PRIVATE|value|42/);
  await f.cmd("connect lab"); // no project override
  assert.equal(f.mcp.tools.length, 1);
});

import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { Broker } from "../src/broker.js";
import { attachServers } from "../src/runtime/worker-mcp.js";
import { Team } from "../src/runtime/team.js";
test("F118 reconnect during schema transmission consent blocks the old model packet", async (t) => {
  const f = await fixture(t);
  const config = new Config(f.home, f.home);
  config.trust(true);
  const db = new Store(f.home, ":memory:");
  t.after(() => db.close());
  await f.cmd("connect lab");
  let approvals = 0;
  const broker = new Broker(
    config,
    db,
    db.create("lead", "build").id,
    async (text) => {
      assert.match(text, /MCP schemas:.*mcp_lab__observe/);
      await f.cmd("reconnect lab");
      approvals++;
      return true;
    },
    "workspace",
  );
  broker.extension = f.mcp;
  const result = await run({
    broker,
    profileId: "lead",
    profile: {
      provider: "custom",
      protocol: "chat-completions",
      model: "lead",
      baseURL: f.url,
      capabilities: {
        tools: "yes",
        streaming: "no",
        contextTokens: 65536,
        maxOutputTokens: 1024,
      },
    },
    mode: "build",
    task: "check",
    context: "",
    limits: { maxSteps: 2, maxActions: 1, timeoutMs: 15000 },
    signal: signal(),
    emit: () => {},
  });
  assert.equal(approvals, 1, result.next);
  assert.match(result.next, /registration changed before model dispatch/);
  assert.equal(db.charges(broker.id).length, 0);
  assert.equal(f.methods.filter((method) => method === "initialize").length, 2);
  assert.equal(f.count(), 0);
});

for (const stage of ["journal", "queue", "result"]) {
  test(`F070 project refusal at the delegated MCP ${stage} boundary preserves dispatch evidence`, async (t) => {
    const f = await fixture(t);
    const dir = (label: string) => mkdtempSync(join(f.home, label));
    const config = new Config(f.home, dir("project-"));
    config.trust(true);
    const child = new Config(dir("state-"), dir("tree-"));
    config.bindChild(child);
    const nested = new Config(dir("nested-"), dir("copy-"));
    nested.inheritConfiguration(child);
    const broker = (cfg: Config) => {
      const db = new Store(cfg.root, ":memory:");
      t.after(() => db.close());
      return new Broker(
        cfg,
        db,
        db.create("qa").id,
        async () => false,
        "workspace",
      );
    };
    const parent = broker(config);
    const worker = broker(nested);
    const name = "mcp_lab__observe";
    const call = { id: "worker", name, arguments: { text: "private" } };
    await f.cmd("connect lab");
    parent.extension = f.mcp;
    parent.approveExtension = async (_m, _s, _r, _e, deny) => {
      deny!();
      return false;
    };
    let rule: string | undefined;
    async function refuse() {
      const result = await parent.execute(
        { ...call, id: "peer" },
        "build",
        signal(),
      );
      assert(result.denied && result.projectDenial);
      rule = result.projectDenial;
    }
    const decisions: string[] = [];
    const close = await attachServers(
      parent,
      worker,
      {
        name: "author",
        description: "author",
        role: "author",
        mode: "build",
        instructions: "edit",
        tools: [name],
        mcp: ["lab"],
      },
      "bravo",
      signal(),
      async (_, action) => {
        decisions.push(action);
        if (stage === "result" && action === "MCP result") await refuse();
        return true;
      },
      () => {},
      async (run) => {
        if (stage === "queue") await refuse();
        return run();
      },
    );
    t.after(close);
    if (stage === "journal") {
      // Inject a peer write between journal creation and the parent queue.
      const peer = new Config(config.home, config.root);
      const begin = worker.db.begin.bind(worker.db);
      worker.db.begin = (...args) => {
        begin(...args);
        rule = peer.denials.save(name, denialKey(call, peer.root, "other"));
      };
    }
    const result = await worker.execute(call, "build", signal());
    assert(rule);
    const dispatched = stage === "result";
    assert.equal(f.count(), dispatched ? 1 : 0);
    assert.equal(result.ok, dispatched);
    const finished = (b: Broker) =>
      b.db
        .events(b.id)
        .filter((event) => event.type === "operation.finished")
        .map((event) => event.data.result);
    if (dispatched) {
      assert.match(result.content, /withheld.*Do not retry/);
      assert.doesNotMatch(result.content, /PRIVATE|structuredContent/);
      assert.deepEqual(finished(parent), [{ content: result.content }]);
      assert.deepEqual(finished(worker), [{ ok: true, content: result.content }]);
    } else {
      assert.equal(result.projectDenial, rule);
      assert.deepEqual(finished(parent), []);
      const receipts = finished(worker);
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0].dispatched, false);
    }
    for (const b of [parent, worker]) assert.deepEqual(b.db.unknown(b.id), []);
    assert.equal(
      (await worker.execute(call, "build", signal())).projectDenial,
      rule,
    );
    assert.equal(decisions.filter((action) => action === "MCP call").length, 1);
    assert.equal(f.count(), dispatched ? 1 : 0);
  });
}

for (const stage of ["queue", "journal", "lost"])
  test(
    stage === "lost"
      ? "F043 a lost reply after worker dispatch still leaves both journals open"
      : `F043 a worker call cannot inherit a change from ask to workspace at the parent ${stage}`,
    (t) => checkWorkerDispatch(t, stage),
  );

for (const stage of ["auto", "accept-edits"])
  test((stage === "auto" ? "F045" : "F044") +
    " queued MCP call cannot survive a parent permission round trip through " + stage,
    t => checkWorkerDispatch(t, stage));

async function checkWorkerDispatch(t: TestContext, stage: string) {
  const f = await fixture(t, stage === "lost" ? "lost" : "normal");
  const owner = new Config(f.home, mkdtempSync(join(f.home, "project-")));
  owner.trust(true);
  const copy = new Config(
    mkdtempSync(join(f.home, "state-")),
    mkdtempSync(join(f.home, "tree-")),
  );
  owner.bindChild(copy);
  const broker = (config: Config) => {
    const db = new Store(config.root, ":memory:");
    t.after(() => db.close());
    const id = db.create("qa", "build").id;
    return new Broker(config, db, id, async () => false, "ask");
  };
  const parent = broker(owner);
  const worker = broker(copy);
  const name = "mcp_lab__observe";
  const decisions: string[] = [];
  const attach = () => attachServers(
    parent,
    worker,
    {
      name: "author",
      description: "author",
      role: "author",
      mode: "build",
      instructions: "edit",
      tools: [name],
      mcp: ["lab"],
    },
    "bravo",
    signal(),
    async (_, action) => {
      decisions.push(action);
      return true;
    },
    () => {},
    async (run) => {
      // Consent is already in the worker journal, but another worker still
      // owns the parent queue. Changing either policy invalidates the call.
      if (stage === "queue") parent.permission = "workspace";
      if (stage === "auto" || stage === "accept-edits") {
        parent.permission = stage;
        parent.permission = "ask";
      }
      return run();
    },
  );
  worker.permission = "workspace";
  await assert.rejects(attach, /Delegated server access disabled/);
  assert.deepEqual(f.methods, []);
  worker.permission = "ask";
  t.after(await attach());
  if (stage === "journal") {
    const begin = parent.db.begin.bind(parent.db);
    parent.db.begin = (...args) => {
      begin(...args);
      parent.permission = "workspace";
    };
  }
  await assert.rejects(
    worker.execute({ name, id: "c", arguments: { text: "test" } }, "build", signal()),
    stage === "lost" ? /reconcile/i : /Delegation revoked/,
  );
  assert.deepEqual(decisions, ["MCP setup", "MCP setup", "MCP call"]);
  if (stage === "lost") {
    assert.equal(f.count(), 1);
    for (const b of [worker, parent]) {
      assert.equal(b.db.outstanding().length, 1);
      assert.ok(!b.db.events(b.id).some(e => e.type === "operation.finished"));
    }
    return;
  }
  assert.equal(f.count(), 0);
  assert.deepEqual(parent.db.outstanding(), []);
  assert.deepEqual(worker.db.outstanding(), []);
  for (const b of [worker, parent]) {
    const receipt = b.db.events(b.id).find(e => e.type === "operation.finished");
    if (b === parent && stage !== "journal") assert.equal(receipt, undefined);
    else assert.equal(receipt?.data.result.dispatched, false);
  }
}

test("N06 mail superseding an approved worker in the MCP queue leaves no unknown effect", async (t) => {
  const f = await fixture(t);
  const config = new Config(f.home, f.home);
  config.trust(true);
  const broker = (name: string) => {
    const db = new Store(f.home, ":memory:");
    t.after(() => db.close());
    return new Broker(
      config,
      db,
      db.create(name).id,
      async () => false,
      "workspace",
    );
  };
  const parent = broker("lead");
  const child = broker("worker");
  const team = new Team(parent.db, parent.id);
  const channel = team.start("bravo", "worker", "author", "task", signal());
  const name = "mcp_lab__observe";
  const decisions: string[] = [];
  const close = await attachServers(
    parent,
    child,
    {
      name: "author",
      description: "author",
      role: "author",
      mode: "build",
      instructions: "edit",
      tools: [name],
      mcp: ["lab"],
    },
    "bravo",
    channel.signal,
    async (_, action) => {
      decisions.push(action);
      return true;
    },
    () => {},
    async (run) => {
      // Another worker owns the queue until after this instruction arrives.
      team.send("bravo", "change direction", "user", "new-direction");
      return run();
    },
  );
  t.after(close);
  const call = child
    .registry("build", false, () => !channel.pending())
    .find((r) => r.tool.name === name)!;
  await assert.rejects(
    call.handle(
      { name, id: "c", arguments: { text: "obsolete" } },
      channel.signal,
      () => {},
    ),
    /superseded/,
  );
  assert.deepEqual(decisions, ["MCP setup", "MCP setup", "MCP call"]);
  assert.equal(f.count(), 0);
  assert.deepEqual(parent.db.unknown(parent.id), []);
  assert.deepEqual(child.db.unknown(child.id), []);
  const finished = child.db
    .events(child.id)
    .find((e) => e.type === "operation.finished");
  assert.equal(finished?.data.result.dispatched, false);
  assert.equal(channel.take(), "change direction");
  channel.dispatch();
  channel.settle(true);
  assert.equal(team.inbox().length, 0);
});
test("MCP delegation requires both agent and tool scope, logs parent effect, and revokes before dispatch", async (t) => {
  const f = await fixture(t);
  const c = new Config(f.home, f.home);
  c.trust(true);
  const db = new Store(f.home, ":memory:");
  t.after(() => db.close());
  const parent = new Broker(
    c,
    db,
    db.create("lead").id,
    async () => false,
    "workspace",
  );
  const isolated = new Store(f.home, ":memory:");
  t.after(() => isolated.close());
  const child = new Broker(
    c,
    isolated,
    isolated.create("worker").id,
    async () => false,
    "workspace",
  );
  const ask: string[] = [];
  const attach = (name = "author") =>
    attachServers(
      parent,
      child,
      {
        name,
        description: "author",
        role: "author",
        mode: "build",
        instructions: "edit",
        tools: ["mcp_lab__observe"],
        mcp: ["lab"],
      },
      "a1",
      signal(),
      async (msg) => {
        ask.push(msg);
        return true;
      },
      () => {
        if (!c.trusted) throw Error("revoked");
      },
    );
  f.configure({ agents: ["main"] });
  await assert.rejects(attach("main"), /reserved/);
  assert.equal(ask.length, 0);
  assert.equal(f.methods.length, 0);
  f.configure({ agents: ["other"] });
  await assert.rejects(attach);
  f.configure({ agents: ["author"] });
  const close = await attach();
  try {
    const req = {
      name: "mcp_lab__observe",
      id: "a",
      arguments: { text: "test" },
    };
    await assert.rejects(
      child.execute({ ...req, arguments: {} }, "build", signal()),
      /Invalid MCP arguments/,
    );
    assert.equal(f.count(), 0);
    for (const broker of [parent, child]) {
      assert.deepEqual(broker.db.unknown(broker.id), []);
      assert.ok(
        broker.db
          .events(broker.id)
          .some(
            (e) =>
              e.type === "operation.finished" &&
              e.data.result.dispatched === false,
          ),
      );
    }
    assert.equal((await child.execute(req, "build", signal())).ok, true);
    assert.ok(ask.every((msg) => msg.startsWith("a1 (author)")));
    assert.ok(ask.some((msg) => msg.includes("external side effects")));
    assert.equal(f.count(), 1);
    assert.ok(
      db
        .events(parent.id)
        .some((e) => JSON.stringify(e.data).includes("mcp_lab__observe")),
    );
    assert.equal(await child.approve("host"), false);
    c.trust(false);
    await assert.rejects(() => child.extension!.call(req, signal()));
    assert.equal(f.count(), 1);
  } finally {
    await close();
  }
  assert.equal(child.extension, undefined);
});

test("F113 doctor probes approved links, detects drift and refuses to auto-connect", async (t) => {
  const f = await fixture(t);
  assert.match(await f.cmd("doctor lab"), /no RPC/);
  assert.equal(f.methods.length, 0);
  await f.cmd("connect lab");
  const n = f.methods.length;
  assert.match(await f.cmd("doctor lab"), /tools\/list verified/);
  assert.deepEqual(f.methods.slice(n), ["tools/list"]);
  f.configure({ disabled: true });
  assert.match(await f.cmd("doctor lab"), /configuration changed/);
  assert.equal(f.methods.length, n + 1);
  assert.equal(f.count(), 0);
  assert.equal(f.mcp.tools.length, 0);
});

test("F103 local review receives raw-byte digests, safe links and structured data without media payloads", async (t) => {
  const f = await fixture(t, "media");
  const attempts: string[] = [];
  let allow = false;
  const c = new Mcp(
    f.home,
    async (text) => {
      if (!text.includes("Release untrusted")) return true;
      attempts.push(text);
      return allow;
    },
    { reviewResults: true },
  );
  try {
    await c.command("connect lab", signal());
    const invoke = () =>
      c.call(
        {
          name: "mcp_lab__observe",
          id: "request",
          arguments: { text: "test" },
        },
        signal(),
      );
    const withheld = await invoke();
    assert.match(withheld, /withheld/);
    assert.doesNotMatch(withheld, /sha256|value|asset/);
    allow = true;
    const text = await invoke();
    assert.equal(attempts.length, 2);
    for (const result of [text, ...attempts]) {
      assert.ok(
        !result.includes(sound.toString("base64")) &&
          !result.includes(pixel.toString("base64")),
      );
      assert.doesNotMatch(result, /forbidden|data:audio/);
    }
    const { content, structuredContent } = JSON.parse(text);
    assert.equal(structuredContent.value, 42);
    assert.equal(structuredContent.ordinary.data, "ok");
    assert.deepEqual(structuredContent.attachments, content.slice(0, 2));
    for (const [index, bytes] of [pixel, sound].entries()) {
      assert.deepEqual(content[index], {
        type: index ? "audio" : "image",
        mimeType: index ? "audio/wav" : "image/png",
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        binaryWithheld: true,
      });
    }
    assert.equal(content[2].uri, "https://example.test/a[redacted]");
    assert.equal(content[3].uri, "[withheld]");
    assert.equal(f.count(), 2);
  } finally {
    await c.close();
  }
});
