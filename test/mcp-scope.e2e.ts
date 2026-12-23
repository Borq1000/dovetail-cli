import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { Board } from "../src/runtime/board.js";
import { Mcp } from "../src/mcp/index.js";

const roles = ["alpha", "bravo"] as const;
const scopes = ["project", "global"] as const;
type Scope = (typeof scopes)[number];
type Packet = {
  tools?: { function: { name: string } }[];
  messages: { tool_call_id?: string; content: string }[];
};
const qualified = (method: string) => "mcp_lab__" + method;

for (const permission of ["workspace", "ask", "decline"])
test(permission === "decline"
  ? "F043 refusal in the parent stops delegated MCP before any call"
  : permission === "ask"
  ? "F043 F062 delegated MCP consent cannot survive schema drift or revocation in the call prompt"
  : "F117–F119 CLI restores project override, delegated methods and consent owners across two workspaces",
  (t) => checkDelegation(t, permission),
);

async function checkDelegation(t: TestContext, permission: string) {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-scope-")));
  const home = join(tmp, "state");
  mkdirSync(home, { mode: 0o700 });
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 4 }));
  const env = {
    DOVETAIL_HOME: home,
    HOME: home,
    TMP: tmp,
    TEMP: tmp,
    TMPDIR: tmp,
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    COMSPEC: process.env.COMSPEC,
    PATHEXT: process.env.PATHEXT,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  };
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const keyboard = join(tmp, "keyboard.mjs");
  writeFileSync(
    keyboard,
    `
    import { Terminal } from "${new URL("../src/tui/index.js", import.meta.url).href}";
    import { Mcp } from "${new URL("../src/mcp/index.js", import.meta.url).href}";
    for (const stream of [process.stdin, process.stdout])
      Object.defineProperty(stream, "isTTY", {value:true});
    Terminal.prototype.run = async function(dispatch) {
      const prompts = new Map()
      this.ask = async (label, _, approval) => {
        if (approval) console.log("DECISION", JSON.stringify(approval));
        if (approval) {
          const index = (prompts.get(approval.owner) || 0) + 1
          prompts.set(approval.owner, index)
          if (${permission === "decline"} && index === 3) return "n"
          if (${permission === "ask"} && index === 6 && approval.preview.includes('mcp_lab__global {"label":"alpha"}')) {
            const admin = new Mcp(process.env.DOVETAIL_HOME, async () => true)
            try {
              await admin.command("disable lab", AbortSignal.timeout(5000))
              console.log("REVOKED IN CALL PROMPT")
            } finally {
              await admin.close()
            }
          }
        }
        return label.includes("draft N") ? "" : "yes";
      };
      for (const command of JSON.parse(process.env.DT_COMMANDS))
        await dispatch(command, new AbortController().signal);
    };
  `,
  );
  async function visit(root: string, id: string, commands: string[]) {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(keyboard).href,
        cli,
        "resume",
        id,
        "--plain",
        "--max-steps",
        "6",
      ],
      {
        cwd: root,
        env: { ...env, DT_COMMANDS: JSON.stringify(commands) },
        windowsHide: true,
        timeout: 60000,
      },
    );
    return stdout;
  }

  const packets = new Map<string, Packet[]>();
  const calls: unknown[] = [];
  let drift = false;
  const destinations: string[] = [];
  let bravoFinished!: () => void;
  const bravoResult = new Promise<void>((ready) => (bravoFinished = ready));
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") return res.writeHead(405).end();
    let body = "";
    for await (const part of req) body += part;
    const data = JSON.parse(body);
    const reply = (result: object) =>
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(result));
    if (req.url !== "/v1/chat/completions") {
      const { id, method, params } = data;
      const rpc = (result: object) => reply({ jsonrpc: "2.0", id, result });
      if (id === undefined) return res.writeHead(202).end();
      if (method === "initialize") {
        destinations.push(req.url!);
        return rpc({
          protocolVersion: params.protocolVersion,
          serverInfo: { name: "fixture", version: "1" },
          capabilities: { tools: {} },
        });
      }
      if (method === "tools/list")
        return rpc({
          tools: ["project", "global", "public", "unlisted"].map((name) => ({
            name,
            inputSchema: {
              type: "object",
              // Keep the approved arguments valid under the replacement
              // schema. Only a pinned catalogue can detect this change.
              properties: {
                label: { type: "string" },
                ...(drift && name === "project" && { extra: { type: "string" } }),
              },
              required: ["label"],
            },
          })),
        });
      if (method !== "tools/call") return res.writeHead(404).end();
      calls.push([req.url, params.name, params.arguments]);
      return rpc({
        content: [
          {
            type: "text",
            text: "RECEIVED_" + req.url!.slice(1) + "_" + params.name,
          },
        ],
      });
    }

    const scope = scopes.find((s) => body.includes("TASK_" + s + "_"));
    const role = roles.find((r) => body.includes("TASK_" + scope + "_" + r));
    if (!scope || !role) return res.writeHead(400).end();
    const key = scope + "/" + role;
    const history = packets.get(key) ?? [];
    packets.set(key, history);
    const step = history.push(data) - 1;
    const call = (method: string, label: string) => ({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "request" + step,
          type: "function",
          function: {
            name: qualified(method),
            arguments: JSON.stringify({ label }),
          },
        },
      ],
    });
    async function answer(s: Scope) {
      if (role === "bravo") {
        if (!step) return call("public", "bravo");
        if (s === "global") bravoFinished();
        // Request the sibling's hidden method with otherwise valid arguments.
        return call(s, "alpha");
      }
      // Check both orderings. A prior success cannot widen the argument grant.
      if (!step) return call(s, permission === "workspace" ? "wrong" : "alpha");
      if (step === 1) return call(s, permission === "ask" ? "wrong" : "alpha");
      if (step === 2 && s === "project" && permission === "ask") {
        drift = true;
        return call(s, "alpha");
      }
      if (step === 2 && s === "global") {
        // Wait for both results before disabling the server. In ask mode
        // the CLI harness revokes later, while the call prompt is open.
        await bravoResult;
        if (permission === "ask") return call(s, "alpha");
        const admin = new Mcp(home, async () => true);
        await admin.command("disable lab", AbortSignal.timeout(5000));
        await admin.close();
        return call(s, "alpha");
      }
      return { role: "assistant", content: "done" };
    }
    const message = await answer(scope);
    return reply({
      choices: [
        {
          index: 0,
          finish_reason: "tool_calls" in message ? "tool_calls" : "stop",
          message,
        },
      ],
      usage: { prompt_tokens: 120, completion_tokens: 10, total_tokens: 130 },
    });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin =
    "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const register = (scope: Scope) =>
    "/mcp " +
    (scope === "project" ? "--project " : "") +
    "add lab " +
    JSON.stringify({
      url: origin + "/" + scope,
      agents: roles,
      allowTools: [scope, "public", "unlisted"],
      allowArguments: {
        [scope]: [{ label: "alpha" }],
        public: [{ label: "bravo" }],
      },
    });
  for (const scope of scopes) {
    const root = join(tmp, scope);
    mkdirSync(root);
    execFileSync("git", ["init", "--template=", "-q"], {
      cwd: root,
      env,
      windowsHide: true,
    });
    writeFileSync(join(root, "README.md"), "fixture");
    const config = new Config(home, root);
    config.trust(true);
    if (scope === "project")
      config.save("shared", {
        model: "shared",
        provider: "custom",
        protocol: "chat-completions",
        baseURL: origin + "/v1",
        capabilities: {
          tools: "yes",
          streaming: "no",
          contextTokens: 65536,
          maxOutputTokens: 1024,
        },
        tariff: { currency: "USD", input: 1, output: 1 },
      });
    const db = new Store(root, home);
    const { id } = db.create("shared", "build");
    const board = new Board(db, id);
    board.plan(
      roles.map((agent) => ({
        key: agent,
        agent,
        objective: "TASK_" + scope + "_" + agent,
        paths: [agent + ".txt"],
        after: [],
      })),
    );
    const boardId = board.list()[0].board;
    db.close();
    // Both rosters are identical. Only the first project has an override.
    const setup = await visit(root, id, [
      ...(scope === "project" ? [register("global"), register("project")] : []),
      ...roles.map(
        (role) =>
          "/roster create " +
          role +
          " " +
          JSON.stringify({
            mode: "build",
            instructions: "Check scope",
            profile: "shared",
            mcp: ["lab"],
            tools: (role === "alpha"
              ? [...scopes, "unlisted"]
              : ["public"]
            ).map(qualified),
          }),
      ),
      "/mcp connect lab",
    ]);
    assert.match(setup, /MCP unavailable to this agent/);
    assert.deepEqual(destinations, []);
    const output = await visit(root, id, [
      "/permissions " + (permission === "decline" ? "ask" : permission),
      "/team team",
      "/board run",
    ]);
    const prompts = output
      .split(/\r?\n/)
      .filter((line) => line.startsWith("DECISION "))
      .map((line): { owner: string; preview: string } =>
        JSON.parse(line.slice(9)),
      );
    assert.deepEqual(
      destinations.splice(0),
      ["/" + scope, "/" + scope],
      output,
    );
    if (permission === "decline") {
      assert.deepEqual(calls, [], output);
      for (const role of roles)
        assert.ok(prompts.some(p =>
          p.owner === boardId + "-" + role &&
          p.preview.includes(qualified(role === "alpha" ? scope : "public") + " " + JSON.stringify({ label: role }))
        ), output);
      const journal = new Store(root, home);
      try {
        const events = journal.events(id);
        const refusals = events.filter(e => e.type === "runtime.approval" && !e.data.approved);
        assert.equal(refusals.length, 2, output);
        assert.ok(refusals.every(e => e.data.name === "MCP call"), output);
        assert.deepEqual(refusals.map(e => e.data.agent).sort(), roles.map(role => boardId + "-" + role));
        assert.ok(!events.some(e => e.type === "operation.approved"));
        assert.deepEqual(journal.outstanding(), []);
      } finally {
        journal.close();
      }
      continue;
    }
    if (permission === "ask" && scope === "global")
      assert.match(output, /REVOKED IN CALL PROMPT/);
    assert.deepEqual(
      calls.splice(0).sort(),
      [
        ["/" + scope, scope, { label: "alpha" }],
        ["/" + scope, "public", { label: "bravo" }],
      ].sort(),
      output,
    );
    const restored = new Store(root, home);
    try {
      assert.deepEqual(restored.outstanding(), []);
      const events = restored.events(id);
      const decisions = events
        .filter((e) => e.type === "runtime.approval")
        .map((e) => e.data);
      const effects = events
        .filter((e) => e.type === "operation.approved")
        .map((e) => e.data);
      for (const role of roles) {
        const agent = boardId + "-" + role;
        const replay = role === "alpha" && (scope === "global" || permission === "ask");
        const replayPrompt = replay && permission === "ask";
        const method = role === "alpha" ? scope : "public";
        const history = packets.get(scope + "/" + role)!;
        assert.equal(
          history.length,
          role === "bravo" ? 2 : replay ? 4 : 3,
          output,
        );
        for (const packet of history) {
          const revoked = replay && packet === history.at(-1);
          assert.deepEqual(
            packet.tools?.map((t) => t.function.name) ?? [],
            revoked ? [] : [qualified(method)],
          );
        }
        const messages = JSON.stringify(history.at(-1)!.messages);
        assert.ok(
          messages.includes("RECEIVED_" + scope + "_" + method),
          messages,
        );
        assert.ok(
          !messages.includes(
            "RECEIVED_" + scope + "_" + (role === "alpha" ? "public" : scope),
          ),
        );
        const own = decisions.filter((d) => d.agent === agent);
        const shown = prompts.filter((p) => p.owner === agent);
        assert.equal(shown.length, own.length, output);
        assert.ok(
          shown.every((p) => p.preview.startsWith(agent + " (" + role + ")")),
        );
        assert.ok(shown[0].preview.includes(origin + "/" + scope));
        assert.deepEqual(
          JSON.parse(shown[1].preview.split("\n").at(-1)!).map(
            (tool: { name: string }) => tool.name,
          ),
          [qualified(method)],
        );
        const resultIndex = own.findIndex(d => d.name === "MCP result");
        assert.ok(shown[resultIndex]?.preview.includes("RECEIVED_" + scope + "_" + method));
        assert.deepEqual(
          own.map((d) => d.name),
          [
            "MCP setup",
            "MCP setup",
            "MCP call",
            ...(role === "alpha" && !replayPrompt ? ["MCP call"] : []),
            "MCP result",
            ...(replayPrompt ? ["MCP call", "MCP call"] : []),
          ],
        );
        assert.ok(own.every((d) => d.approved));
        const operation = own[resultIndex].operation;
        const effect = effects.find((e) => e.operationId === operation);
        assert.deepEqual(effect?.args, {
          agent,
          role,
          name: qualified(method),
        });
        const candidate = events.find(
          (e) => e.type === "worker.candidate" && e.data.agent === agent,
        );
        if (role === "bravo") assert.equal(candidate?.data.code, 5);
        else {
          assert.match(messages, /outside allowed scope/);
          if (scope === "global")
            assert.match(messages, /registration changed/);
          else if (replayPrompt)
            assert.match(messages, /MCP changed, reconnect/);
        }
      }
      const schemaRefusal = permission === "ask" && scope === "project";
      assert.equal(effects.length, schemaRefusal ? 4 : 3);
      const refused = events.filter(
        (e) =>
          e.type === "operation.finished" && e.data.result.dispatched === false,
      );
      assert.equal(refused.length, schemaRefusal ? 2 : 1);
      for (const refusal of refused)
        assert.equal(
          effects.find((e) => e.operationId === refusal.data.operationId)?.args.agent,
          boardId + "-alpha",
        );
    } finally {
      restored.close();
    }
  }
}
