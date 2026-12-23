import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { Mcp } from "../src/mcp/index.js";
import { ManagedStdio } from "../src/mcp/stdio.js";
import { attachServers } from "../src/runtime/worker-mcp.js";
import { Store } from "../src/store/index.js";

// Each descendant has independent stdio and can survive the server losing stdin.
// Bound every fixture's lifetime even if a regression leaves a process behind.
function server() {
  const fs = require("node:fs");
  const [name, level = "0"] = process.argv.slice(2);
  const file = name + "-" + level;
  fs.writeFileSync(file, String(process.pid));
  setTimeout(() => process.exit(), 45000);
  setInterval(() => {
    if (!fs.existsSync(file)) process.exit();
  }, 250);
  if (level !== "2")
    require("node:child_process").spawn(
      process.execPath,
      [__filename, name, String(+level + 1)],
      {
        windowsHide: true,
        detached: process.platform === "win32",
        stdio: "ignore",
      },
    );
  if (level !== "0") return;
  process.stdin.on("end", () => process.exit());
  require("node:readline")
    .createInterface({ input: process.stdin })
    .on("line", (line: string) => {
      const { method, params, id } = JSON.parse(line);
      if (id === undefined) return;
      if (method === "tools/call" && params.arguments.wait) {
        if (fs.existsSync(name + "-crash")) process.exit(1);
        if (fs.existsSync(name + "-invalid")) {
          process.stdout.write("INVALID FRAME\n");
          return;
        }
        fs.writeFileSync(name + "-started", "1");
        return;
      }
      const result =
        method === "initialize"
          ? {
              protocolVersion: params.protocolVersion,
              serverInfo: { name, version: "1" },
              capabilities: { tools: {} },
            }
          : method === "tools/list"
            ? {
                tools: ["echo", "hidden"].map((tool) => ({
                  name: tool,
                  description: name,
                  inputSchema: {
                    type: "object",
                    properties: { wait: { type: "boolean" } },
                  },
                })),
              }
            : { content: [{ type: "text", text: name }] };
      console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    // Container PID 1 can delay reaping descendants after a group kill.
    if (process.platform === "linux")
      return !/^State:\s+Z/m.test(
        readFileSync("/proc/" + pid + "/status", "utf8"),
      );
    return true;
  } catch (error) {
    if (
      ["ESRCH", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")
    )
      return false;
    throw error;
  }
}
async function until(predicate: () => boolean, message: string) {
  const end = Date.now() + 10000;
  while (!predicate()) {
    if (Date.now() > end) assert.fail(message);
    await sleep(30);
  }
}
const stopped = (pids: number[]) =>
  until(() => !pids.some(alive), "MCP process tree is still running");
const signal = () => AbortSignal.timeout(20000);
function fixture(t: TestContext, approve = async (_question: string) => true) {
  const home = mkdtempSync(join(tmpdir(), "dt-stdio-"));
  const script = join(home, "fixture.cjs");
  writeFileSync(script, "(" + server.toString() + ")()");
  const config = (id: string) => ({
    command: process.execPath,
    args: [script, id],
    disabled: false,
    allowTools: ["echo"],
  });
  writeFileSync(
    join(home, "mcp.json"),
    JSON.stringify({
      version: 1,
      servers: { lab: config("lab"), "lab-2": config("lab-2") },
    }),
  );
  const mcp = new Mcp(home, approve);
  t.after(async () => {
    await mcp.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const cmd = (text: string) => mcp.command(text, signal());
  const invoke = (id: string, wait = false) =>
    mcp.call(
      {
        name: "mcp_" + id + "__echo",
        id: "c",
        arguments: { wait },
      },
      signal(),
    );
  const tree = async (id: string) => {
    const files = [0, 1, 2].map((n) => join(home, id + "-" + n));
    await until(
      () =>
        files.every(
          (file) => existsSync(file) && Number(readFileSync(file, "utf8")) > 0,
        ),
      "fixture did not start",
    );
    const pids = files.map((file) => Number(readFileSync(file, "utf8")));
    assert(pids.every(alive));
    return pids;
  };
  return { mcp, home, cmd, invoke, tree };
}

test("F111 F109 two namespaces, filtered schemas and targeted disconnect during a call", async (t) => {
  const { cmd, home, invoke, tree } = fixture(t);
  await cmd("connect lab");
  await cmd("connect lab-2");
  const first = await tree("lab"),
    second = await tree("lab-2");
  const schema = (id: string) => ({
    name: "mcp_" + id + "__echo",
    description: "Untrusted MCP: " + id,
    parameters: { type: "object", properties: { wait: { type: "boolean" } } },
  });
  assert.deepEqual(JSON.parse(await cmd("tools")), [
    schema("lab"),
    schema("lab-2"),
  ]);
  for (const id of ["lab", "lab-2"]) {
    assert.deepEqual(JSON.parse(await cmd("tools " + id)), [schema(id)]);
    assert.deepEqual(JSON.parse(await invoke(id)), [id]);
  }
  const pending = assert.rejects(invoke("lab", true), /Reconcile/);
  await until(
    () => existsSync(join(home, "lab-started")),
    "request not dispatched",
  );
  await cmd("disconnect lab");
  await pending;
  await stopped(first);
  assert(second.every(alive));
  assert.equal(await cmd("tools lab"), "[]");
  assert.deepEqual(JSON.parse(await cmd("tools")), [schema("lab-2")]);
  await assert.rejects(invoke("lab"), /unavailable/);
  assert.deepEqual(JSON.parse(await invoke("lab-2")), ["lab-2"]);
  await cmd("disconnect lab-2");
  await stopped(second);
});

test("F107 another session disables and re-enables stdio between observations", async (t) => {
  const approvals: string[] = [];
  const { mcp, home, cmd, invoke, tree } = fixture(t, async (question) => {
    approvals.push(question);
    return true;
  });
  await cmd("connect lab");
  const first = await tree("lab");
  const config = new Config(home, home);
  config.trust(true);
  const db = new Store(home, ":memory:");
  t.after(() => db.close());
  const broker = new Broker(
    config,
    db,
    db.create("main").id,
    async () => true,
    "workspace",
  );
  broker.extension = mcp;
  const old = broker
    .registry("build", false)
    .find(({ tool }) => tool.name === "mcp_lab__echo");
  assert(old);
  const other = new Mcp(home, async () => assert.fail("unexpected approval"));
  await other.command("disable lab", signal());
  const restarted = new Mcp(home, async () =>
    assert.fail("unexpected approval"),
  );
  await assert.rejects(restarted.command("connect lab", signal()), /disabled/);
  await restarted.command("enable lab", signal());
  assert.equal(await cmd("tools lab"), "[]");
  await assert.rejects(invoke("lab"), /changed|unavailable/);
  await stopped(first);
  assert.equal(approvals.length, 2);
  await cmd("connect lab");
  assert.equal(approvals.length, 4);
  assert.match(approvals[2], /UNISOLATED/);
  assert.match(approvals[3], /Enable untrusted/);
  await assert.rejects(
    old.handle(
      { id: "c", name: old.tool.name, arguments: {} },
      signal(),
      () => {},
    ),
    /registration changed/,
  );
  assert.deepEqual(JSON.parse(await invoke("lab")), ["lab"]);
});

test("F107 idle stdio tree stops on external disable without another command", async (t) => {
  const { home, cmd, tree, invoke } = fixture(t);
  await cmd("connect lab");
  await cmd("connect lab-2");
  const first = await tree("lab");
  await new Mcp(home, async () => false).command("disable lab", signal());
  await stopped(first);
  assert.equal(await cmd("tools lab"), "[]");
  assert.deepEqual(JSON.parse(await invoke("lab-2")), ["lab-2"]);
});

test("F119 idle delegated stdio stops after a temporary project override", async (t) => {
  const { home, tree } = fixture(t);
  const config = new Config(home, home);
  config.trust(true);
  const broker = (name: string) => {
    const db = new Store(home, ":memory:");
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
  const child = broker("author");
  const approvals: string[] = [];
  const close = await attachServers(
    parent,
    child,
    {
      name: "author",
      role: "author",
      description: "author",
      mode: "build",
      instructions: "edit",
      mcp: ["lab"],
      tools: ["mcp_lab__echo"],
    },
    "worker",
    signal(),
    async (_, action) => {
      approvals.push(action);
      return true;
    },
    () => assert.ok(config.trusted),
  );
  try {
    const first = await tree("lab");
    const old = child
      .registry("build", false)
      .find(({ tool }) => tool.name === "mcp_lab__echo");
    assert.ok(old);
    const editor = new Mcp(home, async () => false, { project: home });
    await editor.command(
      '--project add lab {"disabled":true,"url":"http://127.0.0.1:1"}',
      signal(),
    );
    await editor.command("--project remove lab", signal());
    // The idle monitor must observe revocation even without a tool lookup.
    await stopped(first);
    assert.deepEqual(child.extension!.tools, []);
    await assert.rejects(
      old.handle(
        { id: "c", name: old.tool.name, arguments: {} },
        signal(),
        () => {},
      ),
      /registration changed/,
    );
    assert.deepEqual(approvals, ["MCP setup", "MCP setup"]);
    assert.deepEqual(parent.db.outstanding(), []);
  } finally {
    await close();
  }
});

test(
  "F107 Windows checks permission again after Job setup before launching the server",
  { skip: process.platform !== "win32" },
  async (t) => {
    const { home } = fixture(t);
    let checks = 0;
    const transport = new ManagedStdio(
      {
        command: process.execPath,
        args: ["-e", 'require("node:fs").writeFileSync("started","1")'],
        cwd: home,
        env: {},
      },
      () => {
        if (++checks > 1) throw Error("revoked while starting");
      },
    );
    t.after(() => transport.close());
    await assert.rejects(transport.start(), /revoked while starting/);
    assert.equal(checks, 2);
    assert.equal(existsSync(join(home, "started")), false);
  },
);

test(
  "F109 Windows cancels Job setup without accepting an early RPC or launching the server",
  { skip: process.platform !== "win32", timeout: 10000 },
  async (t) => {
    const { home } = fixture(t);
    const transport = new ManagedStdio(
      {
        command: process.execPath,
        args: ["-e", 'require("node:fs").writeFileSync("started","1")'],
        cwd: home,
        env: {},
      },
      () => {},
    );
    t.after(() => transport.close());
    let closed = 0;
    transport.onclose = () => closed++;
    await Promise.all([
      assert.rejects(transport.start()),
      assert.rejects(
        transport.send({ jsonrpc: "2.0", id: 1, method: "echo" }),
        /MCP disconnected/,
      ),
      transport.close(),
    ]);
    assert.equal(closed, 1);
    assert.equal(existsSync(join(home, "started")), false);
  },
);

test(
  "F109 Windows reports a failed executable launch before MCP initialization",
  { skip: process.platform !== "win32", timeout: 20000 },
  async (t) => {
    const approvals: string[] = [];
    const { home, cmd } = fixture(t, async (question) => {
      approvals.push(question);
      return true;
    });
    writeFileSync(
      join(home, "mcp.json"),
      JSON.stringify({
        version: 1,
        servers: { lab: { command: join(home, "missing.exe") } },
      }),
    );
    await assert.rejects(
      cmd("connect lab"),
      /MCP Windows server launch failed/,
    );
    assert.equal(approvals.length, 1);
    assert.match(await cmd("doctor lab"), /Executable missing/);
    assert.equal(await cmd("tools"), "[]");
  },
);

test(
  "F109 Windows preserves immediate server output and releases blocked writes on server exit",
  { skip: process.platform !== "win32", timeout: 30000 },
  async (t) => {
    const { home } = fixture(t);
    const frame = { jsonrpc: "2.0", method: "notifications/ready" };
    // Keep stdin unread. Exit on a file signal even if the pipe is full.
    const script = [
      "console.log(" + JSON.stringify(JSON.stringify(frame)) + ")",
      'setInterval(() => { if (require("node:fs").existsSync("stop")) process.exit(1) }, 20)',
      "setTimeout(() => process.exit(2), 20000)",
    ].join(";\n");
    const transport = new ManagedStdio(
      { command: process.execPath, args: ["-e", script], cwd: home, env: {} },
      () => {},
    );
    t.after(() => transport.close());
    let closed = 0;
    const messages: unknown[] = [];
    transport.onclose = () => closed++;
    transport.onmessage = (message) => messages.push(message);
    await transport.start();
    await until(() => messages.length > 0, "missing first frame");
    assert.deepEqual(messages, [frame]);
    const pending = assert.rejects(
      transport.send({
        jsonrpc: "2.0",
        id: 1,
        method: "echo",
        params: { data: "x".repeat(1024 * 1024) },
      }),
    );
    writeFileSync(join(home, "stop"), "1");
    await pending;
    await until(() => closed === 1, "transport still open");
    await assert.rejects(
      transport.send({ jsonrpc: "2.0", id: 2, method: "echo" }),
      /MCP disconnected/,
    );
  },
);

test("F109 stdio preserves literal argv, environment and large UTF-8 frames", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "dt-stdio-"));
  const args = ["", "漢字 😀", "a b\\", 'c\\"d', '"', "x\n$(& %PATH%)"];
  for (const count of [1, 2, 3, 8]) {
    const slashes = "\\".repeat(count);
    args.push(slashes + '"end', "end " + slashes);
  }
  args.push("\\".repeat(8192) + "literal");
  const value = "вход 🧪";
  const script = [
    "setTimeout(() => process.exit(), 30000).unref()",
    'require("node:readline").createInterface({ input: process.stdin }).on("line", line => {',
    "const { id, params } = JSON.parse(line)",
    "const result = { ...params, args: process.argv.slice(1), value: process.env.DT_FIXTURE }",
    'console.log(JSON.stringify({ jsonrpc: "2.0", id, result }))',
    "})",
  ].join(";\n");
  const transport = new ManagedStdio(
    {
      command: process.execPath,
      args: ["-e", script, "--", ...args],
      cwd: home,
      env: { DT_FIXTURE: value },
    },
    () => {},
  );
  t.after(async () => {
    await transport.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  let response: unknown;
  transport.onmessage = (msg) => {
    response = msg;
  };
  await transport.start();
  const text = "π☀️💻".repeat(28000);
  await transport.send({
    jsonrpc: "2.0",
    id: 1,
    method: "echo",
    params: { text },
  });
  await until(() => !!response, "missing stdio response");
  assert.deepEqual(response, {
    jsonrpc: "2.0",
    id: 1,
    result: { text, args, value },
  });
});

test(
  "F109 Windows job closes detached descendants when the server exits first",
  { skip: process.platform !== "win32" },
  async (t) => {
    const { home, cmd, tree, invoke } = fixture(t);
    await cmd("connect lab");
    const first = await tree("lab");
    writeFileSync(join(home, "lab-crash"), "1");
    await assert.rejects(invoke("lab", true), /Reconcile/);
    await stopped(first);
    assert.equal(await cmd("tools"), "[]");
  },
);

test("F109 invalid stdio frame closes a still-running server and its descendants", async (t) => {
  const { home, cmd, tree, invoke } = fixture(t);
  await cmd("connect lab");
  const first = await tree("lab");
  writeFileSync(join(home, "lab-invalid"), "1");
  const pending = assert.rejects(invoke("lab", true), /Reconcile/);
  await stopped(first);
  await pending;
  assert.equal(await cmd("tools"), "[]");
});

test("F109 disconnect closes the stdio tree while schema consent is pending", async (t) => {
  let release!: (allowed: boolean) => void;
  const consent = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  let asking = false;
  const { cmd, tree } = fixture(t, async (question) => {
    if (!question.includes("Enable untrusted")) return true;
    asking = true;
    return consent;
  });
  const pending = assert.rejects(cmd("connect lab"));
  try {
    await until(() => asking, "no schema prompt");
    const first = await tree("lab");
    assert.equal(await cmd("tools lab"), "[]");
    await cmd("disconnect lab");
    await stopped(first);
  } finally {
    release(true);
    await pending;
  }
  assert.equal(await cmd("tools"), "[]");
});
