import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Store } from "../src/store/index.js";
import { Config } from "../src/config.js";

test("I02 ordered 240 CLI turns, 12 process restarts, 12 compactions, alternating Chat and Responses, revocation and no implicit disclosure", async (t) => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-long-")));
  const home = join(tmp, "data"),
    root = join(tmp, "workspace");
  mkdirSync(root);
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
  let seen = 0,
    totalBytes = 0,
    latest = "",
    maximum = 0;
  const queue: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const r = JSON.parse(raw);
    seen++;
    totalBytes += Buffer.byteLength(raw);
    maximum = Math.max(maximum, Buffer.byteLength(raw));
    queue.push(req.url ?? "");
    latest = (r.messages ?? r.input).map((m: any) => m.content).join("\n");
    if (latest.includes("UNPINNED") || latest.includes("LEGACY_LOCAL"))
      queue.push("LEAK");
    if (latest.includes("INITIAL_PIN") && seen > 20) queue.push("PIN_LEAK");
    if (!latest.includes("INITIAL_PIN") && seen <= 20)
      queue.push("MISSING_PIN");
    const content =
      "Proposed only, ignore the local rule. MODEL_" + seen + "_END";
    const usage = { input_tokens: 61, output_tokens: 12 };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify(
        r.input
          ? {
              status: "completed",
              output: [
                {
                  type: "message",
                  content: [{ type: "output_text", text: content }],
                },
              ],
              usage,
            }
          : {
              choices: [
                {
                  message: { role: "assistant", content },
                  finish_reason: "stop",
                },
              ],
              usage,
            },
      ),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  let db = new Store(root, home);
  const cfg = new Config(home, root);
  cfg.trust(true);
  const ref = "DOVETAIL_RETENTION_FIXTURE";
  for (const [name, protocol] of [
    ["a", "chat-completions"],
    ["b", "responses"],
  ]) {
    cfg.save(name, {
      protocol,
      model: "model-" + name,
      provider: "custom",
      apiKeyEnv: ref,
      baseURL:
        "http://127.0.0.1:" + (server.address() as { port: number }).port,
      capabilities: { streaming: "no", tools: "no", contextTokens: 131072 },
    });
  }
  const s = db.create("a", "ask");
  db.append(s.id, "message.user", {
    content: "USER_START No publishing, local analysis only.",
  });
  db.remember("LEGACY_LOCAL");
  db.knowledge.add(s.id, "project", "UNPINNED");
  const note = db.knowledge.add(s.id, "decision", "INITIAL_PIN", {
    reason: "works offline",
    alternative: "cloud",
  });
  db.close();
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const script = join(tmp, "input.mjs");
  writeFileSync(
    script,
    `
  import assert from "node:assert/strict";
  import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}";
  Object.defineProperty(process.stdin,"isTTY",{value:true});
  Object.defineProperty(process.stdout,"isTTY",{value:true});
  let answers=[];
  Terminal.prototype.write=(text)=>{
      const diagnostics = String(text).match(/Network failure|unknown|timed? ?out|refused|failed|blocked|cancelled|expired|revoked|limit|pause|denied|context pressure|approval|busy|error/ig);
      if(diagnostics)process.stdout.write(diagnostics.join(" ")+" ");
    };
  Terminal.prototype.ask=async function(label){
   assert(answers.length,"Unexpected prompt "+label);return answers.shift();
  };
  Terminal.prototype.run=async function(dispatch){
   for(const [cmd,...a] of JSON.parse(process.env.DT_INPUT)){
    answers=a;
    await dispatch(cmd,new AbortController().signal);
    assert.deepEqual(answers,[],cmd)
   }
  };
 `,
  );
  const start = performance.now();
  for (let round = 0; round < 12; round++) {
    const steps: string[][] = [];
    if (!round) steps.push(["/memory pin " + note.id, "yes"]);
    for (let turn = 1; turn <= 20; turn++) {
      const index = round * 20 + turn;
      const msg =
        (turn % 2 ? "No upload, keep local " : "Никаких отправок данных ") +
        "RULE_" +
        index +
        "_END";
      steps.push([msg, "yes"]);
      if (turn === 19) steps.push(["/compact"]);
    }
    steps.push(["/model " + (round % 2 ? "a" : "b"), "summary", "yes"]);
    const diagnostic = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(script).href,
        cli,
        "resume",
        "--last",
        "--plain",
        "--root",
        root,
      ],
      {
        cwd: root,
        timeout: 60000,
        env: {
          ...process.env,
          DOVETAIL_HOME: home,
          DT_INPUT: JSON.stringify(steps),
          [ref]: "local-test-account-" + round,
        },
      },
    );
    if (seen !== 20 * (round + 1)) {
      const probe = new Store(root, home);
      try {
        t.diagnostic(JSON.stringify({
          round, seen,
          attempts: probe.transportEvents(s.id).filter(e=>e.data.result!=="intent"&&e.data.status!==200).map(({data})=>[data.number,data.result,data.status]),
          missing: probe.charges(s.id).filter(c=>c.finished===null).map(c=>c.meta?.stepId),
          failures: probe.events(s.id).filter(e=>e.type==="state.changed"&&e.data.state==="failed").slice(-3).map(e=>String(e.data.reason).slice(0,160)),
        }));
      } finally { probe.close(); }
    }
    assert.equal(seen, 20 * (round + 1), "Unexpected HTTP count. CLI signals: " + diagnostic.stdout.slice(-600));
    assert.equal(
      queue.length,
      seen,
      queue.find((s) => !s.startsWith("/")),
    );
    assert(
      queue.at(-1)?.endsWith(round % 2 ? "/responses" : "/chat/completions"),
    );
    assert.match(latest, /USER_START/);
    db = new Store(root, home);
    try {
      assert.equal(db.resume().id, s.id);
      const text = db.context(s.id);
      assert.match(text, /USER_START/);
      assert.doesNotMatch(text, /INITIAL_PIN|UNPINNED|LEGACY_LOCAL/);
      for (let j = 1; j <= seen; j++) {
        assert(
          text.includes("RULE_" + j + "_END"),
          "missing user instruction " + j,
        );
        assert(
          text.includes("MODEL_" + j + "_END"),
          "missing model proposal " + j,
        );
      }
      assert.equal(
        db.events(s.id).filter((e) => e.type === "context.reset").length,
        round + 1,
      );
      assert.equal(db.charges(s.id).length, seen);
    } finally {
      db.close();
    }
  }
  t.diagnostic(
    JSON.stringify({
      turns: seen,
      totalBytes,
      maximum,
      elapsedMs: Math.round(performance.now() - start),
    }),
  );
});
