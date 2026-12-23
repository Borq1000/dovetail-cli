import test from "node:test";
import assert from "node:assert/strict";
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
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { memoryRecipient } from "../src/store/memory.js";
import { Team } from "../src/runtime/team.js";
test("F030 CLI reopens a worker after restart, constrains new reads and isolates parent, peer and account", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-thread-")));
  const home = join(base, "home"),
    root = join(base, "root");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(root);
  execFileSync("git", ["init", "--template=", "-q"], {
    cwd: root,
    windowsHide: true,
  });
  writeFileSync(join(root, "sample.txt"), "FRESH_REPOSITORY_TEXT");
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    requests.push(message);
    const read = requests.length === 3;
    const answer =
      [
        "A_RESULT",
        "B_RESULT",
        "",
        "NEW_ANSWER",
        "ANOTHER_ANSWER",
        "LEAD_ANSWER",
      ][requests.length - 1] ?? "UNEXPECTED";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            index: 0,
            finish_reason: read ? "tool_calls" : "stop",
            message: {
              role: "assistant",
              content: read ? null : answer,
              ...(read
                ? {
                    tool_calls: [
                      {
                        id: "a1",
                        type: "function",
                        function: {
                          name: "read_file",
                          arguments: JSON.stringify({ path: "sample.txt" }),
                        },
                      },
                    ],
                  }
                : {}),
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
    rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  const config = new Config(home, root);
  config.trust(true);
  config.save("local", {
    provider: "custom",
    protocol: "chat-completions",
    apiKeyEnv: "DT_THREAD_ACCOUNT",
    model: "review",
    baseURL: "http://127.0.0.1:" + (server.address() as { port: number }).port,
    capabilities: {
      streaming: "no",
      tools: "yes",
      contextTokens: 65536,
      maxOutputTokens: 800,
    },
  });
  let db = new Store(root, home);
  const { id } = db.create("local", "plan");
  db.append(id, "message.user", { content: "PARENT_ONLY" });
  db.close();
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const script = join(base, "tty.mjs");
  writeFileSync(
    script,
    `
 import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}";
 Object.defineProperty(process.stdin,"isTTY",{value:true});
 Object.defineProperty(process.stdout,"isTTY",{value:true});
 Terminal.prototype.run=async function(dispatch){
 this.ask=async()=>{process.stdout.write(JSON.stringify(this.options.dashboard().decisions)+"\\n");return process.env.DT_ALLOW};
 this.write=s=>process.stdout.write(String(s)+"\\n");
 for(const line of JSON.parse(process.env.DT_STEPS)) await dispatch(line,new AbortController().signal);
 };
 `,
  );
  async function visit(steps: string[], account = "original", allow = "yes") {
    return (
      await promisify(execFile)(
        process.execPath,
        [
          "--import",
          pathToFileURL(script).href,
          cli,
          "resume",
          id,
          "--plain",
          "--root",
          root,
        ],
        {
          cwd: root,
          timeout: 60000,
          windowsHide: true,
          env: {
            ...process.env,
            DOVETAIL_HOME: home,
            DT_STEPS: JSON.stringify(steps),
            DT_ALLOW: allow,
            DT_THREAD_ACCOUNT: "local-fixture-" + account,
          },
        },
      )
    ).stdout;
  }
  const start = await visit([
    "/delegate review Inspect A",
    "/delegate review Inspect B",
  ]);
  assert.equal(requests.length, 2, start);
  db = new Store(root, home);
  const agents = new Team(db, id).list();
  db.close();
  assert.equal(agents.length, 2);
  const a = agents.find((x) => x.task === "Inspect A")!.id;
  const open = "/agent " + a + " open";
  const denied = await visit([open, "No approval"], "original", "no");
  assert.equal(requests.length, 2, denied);
  const reply = await visit([open, "First follow-up"]);
  assert.equal(requests.length, 4, reply);
  assert.ok(
    reply.includes(JSON.stringify([{ agent: a, action: "agent follow-up" }])),
    reply,
  );
  assert.match(JSON.stringify(requests[2]), /A_RESULT/);
  assert.doesNotMatch(
    JSON.stringify(requests[2]),
    /PARENT_ONLY|B_RESULT|Inspect B|No approval|team_run|write_file|edit_file|replace_text/,
  );
  assert.match(JSON.stringify(requests[3]), /FRESH_REPOSITORY_TEXT/);
  const second = await visit([
    open,
    "Second follow-up",
    "/agent main",
    "Return to parent",
  ]);
  assert.equal(requests.length, 6, second);
  assert.match(JSON.stringify(requests[4]), /NEW_ANSWER/);
  assert.match(JSON.stringify(requests[4]), /First follow-up/);
  assert.doesNotMatch(JSON.stringify(requests[4]), /B_RESULT|PARENT_ONLY/);
  assert.doesNotMatch(
    JSON.stringify(requests[5]),
    /NEW_ANSWER|follow-up|ANOTHER_ANSWER/,
  );
  assert.match(JSON.stringify(requests[5]), /PARENT_ONLY/);
  const mismatch = await visit([open, "Never redirect to main"], "other");
  assert.match(mismatch, /changed|revoked/);
  assert.equal(requests.length, 6);
  // Simulate process loss with a main instruction queued under the original key.
  db = new Store(root, home);
  db.resume(id);
  const old = process.env.DT_THREAD_ACCOUNT;
  try {
    process.env.DT_THREAD_ACCOUNT = "local-fixture-original";
    db.append(id, "runtime.mail", {
      items: [
        {
          id: "queued@main",
          from: "user",
          to: "main",
          profile: "local",
          role: "main",
          state: "queued",
          text: "PRIVATE_ORIGINAL_ACCOUNT_ONLY",
          audience: memoryRecipient(
            "local",
            config.profile("local"),
            config.trustVersion,
          ),
        },
      ],
    });
  } finally {
    if (old === undefined) delete process.env.DT_THREAD_ACCOUNT;
    else process.env.DT_THREAD_ACCOUNT = old;
    db.close();
  }
  const redirect = await visit(["Continue analysis"], "other");
  assert.doesNotMatch(
    JSON.stringify(requests),
    /PRIVATE_ORIGINAL_ACCOUNT_ONLY/,
  );
  assert.equal(requests.length, 6, redirect);
  assert.match(redirect, /account|recipient|changed/i);
  config.trust(false);
  config.trust(true);
  const revoked = await visit([open]);
  assert.match(revoked, /changed|revoked/);
  db = new Store(root, home);
  try {
    assert.equal(db.usage(id).calls, 6);
    assert.doesNotMatch(db.context(id), /follow-up|NEW_ANSWER|ANOTHER_ANSWER/);
  } finally {
    db.close();
  }
});
