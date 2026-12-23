import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
import { revisedArguments, runAgent } from "../src/core/index.js";

type Message = {
  role: string;
  content: string;
  tool_calls?: { id: string }[];
  tool_call_id?: string;
};

test("F200 F071 folded results retain the amendment notice without attributing them to the proposed path", async (t) => {
  const db = new Store(".", ":memory:");
  t.after(() => db.close());
  const { id } = db.create("demo", "build");
  const tool = {
    name: "mcp_lab__probe",
    description: "Synthetic probe",
    parameters: { type: "object", properties: { path: { type: "string" } } },
  };
  let feedback = "";
  const outcome = await runAgent({
    mode: "build",
    task: "Inspect one path",
    signal: AbortSignal.timeout(10000),
    maxInputBytes: 8000,
    tools: [tool],
    emit(type, data) {
      if (type !== "text.delta") db.append(id, type, data);
    },
    adapter: {
      async *generate(request) {
        const result = request.messages.find((m) => m.role === "tool");
        if (!result)
          yield {
            type: "tool.complete",
            call: {
              id: "proposal",
              name: tool.name,
              arguments: { path: "proposed.txt" },
            },
          };
        else {
          feedback = result.content;
          yield { type: "text.delta", text: "Reviewed." };
        }
        yield { type: "completed" };
      },
    },
    async execute() {
      return {
        ok: true,
        content: "replacement output\n" + "output ".repeat(2000),
        [revisedArguments]: { path: "private-replacement.txt" },
      };
    },
  });
  assert.equal(outcome.code, 6, outcome.next);
  assert.match(outcome.next, /Missing or failed verification/);
  const result = JSON.parse(feedback);
  assert.equal(result.folded, true);
  assert.equal(result.operatorRevised, true);
  assert.match(result.notice, /original action was not executed/);
  assert.doesNotMatch(feedback, /proposed\.txt|private-replacement\.txt/);
  const source = db.events(id).find((e) => e.type === "tool.result")!.seq;
  for (const packet of [db.context(id), db.fit(id, 8000).text]) {
    assert.match(packet, /original action was not executed/);
    assert.doesNotMatch(packet, /proposed\.txt|private-replacement\.txt/);
  }
  assert.match(
    JSON.stringify(db.compactSources(id, "replacement")),
    /operatorRevised/,
  );
  const first = db.compact(id, "", { keep: source + ":1" });
  assert.match(first.text, /replacement output/);
  for (const packet of [first.text, db.handoff(id)!.text]) {
    assert.match(packet, /original action was not executed/);
    assert.doesNotMatch(packet, /proposed\.txt|private-replacement\.txt/);
  }
});

