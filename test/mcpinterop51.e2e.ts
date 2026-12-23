import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";

const version = "2026-07-28";
const uri = "fixture://lab/словарь";
const key = "canary-lab-421";
const cursor = "second + page==";
const methodName = "mcp_lab__lookup";
const valid = { ids: [3] };
type Packet = {
  messages: { role: string; content: string; tool_call_id?: string }[];
  tools: { function: { name: string; parameters: object } }[];
};

async function fixture(t: TestContext) {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-interop-")));
  const home = join(temp, "state"),
    cwd = join(temp, "project");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(cwd);
  const methods: string[] = [],
    calls: object[] = [],
    packets: Packet[] = [];
  const ids = new Set<string>();
  const state = {
    malformed: false,
    minimum: 1,
    response: "long",
    args: undefined as object | undefined,
  };

  // Independent HTTP peer. Validate requests on the wire, without the Dovetail
  // transport or the SDK. No initialize handler or protocol fallback.
  const server = createServer(async (req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    assert.equal(req.method, "POST");
    const json = (value: object) =>
      res
        .writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
        })
        .end(JSON.stringify(value));
    if (req.url === "/v1/chat/completions") {
      assert.equal(req.headers.authorization, undefined);
      const n = packets.push(body);
      const args = state.args;
      state.args = undefined;
      const message = args
        ? {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "request" + n,
                type: "function",
                function: { name: methodName, arguments: JSON.stringify(args) },
              },
            ],
          }
        : { role: "assistant", content: "lookup complete" };
      return json({
        choices: [
          { index: 0, message, finish_reason: args ? "tool_calls" : "stop" },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 10, total_tokens: 130 },
      });
    }
    const { id, method, params } = body;
    methods.push(method);
    assert.equal(req.url, "/mcp");
    assert.equal(body.jsonrpc, "2.0");
    assert.equal(typeof id, "string");
    assert.ok(id && !ids.has(id));
    ids.add(id);
    assert.equal(req.headers.authorization, "Bearer " + key);
    assert.equal(req.headers["content-type"], "application/json");
    assert.match(req.headers.accept!, /application\/json/);
    assert.match(req.headers.accept!, /text\/event-stream/);
    assert.equal(req.headers["mcp-protocol-version"], version);
    assert.equal(req.headers["mcp-method"], method);
    assert.equal(
      req.headers["mcp-name"],
      method === "resources/read"
        ? "=?base64?" + Buffer.from(uri).toString("base64") + "?="
        : params.name,
    );
    const { _meta, ...fields } = params;
    assert.deepEqual(_meta, {
      "io.modelcontextprotocol/protocolVersion": version,
      "io.modelcontextprotocol/clientInfo": {
        name: "dovetail-code",
        version: "1",
      },
      "io.modelcontextprotocol/clientCapabilities": {},
    });
    const rpc = (result: object) => json({ jsonrpc: "2.0", id, result });
    const sse = (result: object, prime = false) => {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
      });
      res.write(": hello\r\n\r\n");
      if (prime) res.write("id: 0\r\ndata:\r\n\r\n");
      res.write(
        'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":1,"progress":1}}\r\n\r\n',
      );
      const event = Buffer.from(
        "event: message\r\ndata: " +
          JSON.stringify({ jsonrpc: "2.0", id, result }) +
          "\r\n\r\n",
      );
      const cut = event.findIndex((byte) => byte > 127) + 1;
      res.write(event.subarray(0, cut));
      setImmediate(() => res.end(event.subarray(cut)));
    };
    switch (method) {
      case "tools/list":
        if (fields.cursor === undefined) {
          assert.deepEqual(fields, {});
          return rpc({
            tools: [{ name: "index", inputSchema: { type: "object" } }],
            nextCursor: cursor,
          });
        }
        assert.deepEqual(fields, { cursor });
        const catalogue = {
          tools: [
            {
              name: "lookup",
              description: "поиск",
              inputSchema: {
                type: "object",
                properties: {
                  ids: {
                    type: "array",
                    minItems: 1,
                    items: { type: "integer", minimum: state.minimum },
                  },
                },
                required: ["ids"],
                additionalProperties: false,
              },
            },
          ],
        };
        if (state.malformed)
          return json({ jsonrpc: "2.0", id, result: catalogue, error: null });
        return sse(catalogue);
      case "resources/list":
        assert.deepEqual(fields, {});
        return rpc({ resources: [{ name: "словарь", uri }] });
      case "resources/read":
        assert.deepEqual(fields, { uri });
        if (state.malformed)
          return res
            .writeHead(200, { "Content-Type": "application/json" })
            .end('{"unclosed":"UNTRUSTED_BLOCK');
        return sse({ contents: [{ uri, text: "страница" }] }, true);
      case "prompts/list":
        assert.deepEqual(fields, {});
        return sse({ prompts: [{ name: "report", description: "итоги" }] });
      case "prompts/get":
        assert.deepEqual(fields, {
          name: "report",
          arguments: { subject: "две  части" },
        });
        return rpc({
          messages: [
            { role: "user", content: { type: "text", text: "отчёт" } },
          ],
        });
      case "tools/call": {
        calls.push(fields);
        assert.deepEqual(fields, { name: "lookup", arguments: valid });
        if (state.response === "lost") return res.destroy();
        if (state.response === "401")
          return res
            .writeHead(401, { "Content-Type": "application/json" })
            .end('{"error":"UNTRUSTED_BLOCK"}');
        if (state.response === "envelope")
          return json({
            jsonrpc: "2.0",
            id: "unexpected",
            result: { content: [] },
          });
        if (state.response === "format")
          return res
            .writeHead(200, { "Content-Type": "text/html" })
            .end("UNTRUSTED_HTML");
        if (state.response === "block")
          return rpc({
            content: [{ type: "future", text: "UNTRUSTED_BLOCK" }],
          });
        const text =
          state.response === "long"
            ? "Привет! " + key + " " + "😀".repeat(9000) + "OMITTED_END"
            : "HIDDEN_RESULT " + key + " " + '"\\'.repeat(10000);
        const result = { content: [{ type: "text", text }] };
        return state.response === "long" ? sse(result) : rpc(result);
      }
      default:
        assert.fail(method);
    }
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const config = new Config(home, cwd);
  config.trust(true);
  config.save("local", {
    model: "local",
    provider: "custom",
    protocol: "chat-completions",
    baseURL: url + "/v1",
    capabilities: {
      tools: "yes",
      streaming: "no",
      contextTokens: 131072,
      maxOutputTokens: 1024,
    },
    tariff: { currency: "USD", input: 1, output: 1 },
  });
  const db = new Store(cwd, home);
  const { id } = db.create("local", "build");
  db.close();
  // Only TTY detection and raw mode are emulated. Exercise actual keystrokes,
  // confirmation UI, terminal decoder, commands, broker and model transport.
  const tty =
    "data:text/javascript," +
    encodeURIComponent(
      "process.stdin.isTTY = process.stdout.isTTY = true; process.stdin.setRawMode = () => {};",
    );
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const child = spawn(
    process.execPath,
    ["--import", tty, cli, "resume", id, "--plain", "--max-steps", "3"],
    {
      cwd,
      env: {
        HOME: home,
        DOVETAIL_HOME: home,
        LAB_KEY: key,
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
      },
      windowsHide: true,
      timeout: 45000,
    },
  );
  const closed = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    child.stdout.destroy();
    await closed;
    server.closeAllConnections();
    server.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  });
  const output = child.stdout.setEncoding("utf8")[Symbol.asyncIterator]();
  let errors = "";
  child.stderr.on("data", (chunk) => (errors += chunk));
  async function until(stop: (text: string) => boolean) {
    let text = "";
    while (!stop(text)) {
      const item = await output.next();
      assert.ok(!item.done, text.slice(-1500) + errors);
      text += item.value;
    }
    assert.ok(!text.includes(key));
    assert.doesNotMatch(text, /UNTRUSTED_HTML|UNTRUSTED_BLOCK/);
    return text;
  }
  async function enter(line?: string) {
    if (line) {
      child.stdin.write(line);
      await until((text) => text.endsWith(line));
      child.stdin.write("\r");
    }
    return until((text) => /\n[›?] $/.test(text));
  }
  async function command(line: string, release = true) {
    let text = await enter(line),
      transcript = text;
    for (let i = 0; text.endsWith("? "); i++) {
      assert.ok(i < 8, text.slice(-1200));
      text = await enter(
        !release && text.includes("Release untrusted MCP result") ? "n" : "y",
      );
      transcript += text;
    }
    return transcript;
  }
  async function finish() {
    child.stdin.write("/exit");
    await until((text) => text.endsWith("/exit"));
    child.stdin.end("\r");
    for await (const chunk of child.stdout) assert.ok(!chunk.includes(key));
    assert.equal((await closed)[0], 0, errors);
    assert.ok(!errors.includes(key));
    const reopened = new Store(cwd, home);
    try {
      return {
        events: reopened.events(id),
        unknown: reopened.unknown(id),
        history: reopened.export(id),
      };
    } finally {
      reopened.close();
    }
  }
  await enter();
  await command(
    "/mcp add lab " +
      JSON.stringify({
        url: url + "/mcp",
        bearerEnv: "LAB_KEY",
        protocol: version,
      }),
  );
  const connected = await command("/mcp connect lab");
  assert.match(connected, /mcp_lab__index/);
  assert.match(connected, /mcp_lab__lookup/);
  assert.deepEqual(methods, ["tools/list", "tools/list"]);
  return { methods, calls, state, packets, command, enter, finish };
}

