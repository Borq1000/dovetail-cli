import test from "node:test";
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
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { Board } from "../src/runtime/board.js";
import { AgentRegistry } from "../src/runtime/registry.js";
import { memoryRecipient } from "../src/store/memory.js";

const roles = ["alpha", "bravo"] as const;
type Role = (typeof roles)[number];
const paths = { alpha: "left/report.txt", bravo: "right/nested/report.txt" };
const contents = { alpha: "SCOPE_ALPHA_048\n", bravo: "SCOPE_BRAVO_048\n" };
const other = (role: Role) => (role === "alpha" ? "bravo" : "alpha");

type Packet = {
  model: Role;
  messages: { role: string; tool_call_id?: string; content: string }[];
  tools?: { function: { name: string } }[];
};

function tools(packet: Packet) {
  return packet.tools?.map((t) => t.function.name) ?? [];
}

function verify(packets: Packet[], role: Role, allowed: string | undefined) {
  assert.equal(
    packets.length,
    2,
    "one tool round and one final answer for " + role,
  );
  const [initial, reply] = packets;
  const wire = JSON.stringify(packets);
  const leak = wire.match(
    /SCOPE_(?:SIBLING|PREFIX|RULE|MEMORY|HISTORY|PARENT|SKILL)/,
  );
  assert.ok(!leak, role + " received " + leak?.[0]);
  assert.ok(
    !wire.includes(contents[other(role)].trim()),
    "peer content crossed scopes",
  );
  for (const packet of packets) {
    assert.equal(packet.model, role);
    assert.doesNotMatch(
      tools(packet).join(" "),
      /\b(?:run_process|start_process|start_pty|test|build|lint|typecheck|write_file|edit_file|team_message|team_consult)\b|\bmcp_/,
    );
  }
  for (const name of ["read_file", "list_files", "search_text", "git_show"])
    assert.ok(tools(initial).includes(name), name);
  const results = reply.messages.filter((m) => m.role === "tool");
  function result(id: string) {
    const matches = results.filter((m) => m.tool_call_id === id);
    assert.equal(matches.length, 1, "one result for " + id);
    return JSON.parse(matches[0].content) as { ok: boolean; content: string };
  }
  const own = result("own");
  const peer = result("peer");
  assert.equal(peer.ok, false);
  assert.equal(own.ok, allowed !== undefined);
  const listing = result("listing");
  const search = result("search");
  assert.ok(listing.ok && search.ok);
  for (const response of [listing, search, result("head")]) {
    assert.ok(!response.content.includes(paths[other(role)]), response.content);
    assert.doesNotMatch(
      response.content,
      /report\.txt\.bak|rightside|AGENTS\.md/,
    );
  }
  const head = result("head");
  if (allowed === undefined) {
    assert.ok(!head.content.includes(paths[role]));
    assert.doesNotMatch(wire, /SCOPE_ALPHA|SCOPE_BRAVO/);
    assert.ok(!listing.content.includes(paths[role]));
    assert.ok(!search.content.includes(paths[role]));
  } else {
    assert.ok(head.ok && head.content.includes(paths[role]), head.content);
    assert.equal(JSON.parse(own.content).content, allowed);
    assert.ok(listing.content.includes(paths[role]), listing.content);
    assert.ok(search.content.includes(allowed.trim()), search.content);
  }
}