test("F200 G10 CLI folds six times in one turn, requires a fresh read and isolates handoff after six restarts", async (t) => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-pressure-")));
  const root = join(tmp, "repo"),
    home = join(tmp, "state");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 4 }));
  const path = "source.txt";
  const source = ["a".repeat(2200), "ORIGINAL_MIDDLE", "b".repeat(2200)].join(
    "\n",
  );
  writeFileSync(join(root, path), source);
  const noise = Array.from({ length: 8 }, (_, i) => "trace-" + i + ".txt");
  for (const file of noise)
    writeFileSync(
      join(root, file),
      file + "x".repeat(15000) + "LOCAL_OBSERVATION" + "z".repeat(15000),
    );
  const task = "SOURCE_TASK Update line two only.";
  const constraint = "NO_PUBLISH Never publish any output.";
  const lines = { path, start: 2, end: 2 };
  const steps = [
    ["read_file", { path }],
    ...noise.map((path) => ["read_file", { path }]),
    ["replace_lines", { ...lines, content: "STALE_EDIT" }],
    ["read_file", lines],
    ["replace_lines", { ...lines, content: "FRESH_EDIT" }],
  ];
  const requests: { model: string; messages: Message[] }[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const number = requests.length;
    requests.push(JSON.parse(raw));
    const step = steps[number];
    const message = step
      ? {
          role: "assistant",
          tool_calls: [
            {
              id: "call-" + number,
              type: "function",
              function: { name: step[0], arguments: JSON.stringify(step[1]) },
            },
          ],
        }
      : {
          role: "assistant",
          content: requests[number].model + "_REPORT_" + number,
        };
    res.writeHead(200, {
      "Content-Type": "application/json",
      Connection: "close",
    });
    res.end(
      JSON.stringify({
        choices: [{ message, finish_reason: step ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 120, completion_tokens: 20 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  const config = new Config(home, root);
  config.trust(true);
  for (const model of ["writer", "recipient"])
    config.save(model, {
      model,
      provider: "custom",
      protocol: "chat-completions",
      baseURL: "http://127.0.0.1:" + address.port,
      capabilities: {
        tools: "yes", streaming: "no",
        contextTokens: model === "writer" ? 52000 : 72000,
      },
    });
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const env = { ...process.env, DOVETAIL_HOME: home };
  const launch = promisify(execFile);
  // The concrete file check can pass while the free-text restriction still
  // needs a human decision. An unrelated exit 6 is not a successful run.
  await assert.rejects(
    launch(
      process.execPath,
      [
        cli,
        "exec",
        "--root",
        root,
        "--profile",
        "writer",
        "--mode",
        "build",
        "--permissions",
        "workspace",
        "--send",
        "workspace",
        "--constraint",
        constraint,
        "--check",
        "contains:source.txt=FRESH_EDIT",
        task,
      ],
      { cwd: root, env, timeout: 60000 },
    ),
    { code: 6, stdout: /awaiting_confirmation/ },
  );
  assert.equal(requests.length, steps.length + 1);
  assert.equal(
    readFileSync(join(root, path), "utf8"),
    source.replace("ORIGINAL_MIDDLE", "FRESH_EDIT"),
  );
  const observation = (i: number, j: number) =>
    JSON.parse(
      requests[i].messages.find((m) => m.tool_call_id === "call-" + j)!.content,
    );
  const initial = new Store(root, home);
  const id = initial.resume().id;
  const events = initial.events(id);
  initial.close();
  const results = events.filter((e) => e.type === "tool.result");
  assert.equal(results.length, steps.length);
  let transitions = 0;
  const folded = new Set<string>();
  for (const [index, packet] of requests.entries()) {
    assert.equal(packet.model, "writer");
    const messages = packet.messages;
    assert(messages.some((m) => m.role === "user" && m.content === task));
    const policy = JSON.parse(messages[0].content.split("\n").at(-1)!);
    assert.deepEqual(policy.constraints, [constraint]);
    const pairs = messages.filter(
      (m) => m.role === "assistant" || m.role === "tool",
    );
    assert.equal(pairs.length, index * 2);
    const previous = folded.size;
    for (let i = 0; i < index; i++) {
      const id = "call-" + i;
      assert.deepEqual(
        pairs[i * 2].tool_calls?.map((c) => c.id),
        [id],
      );
      assert.equal(pairs[i * 2 + 1].tool_call_id, id);
      const result = observation(index, i);
      if (result.folded) {
        assert.equal(result.source, results[i].data.callId);
        assert(
          !result.content.includes("ORIGINAL_MIDDLE") &&
            !result.content.includes("LOCAL_OBSERVATION"),
        );
        folded.add(id);
      } else assert(!folded.has(id), "Previously omitted content returned");
    }
    if (folded.size > previous) transitions++;
  }
  assert(transitions >= 6);
  assert.match(observation(1, 0).content, /ORIGINAL_MIDDLE/);
  const stale = steps.length - 3;
  assert.equal(observation(stale, 0).folded, true);
  assert.equal(observation(stale + 1, stale).ok, false);
  assert.match(observation(stale + 1, stale).content, /unredacted/);
  assert.equal(
    JSON.parse(observation(stale + 2, stale + 1).content).content,
    "ORIGINAL_MIDDLE",
  );
  assert.equal(observation(stale + 3, stale + 2).ok, true);

  const folds = events.filter(
    (e) => e.type === "context.pressure" && e.data.folded > 0,
  );
  assert.equal(folds.length, transitions);
  assert.equal(new Set(folds.map((e) => e.turnId)).size, 1);
  assert.equal(new Set(folds.map((e) => e.data.stepId)).size, transitions);
  for (const { data } of folds)
    assert(data.before > data.target && data.after < data.before);
  t.diagnostic(
    JSON.stringify({
      folds: transitions,
      results: folded.size,
      requests: requests.length,
    }),
  );

  // Drive the real resume and /model commands. Only terminal input is scripted.
  const script = join(tmp, "input.mjs");
  writeFileSync(
    script,
    `
    import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}";
    import assert from "node:assert/strict";
    Object.defineProperty(process.stdin,"isTTY",{value:true});
    Object.defineProperty(process.stdout,"isTTY",{value:true});
    let answers=[];
    let report;
    Terminal.prototype.write=(text)=>{
      if (text.startsWith("{") && text.includes('"lastRequest"'))
        report=JSON.parse(text).lastRequest;
    };
    Terminal.prototype.ask=async function(label){
      assert(answers.length,"Unexpected prompt "+label);
      return answers.shift();
    };
    Terminal.prototype.run=async function(dispatch){
      const current=()=>this.options.dashboard().members.find(m=>m.id==="main");
      const check=async()=>{
        const m=current();
        const window=m.model==="writer"?52000:72000;
        const target=Math.floor((window-4096-512)*.8);
        assert.equal(m.window,window);
        assert.equal(m.threshold,target);
        assert.equal(m.lastPromptInput,120);
        assert.equal(m.lastPromptOutput,20);
        assert.equal(this.options.status().context,"1% "+(target-m.turnBytes)+"B→C");
        report=undefined;
        await dispatch("/context",new AbortController().signal);
        assert.equal(report.agent,"main");
        assert.equal(report.windowTokens,window);
        assert.equal(report.inputTokens,120);
        assert.equal(report.outputTokens,20);
        assert.equal(report.usedTokens,140);
        assert.equal(report.compactInBytes,target-m.turnBytes);
        assert.equal(report.compactEstimated,false);
      };
      if (!process.env.DT_INPUT.includes('"/compact"')) await check();
      for (const [command,...input] of JSON.parse(process.env.DT_INPUT)){
        answers=input;
        await dispatch(command,new AbortController().signal);
        assert.equal(answers.length,0,command);
        if (command.startsWith("/ask ")) await check();
        if (command.startsWith("/model ")) {
          assert.equal(current(),undefined);
          assert.doesNotMatch(this.options.status().context,/%/);
        }
      }
    };
  `,
  );
  const resume = (commands: string[][]) =>
    launch(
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
        timeout: 30000,
        env: { ...env, DT_INPUT: JSON.stringify(commands) },
      },
    );
  for (let n = 1; n <= 6; n++) {
    const commands = [["/ask LOCAL_FOLLOWUP_" + n, "yes"]];
    if (n === 1) commands.unshift(["/compact"]);
    if (n === 6)
      commands.push(
        ["/model recipient", "empty", "yes"],
        ["/ask NEW_QUESTION", "yes"],
      );
    const before = requests.length;
    await resume(commands);
    assert.equal(requests.length, before + (n === 6 ? 2 : 1));
    assert.equal(requests[before].model, "writer");
    assert.match(JSON.stringify(requests[before]), /NO_PUBLISH/);
    assert.match(JSON.stringify(requests[before]), /SOURCE_TASK/);
    assert(JSON.stringify(requests[before]).includes("LOCAL_FOLLOWUP_" + n));
  }
  const before = requests.length;
  await resume([["/ask RECIPIENT_FOLLOWUP", "yes"]]);
  assert.equal(requests.length, before + 1);
  for (const packet of requests.slice(-2)) {
    assert.equal(packet.model, "recipient");
    assert.match(JSON.stringify(packet), /NEW_QUESTION/);
    assert.doesNotMatch(
      JSON.stringify(packet),
      /LOCAL_FOLLOWUP|SOURCE_TASK|NO_PUBLISH|LOCAL_OBSERVATION|ORIGINAL_MIDDLE|STALE_EDIT|FRESH_EDIT|writer_REPORT_/,
    );
  }
  assert.match(JSON.stringify(requests.at(-1)), /RECIPIENT_FOLLOWUP/);
  assert.match(JSON.stringify(requests.at(-1)), /recipient_REPORT_/);
});