test("F099 stateless HTTP CLI requests with JSON, UTF-8 SSE, progress and an empty stream priming event", async (t) => {
  const f = await fixture(t);
  assert.match(await f.command("/mcp resources lab"), /словарь/);
  assert.match(await f.command("/mcp prompts lab"), /итоги/);
  assert.match(
    await f.command('/mcp prompt lab report {"subject":"две  части"}'),
    /отчёт/,
  );
  assert.match(await f.command("/mcp read lab " + uri), /страница/);
  assert.deepEqual(f.methods, [
    "tools/list",
    "tools/list",
    "resources/list",
    "prompts/list",
    "prompts/get",
    "resources/read",
  ]);
  await f.finish();
});

test("F101 changed second page with compatible arguments requires new consent", async (t) => {
  const f = await fixture(t);
  f.state.args = { ids: [0] };
  await f.command("lookup invalid request");
  assert.ok(
    f.packets[1].messages.some((m) =>
      m.content?.includes("did not satisfy its argument schema"),
    ),
  );
  assert.deepEqual(f.methods, ["tools/list", "tools/list"]);
  f.state.minimum = 2;
  f.state.args = valid;
  assert.match(await f.command("lookup after drift"), /MCP changed/);
  assert.deepEqual(f.methods, [
    "tools/list",
    "tools/list",
    "tools/list",
    "tools/list",
  ]);
  assert.match(await f.command("/mcp status lab"), /disconnected.*reconnect/);
  await f.enter("/mcp reconnect lab");
  const second = await f.enter("y");
  assert.match(second, /Enable untrusted MCP tools.*\n.*"minimum":2/);
  await f.enter("n");
  assert.match(await f.command("/mcp status lab"), /disconnected/);
  assert.deepEqual(f.calls, []);
  assert.match(await f.command("/mcp connect lab"), /"minimum":2/);
  f.state.args = valid;
  await f.command("lookup approved");
  assert.deepEqual(f.calls, [{ name: "lookup", arguments: valid }]);
  for (const [packet, minimum] of [
    [f.packets[0], 1],
    [f.packets.at(-1)!, 2],
  ] as const) {
    const tools = packet.tools
      .map((t) => t.function)
      .filter((fn) => fn.name.startsWith("mcp_lab__"));
    assert.deepEqual(
      tools.map((t) => t.name),
      ["mcp_lab__index", methodName],
    );
    assert.deepEqual(tools[1].parameters, {
      type: "object",
      properties: {
        ids: {
          type: "array",
          minItems: 1,
          items: { type: "integer", minimum },
        },
      },
      required: ["ids"],
      additionalProperties: false,
    });
  }
  const { events, unknown } = await f.finish();
  assert.deepEqual(unknown, []);
  assert.deepEqual(
    events
      .filter((e) => e.type === "operation.finished")
      .map((e) => e.data.result.dispatched),
    [false, undefined],
  );
});

