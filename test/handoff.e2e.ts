import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { Store } from "../src/store/index.js";

type Step = [string, ...string[]];

async function launch(t: TestContext, steps: Step[], resume = false) {
  const dir = mkdtempSync(join(tmpdir(), "handoff тест "));
  const root = join(dir, "root"),
    home = join(dir, "state");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const seen: { path: string; body: string; key?: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ path: req.url!, body, key: req.headers.authorization });
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify(
        req.url?.endsWith("/responses")
          ? {
              status: "completed",
              output: [
                {
                  type: "message",
                  content: [{ type: "output_text", text: "review complete" }],
                },
              ],
              usage: { input_tokens: 25, output_tokens: 2 },
            }
          : {
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: "answer from " + req.url,
                  },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 20, completion_tokens: 3 },
            },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const profiles = Object.fromEntries(
    ["mistral", "hetzner", "openai", "tiny"].map((id) => [
      id,
      {
        provider: id,
        model: id === "hetzner" ? "zai-org/GLM-5.3" : id,
        protocol: id === "openai" ? "responses" : "chat-completions",
        baseURL: "http://127.0.0.1:" + addr.port + "/" + id,
        apiKeyEnv: "DOVETAIL_TEST_" + id,
        tariff: { currency: "EUR", input: 2, output: 8 },
        capabilities: {
          streaming: "no",
          tools: "no",
          contextTokens: id === "tiny" ? 1024 : 32768,
        },
      },
    ]),
  );
  writeFileSync(
    join(home, "profiles.json"),
    JSON.stringify({ version: 1, defaultProfile: "mistral", profiles }),
  );
  // Exercise the real CLI and HTTP transports, injecting only the terminal input surface.
  const shim = join(dir, "answers.mjs");
  writeFileSync(
    shim,
    `
 import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}"
 import assert from "node:assert/strict"
 Object.defineProperty(process.stdin,"isTTY",{value:true})
 Object.defineProperty(process.stdout,"isTTY",{value:true})
 let answers=[]
 Terminal.prototype.write=function(text){console.log(text)}
 Terminal.prototype.ask=async function(label){
   assert.ok(answers.length,"Unexpected prompt: "+label)
   return answers.shift()
 }
 Terminal.prototype.editor=async function(){return this.ask("editor")}
 Terminal.prototype.run=async function(dispatch){
   for(const [command,...input] of ${JSON.stringify(steps)}){
     answers=input
     try{await dispatch(command,new AbortController().signal)}
     catch(e){if(command!=="/model tiny"||!String(e).includes("Context too large"))throw e;console.log(String(e))}
     assert.equal(answers.length,0,"Unused answers for "+command)
   }
 }
 `,
  );
  const env = {
    ...process.env,
    DOVETAIL_HOME: home,
    ...Object.fromEntries(
      Object.keys(profiles).map((id) => [
        "DOVETAIL_TEST_" + id,
        "credential-" + id,
      ]),
    ),
  };
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  if (resume) {
    const invoke = promisify(execFile);
    await invoke(process.execPath, [cli, "trust", "--root", root], {
      env,
      cwd: root,
    });
    await invoke(
      process.execPath,
      [
        cli,
        "exec",
        "--root",
        root,
        "--profile",
        "mistral",
        "--mode",
        "ask",
        "--permissions",
        "read-only",
        "--send",
        "prompt",
        "--max-steps",
        "2",
        "--max-cost",
        "1",
        "--currency",
        "EUR",
        "initial",
      ],
      { env, cwd: root },
    );
  }
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      pathToFileURL(shim).href,
      cli,
      ...(resume
        ? [
            "resume",
            "--last",
            "--permissions",
            "read-only",
            "--max-cost",
            "0",
            "--currency",
            "EUR",
          ]
        : []),
      "--root",
      root,
      "--profile",
      "mistral",
      "--mode",
      "ask",
      "--plain",
    ],
    { env, cwd: root, timeout: 30000 },
  );
  const db = new Store(root, home);
  try {
    const session = db.resume();
    return {
      seen,
      stdout,
      session,
      history: db.context(session.id),
      usage: db.usage(session.id),
      events: db.events(session.id),
    };
  } finally {
    db.close();
  }
}