test("F048 CLI restricts independent reviewer snapshots, refuses unapproved handoff and fences reopened sessions on path revocation", async (t) => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-scopes-")));
  const root = join(temp, "project"),
    home = join(temp, "state");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 4 }));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    COMSPEC: process.env.COMSPEC,
    PATHEXT: process.env.PATHEXT,
    HOME: home,
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    DOVETAIL_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, env, windowsHide: true });
  git("init", "--template=", "-q");
  for (const [name, text] of Object.entries({
    [paths.alpha]: contents.alpha,
    [paths.bravo]: contents.bravo,
    "left/report.txt.bak": "SCOPE_SIBLING_048",
    "rightside/outside.txt": "SCOPE_PREFIX_048",
    "unrelated.bin": "SCOPE_SIBLING_048\0",
    "AGENTS.md": "SCOPE_RULE_048",
    ".agents/skills/trace/SKILL.md": "SCOPE_SKILL_142",
  })) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  git("add", "-f", "--", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@localhost",
    "commit",
    "-qm",
    "SCOPE_HISTORY_048",
  );

  const packets: Packet[] = [];
  const endpoints: (string | undefined)[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const packet: Packet = JSON.parse(body);
    packets.push(packet);
    endpoints.push(req.url);
    const role = packet.model;
    const call = (id: string, name: string, args: object) => ({
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    });
    const first = !packet.messages.some((m) => m.role === "tool");
    const calls = packet.messages.some(
      (m) => m.role === "user" && m.content.includes("CHECK_PROCESS_POLICY"),
    )
      ? [
          call("process", "run_process", {
            executable: "scoped-fixture-noop",
            argv: [],
          }),
        ]
      : [
          call("own", "read_file", { path: paths[role] }),
          call("listing", "list_files", {}),
          call("search", "search_text", { query: "SCOPE_" }),
          ...(tools(packet).includes("git_show")
            ? [call("head", "git_show", { commit: "HEAD" })]
            : []),
          call("peer", "read_file", { path: paths[other(role)] }),
        ];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            index: 0,
            finish_reason: first ? "tool_calls" : "stop",
            message: {
              role: "assistant",
              content: first ? null : "REPORT_" + role,
              ...(first ? { tool_calls: calls } : {}),
            },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const config = new Config(home, root);
  config.trust(true);
  const registry = new AgentRegistry(config);
  for (const model of roles) {
    config.save(model, {
      provider: "custom",
      protocol: "chat-completions",
      model,
      baseURL:
        "http://127.0.0.1:" +
        (server.address() as { port: number }).port +
        "/" +
        model,
      capabilities: {
        tools: "yes",
        streaming: "no",
        contextTokens: 65536,
        maxOutputTokens: 1024,
      },
      tariff: { currency: "USD", input: 1, output: 1 },
    });
    await registry.command(
      "create " +
        model +
        " " +
        JSON.stringify({
          mode: "review",
          profile: model,
          instructions: "Verify the report",
          readPaths: [model === "alpha" ? paths.alpha : "right"],
        }),
      async () => true,
    );
  }
  const db = new Store(root, home);
  const { id } = db.create("alpha", "plan");
  const board = new Board(db, id);
  try {
    db.append(id, "message.user", { content: "SCOPE_PARENT_048" });
    for (const key of roles) {
      const recipient = memoryRecipient(
        key,
        config.profile(key),
        config.trustVersion,
      );
      const fact = db.knowledge.add(id, "agent:" + key, "SCOPE_MEMORY_" + key);
      db.knowledge.pin(id, fact, recipient);
      assert.match(
        db.knowledge.context(id, { recipient, agent: key }).join(" "),
        /SCOPE_MEMORY_/,
      );
    }
    board.plan(
      roles.map((key) => ({
        key,
        agent: key,
        objective: "Review report " + key,
        paths: [],
        after: [],
      })),
    );
  } finally {
    db.close();
  }
  const alpha = board.list()[0].board + "-alpha";
  // Drive the real CLI entry point. Replace only terminal input and capture
  // which approval was shown, avoiding host TTY and external credentials.
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const tty = join(temp, "tty.mjs");
  writeFileSync(
    tty,
    `
    import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}";
    import {Config} from "${new URL("../src/config.js", import.meta.url).href}";
    for (const s of [process.stdin,process.stdout])
      Object.defineProperty(s,"isTTY",{value:true});
    Terminal.prototype.run=async function(dispatch){
      this.ask=async()=>{
        console.log("DECISION",JSON.stringify(this.options.dashboard().decisions));
        if (process.env.DT_ANSWER === "regrant") {
          const issuer = new Config(process.env.DOVETAIL_HOME, process.cwd());
          issuer.trust(false);
          issuer.trust(true);
          return "yes";
        }
        return process.env.DT_ANSWER;
      };
      for(const line of JSON.parse(process.env.DT_LINES))
        await dispatch(line,new AbortController().signal);
    };
  `,
  );
  async function visit(
    lines: string[],
    answer: "yes" | "no" | "regrant" = "yes",
  ) {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(tty).href,
        cli,
        "resume",
        id,
        "--plain",
        "--root",
        root,
      ],
      {
        cwd: root,
        env: { ...env, DT_LINES: JSON.stringify(lines), DT_ANSWER: answer },
        windowsHide: true,
        timeout: 60000,
      },
    );
    return stdout;
  }

  const start = await visit([
    "/team team",
    "/skills assign review project:trace",
    "/skills assign agent:alpha project:trace",
    "/board run",
  ]);
  assert.match(start, /SCOPE_SKILL_142/);
  assert.match(
    start,
    /path-restricted specialist cannot receive workspace skills/,
  );
  assert.match(start, /DECISION .*delegation/);
  assert.match(start, /"readPaths"/);
  assert.equal(packets.length, 4, start);
  for (const role of roles)
    verify(
      packets.filter((p) => p.model === role),
      role,
      contents[role],
    );
  const open = "/agent " + alpha + " open";
  const refusal = await visit([open, "DECLINED_FOLLOWUP"], "no");
  assert.ok(
    refusal.includes(
      JSON.stringify([{ agent: alpha, action: "agent follow-up" }]),
    ),
    refusal,
  );
  assert.equal(packets.length, 4, refusal);

  const changed = "SCOPE_ALPHA_UPDATED_048\n";
  writeFileSync(join(root, paths.alpha), changed);
  const accepted = await visit([open, "Read the current version"]);
  assert.equal(packets.length, 6, accepted);
  const followup = packets.slice(4);
  verify(followup, "alpha", changed);
  assert.match(JSON.stringify(followup[0]), /REPORT_alpha/);
  assert.doesNotMatch(
    JSON.stringify(followup),
    /REPORT_bravo|DECLINED_FOLLOWUP|SCOPE_ALPHA_048/,
  );

  await registry.command('edit alpha {"readPaths":[]}', async () => true);
  const revoked = await visit([open, "Never redirect to main"]);
  assert.match(revoked, /changed|revoked/);
  assert.equal(packets.length, 6, revoked);
  const retry = await visit([
    "/team team",
    "/board retry alpha alpha Check again",
    "/board run",
  ]);
  assert.equal(packets.length, 8, retry);
  verify(packets.slice(6), "alpha", undefined);
  assert.deepEqual(
    endpoints,
    packets.map((p) => "/" + p.model + "/chat/completions"),
  );
  assert.doesNotMatch(
    JSON.stringify(packets.slice(6)),
    /REPORT_alpha|Read the current version/,
  );

  // An unadvertised process call from the model must fail even when the
  // operator agreed to the delegation and the worker has a new attempt.
  const unavailable = await visit([open, "CHECK_PROCESS_POLICY"]);
  assert.match(unavailable, /"exitCode":5,"checks":\[\]/);
  assert.equal(packets.length, 9, unavailable);
  assert.equal(packets[8].model, "alpha");
  assert.doesNotMatch(JSON.stringify(packets[8]), /SCOPE_|run_process/);
  const audit = new Store(root, home);
  try {
    assert.ok(
      !audit
        .events(id)
        .some(
          (event) =>
            event.type === "operation.process" ||
            (event.type === "permission.decision" &&
              event.data.name === "run_process"),
        ),
    );
  } finally {
    audit.close();
  }

  const version = config.trustVersion;
  const stale = await visit([open, "STALE_APPROVAL"], "regrant");
  assert.match(stale, /DECISION .*agent follow-up/);
  assert.match(stale, /Trust changed during confirmation/);
  assert.ok(config.trusted && config.trustVersion !== version);
  const reentry = await visit([open, "DO_NOT_FORWARD_TO_MAIN"]);
  assert.match(reentry, /changed|revoked/);
  assert.equal(packets.length, 9, reentry);
});