test("F099 F101 malformed catalogue blocks dispatch, survives diagnostics, recovers with consent", async (t) => {
  const f = await fixture(t);
  f.state.malformed = true;
  f.state.args = valid;
  await f.command("lookup with changed catalogue");
  assert.deepEqual(f.calls, [], "ambiguous catalogue permitted tools/call");
  const reason = /Unsupported MCP response \(JSON-RPC\).*\/mcp reconnect lab/;
  const status = await f.command("/mcp status lab");
  assert.match(status, reason);
  assert.doesNotMatch(status, /Reconcile/);
  assert.match(await f.command("/mcp reconnect lab"), reason);
  assert.match(await f.command("/mcp doctor lab"), reason);
  f.state.malformed = false;
  await f.command("/mcp reconnect lab");
  f.state.malformed = true;
  assert.match(await f.command("/mcp doctor lab"), reason);
  assert.match(await f.command("/mcp status lab"), /disconnected/);
  assert.deepEqual(f.calls, []);
  f.state.malformed = false;
  assert.match(
    await f.command("/mcp reconnect lab"),
    /Enable untrusted MCP tools/,
  );
  f.state.args = valid;
  await f.command("lookup after repair");
  assert.equal(f.calls.length, 1);
  const { events, unknown } = await f.finish();
  assert.deepEqual(unknown, []);
  const receipts = events
    .filter((e) => e.type === "operation.finished")
    .map((e) => e.data.result);
  assert.equal(receipts[0].dispatched, false);
  assert.match(receipts[0].error, reason);
  assert.equal(receipts[1].ok, true);
});