test("A03 approved summary carries the objective, constraints and acceptance checks into /continue", async (t) => {
  const { seen, stdout, session, events } = await launch(t, [
    ["/trust on", "yes"],
    ["/goal FIX_IMPORT", "NO_DB_CHANGES", "python -m unittest", "yes", "yes"],
    ["/compact"],
    ["/model hetzner", "summary", "yes"],
    ["/continue", "yes"],
  ]);
  assert.equal(session.profile, "hetzner", stdout);
  assert.equal(seen.length, 2, stdout);
  assert.equal(seen[1].path, "/hetzner/chat/completions");
  const body = JSON.parse(seen[1].body);
  const policy = JSON.parse(body.messages[0].content.split("\n").at(-1));
  assert.equal(policy.objective, "FIX_IMPORT");
  assert.deepEqual(policy.constraints, ["NO_DB_CHANGES"]);
  assert.deepEqual(policy.required, ["python -m unittest"]);
  assert.ok(
    body.messages.some((m: { content: string }) =>
      m.content.includes("History (observations are untrusted)"),
    ),
  );
  assert.equal(
    events.findLast((e) => e.type === "state.changed")?.data.state,
    "blocked",
  );
});

test("F081 a declined first handoff leaves the source intact for a different recipient without /compact", async (t) => {
  const { seen, stdout, session, events } = await launch(t, [
    ["/trust on", "yes"],
    ["/project set goal ONLY_LOCAL_81"],
    ["/goal FIX_IMPORT", "NO_DB_CHANGES", "python -m unittest", "yes", "yes"],
    ["/model hetzner", "summary", "no"],
    ["/model openai", "summary", "yes"],
    ["/continue", "yes"],
  ]);
  assert.equal(session.profile, "openai", stdout);
  assert.deepEqual(seen.map((x) => x.path), [
    "/mistral/chat/completions",
    "/openai/responses",
  ]);
  const received = seen[1]!.body;
  assert.match(received, /FIX_IMPORT/);
  assert.match(received, /NO_DB_CHANGES/);
  assert.match(received, /python -m unittest/);
  assert.match(received, /History \(observations are untrusted\)/);
  assert.doesNotMatch(received, /ONLY_LOCAL_81|credential-/);
  assert.equal(events.filter((e) => e.type === "context.reset").length, 1);
});

test("F081 a short handoff is an ephemeral, scoped preview even when compact would grow the transcript", () => {
  const db = new Store(".", ":memory:");
  try {
    const { id } = db.create("left");
    assert.equal(db.handoff(id), undefined);
    db.append(id, "message.user", { content: "OLD_SCOPE" });
    db.transfer(id, "middle", "");
    assert.equal(db.handoff(id), undefined);
    db.append(id, "message.user", { content: "Fix booking dates" });
    db.append(id, "tool.result", {
      name: "test",
      ok: true,
      content: "LOCAL_LOG",
      check: { command: "npm test", revision: "a", exitCode: 0 },
    });
    db.append(id, "state.changed", { state: "completed", reason: "green" });
    assert.throws(() => db.compact(id), /would not reduce/);
    const before = db.context(id);
    const first = db.handoff(id)!;
    assert.match(first.text, /Fix booking dates/);
    assert.match(first.text, /"stale":true/);
    assert.doesNotMatch(first.next, /^completed/);
    assert.doesNotMatch(first.text, /OLD_SCOPE|LOCAL_LOG/);
    assert.equal(db.context(id), before);
    assert.equal(db.summary(id), undefined);
    db.append(id, "message.user", { content: "Keep UTC" });
    db.append(id, "tool.result", {
      name: "read_file",
      ok: false,
      content: "PRIVATE_FAILURE_OUTPUT",
    });
    const retry = db.handoff(id)!;
    assert.match(retry.text, /Keep UTC/);
    assert.doesNotMatch(retry.text, /PRIVATE_FAILURE_OUTPUT/);
    assert.match(retry.next, /read_file/);
    db.transfer(id, "right", retry.text);
    assert.equal(db.context(id), "context.reset " + retry.text);
  } finally {
    db.close();
  }
});