test("F102 reviewed and withheld long results reach the model and journal only as approved", async (t) => {
  const f = await fixture(t);
  f.state.args = valid;
  const released = await f.command("lookup long text");
  assert.match(
    released,
    /Release untrusted MCP result.*\n.*Привет! \[secret\]/,
  );
  f.state.response = "hidden";
  f.state.args = valid;
  const withheld = await f.command("lookup sensitive text", false);
  assert.match(withheld, /Release untrusted MCP result.*\n.*HIDDEN_RESULT/);
  assert.match(withheld, /Result withheld by user/);
  assert.equal(f.calls.length, 2);
  const { events, unknown, history } = await f.finish();
  assert.deepEqual(unknown, []);
  const rows = events
    .filter((e) => e.type === "operation.finished")
    .map((e) => e.data.result.content);
  assert.equal(rows.length, 2);
  const preview = (transcript: string) => {
    const line = /Release untrusted MCP result.*\n([^\n]+)/.exec(
      transcript,
    )?.[1];
    assert.ok(line && line.length <= 16000);
    assert.equal(JSON.parse(line).truncated, true);
    return line;
  };
  assert.equal(preview(released), rows[0]);
  assert.match(preview(withheld), /HIDDEN_RESULT \[secret\]/);
  const parsed = JSON.parse(rows[0]);
  assert.match(parsed.preview, /Привет! \[secret\] 😀+/);
  assert.match(rows[1], /withheld by user/);
  assert.equal(f.packets.length, 4);
  for (const [i, step] of [1, 3].entries()) {
    const tool = f.packets[step].messages.find(
      (m) => m.tool_call_id === "request" + step,
    );
    assert.ok(tool);
    assert.deepEqual(JSON.parse(tool.content), {
      untrusted: true,
      ok: true,
      content: rows[i],
    });
  }
  const retained = JSON.stringify([history, events, f.packets]);
  assert.ok(!retained.includes(key));
  assert.doesNotMatch(retained, /OMITTED_END|HIDDEN_RESULT/);
  assert.ok(parsed.preview.isWellFormed(), "preview split a surrogate pair");
});

test("F099 manual reconciliation and reconnect do not repeat an ambiguous effect", async (t) => {
  const f = await fixture(t);
  f.state.malformed = true;
  assert.match(
    await f.command("/mcp read lab " + uri),
    /Unsupported MCP response \(JSON-RPC\).*\/mcp reconnect lab/,
  );
  assert.doesNotMatch(await f.command("/mcp status lab"), /Reconcile/);
  f.state.malformed = false;
  await f.command("/mcp reconnect lab");
  f.state.args = valid;
  f.state.response = "format";
  await f.command("lookup once");
  const status = await f.command("/mcp status lab");
  assert.match(status, /Content-Type.*Reconcile.*\/continue/);
  assert.deepEqual(f.calls, [{ name: "lookup", arguments: valid }]);
  const prompt = await f.enter("/continue");
  assert.match(prompt, /"status": "unknown"/);
  await f.enter("y");
  const note = "checked server log, lookup performed once";
  await f.enter(note);
  await f.command("/mcp reconnect lab");
  assert.match(await f.command("/mcp doctor lab"), /tools\/list verified/);
  const { events, unknown } = await f.finish();
  assert.deepEqual(unknown, []);
  const decisions = events.filter(
    (e) => e.type === "decision" && e.data.reconciliation === note,
  );
  assert.equal(decisions.length, 1);
  assert.ok(prompt.includes(decisions[0].data.operationId));
  assert.equal(f.calls.length, 1);
});

for (const mode of ["lost", "format", "block", "envelope", "401"])
  test(
    "F099 unknown effect after " + mode + " never retries or switches protocol",
    async (t) => {
      const f = await fixture(t);
      f.state.args = valid;
      f.state.response = mode;
      const result = await f.command("perform lookup");
      const status = await f.command("/mcp status lab");
      assert.match(status, /disconnected/);
      const prompt = await f.enter("/continue");
      assert.match(prompt, /"status": "unknown"/);
      await f.enter("n");
      const { events, unknown } = await f.finish();
      assert.equal(unknown.length, 1);
      assert.ok(prompt.includes(unknown[0].operationId));
      assert.equal(unknown[0].status, "unknown");
      assert.deepEqual(f.methods, [
        "tools/list",
        "tools/list",
        "tools/list",
        "tools/list",
        "tools/call",
      ]);
      assert.doesNotMatch(
        JSON.stringify([events, f.packets]),
        /UNTRUSTED_HTML|UNTRUSTED_BLOCK/,
      );
      assert.match(status, /Reconcile/);
      if (mode === "401") {
        assert.match(result, /\/mcp auth/);
        assert.doesNotMatch(status, /Unsupported MCP response/);
      } else if (mode !== "lost") {
        assert.match(status, /Unsupported MCP response.*\/mcp reconnect lab/);
        assert.match(result, /Reconcile.*\/continue/);
      }
    },
  );