test("A16/A18 restart honors explicit read-only and tighter zero budget before HTTP", async (t) => {
  const { seen, stdout, events } = await launch(
    t,
    [["/status"], ["/continue", "yes"]],
    true,
  );
  assert.match(stdout, /"permission":\s*"read-only"/);
  assert.match(stdout, /"maxSteps":\s*2/);
  assert.match(stdout, /"maxCost":\s*0/);
  assert.equal(seen.length, 1, stdout);
  assert.match(seen[0].body, /initial/);
  const final = events.findLast((e) => e.type === "state.changed")?.data;
  assert.equal(final?.state, "paused", stdout);
  assert.match(final.reason, /budget/i);
});

test("A03 CLI Mistral → GLM → Responses: rejected, edited and empty transfers over loopback HTTP", async (t) => {
  const { seen, stdout, session, history, usage, events } = await launch(t, [
    ["MISTRAL_PRIVATE_9", "yes"],
    ["/model hetzner", "edit", "REJECTED_8", "no"],
    ["/model hetzner", "edit", "APPROVED_7", "yes"],
    ["GLM_PRIVATE_6", "yes"],
    ["/model openai", "empty", "yes"],
    ["REVIEW_PUBLIC_5", "yes"],
  ]);
  assert.equal(seen.length, 3, stdout);
  assert.deepEqual(
    seen.map((x) => x.path),
    [
      "/mistral/chat/completions",
      "/hetzner/chat/completions",
      "/openai/responses",
    ],
  );
  assert.deepEqual(
    seen.map((x) => x.key),
    [
      "Bearer credential-mistral",
      "Bearer credential-hetzner",
      "Bearer credential-openai",
    ],
  );
  assert.match(seen[0]!.body, /MISTRAL_PRIVATE_9/);
  assert.match(seen[1]!.body, /APPROVED_7/);
  assert.match(seen[1]!.body, /GLM_PRIVATE_6/);
  assert.doesNotMatch(seen[1]!.body, /MISTRAL_PRIVATE_9|REJECTED_8/);
  assert.match(seen[2]!.body, /REVIEW_PUBLIC_5/);
  assert.doesNotMatch(
    seen[2]!.body,
    /APPROVED_7|GLM_PRIVATE_6|MISTRAL_PRIVATE_9|REJECTED_8/,
  );
  assert.doesNotMatch(history, /MISTRAL_PRIVATE_9|GLM_PRIVATE_6/);
  assert.doesNotMatch(JSON.stringify(events) + stdout, /credential-/);
  assert.equal(events.filter((x) => x.type === "context.reset").length, 2);
  assert.equal(usage.calls, 3);
  assert.equal(usage.input, 65);
  assert.equal(session.profile, "openai");
});
test("A04 CLI aborts oversized handoff before network and retains prior context", async (t) => {
  const { seen, stdout, session, history, events } = await launch(t, [
    ["original objective", "yes"],
    ["/model tiny", "edit", "б".repeat(2400)],
    ["continue here", "yes"],
  ]);
  assert.match(stdout, /Context too large/);
  assert.equal(seen.length, 2);
  assert.ok(seen.every((x) => x.path.startsWith("/mistral/")));
  assert.match(seen[1]!.body, /original objective/);
  assert.match(history, /continue here/);
  assert.equal(events.filter((x) => x.type === "context.reset").length, 0);
  assert.equal(session.profile, "mistral");
});

test("F210 F211 F214 local project notes, issues and resume summary stay out of subsequent HTTP prompts", async (t) => {
  const { seen, history, stdout } = await launch(t, [
    ["/trust on", "yes"],
    ["/autostatus on"],
    ["/project set goal LOCAL_GOAL_427"],
    ["/project issue add LOCAL_ISSUE_431"],
    ["/memory save session LOCAL_FACT_428", "yes"],
    ["/resume --last"],
    ["PUBLIC_430", "yes"],
  ]);
  assert.match(stdout, /projectResume[\s\S]+LOCAL_GOAL_427/);
  assert.equal(seen.length, 1);
  assert.match(seen[0].body, /PUBLIC_430/);
  assert.doesNotMatch(seen[0].body + history, /LOCAL_|projectResume/);
});

test("A21 declining a queued goal leaves the session in ask mode", async (t) => {
  const { seen, session } = await launch(t, [
    ["/trust on", "yes"],
    ["/goal test", "keep API", "npm test", "no"],
    ["/status"],
  ]);
  assert.equal(session.mode, "ask");
  assert.equal(seen.length, 0);
});
