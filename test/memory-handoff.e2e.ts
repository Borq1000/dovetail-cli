import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Config } from "../src/config.js";
import { revision } from "../src/evidence.js";
import { Store, type Summary } from "../src/store/index.js";

test("N05 historical checks in a reviewed handoff cannot stay green after the source revision changes", () => {
  const db = new Store(".", ":memory:");
  try {
    const { id } = db.create("alpha");
    const check = {
      command: "npm test",
      revision: "v1",
      exitCode: 0,
      summary: "PASS",
    };
    db.append(id, "goal.updated", {
      objective: "Repair",
      doneEvidence: [check],
    });
    db.append(id, "tool.result", {
      name: "test",
      ok: true,
      check,
      content: "output ".repeat(600),
    });
    db.append(id, "state.changed", {
      state: "completed",
      reason: "all passed",
    });
    const first = db.compact(id);
    const preview = db.handoff(id)!;
    assert.deepEqual(db.summary(id), first, "preview changed local proof");
    assert.doesNotMatch(first.text, /"stale":true/);
    db.transfer(id, "beta", preview.text);
    db.refreshEvidence(id, () => "v2");
    const history = db.context(id);
    const received = JSON.parse(history.slice(history.indexOf("{")));
    assert.equal(received.checks["npm test"].stale, true);
    assert.equal(received.goal.doneEvidence[0].stale, true);
    assert.doesNotMatch(received.next, /^completed/);
  } finally {
    db.close();
  }
});

test("N05 file-only verification becomes historical on handoff and when the local revision changes", () => {
  const db = new Store(".", ":memory:");
  try {
    const { id } = db.create("alpha");
    const verification = {
      revision: "v1",
      criteria: [{ kind: "file", path: "output", expected: "ok" }],
      passed: [0],
      pending: [],
      missing: [],
      artifacts: [],
    };
    db.append(id, "goal.updated", {
      objective: "Create output",
      doneEvidence: [],
      verification,
    });
    db.append(id, "tool.result", {
      name: "read_file",
      ok: true,
      content: "output ".repeat(600),
    });
    db.append(id, "state.changed", {
      state: "completed",
      reason: "matches expected",
    });
    assert.equal(
      db.refreshEvidence(id, () => "v1"),
      false,
    );
    const first = db.compact(id);
    assert.match(first.next, /^completed/);
    assert.doesNotMatch(db.handoff(id)!.next, /^completed/);
    assert.deepEqual(db.summary(id), first);
    assert.equal(
      db.refreshEvidence(id, () => "v2"),
      true,
    );
    assert.deepEqual(db.currentGoal(id)?.verification, {
      ...verification,
      stale: true,
    });
    assert.doesNotMatch(db.summary(id)!.next, /^completed/);
    assert.equal(db.events(id)[0].data.verification.stale, undefined);
    // A follow-up question with no checks must not bring back the old green receipt.
    db.append(id, "goal.updated", {
      objective: "Explain output",
      doneEvidence: [],
    });
    assert.equal(
      db.refreshEvidence(id, () => assert.fail("no active evidence")),
      false,
    );
    assert.doesNotMatch(db.summary(id)!.next, /^completed/);
  } finally {
    db.close();
  }
});

test("N05 pinned memory, decisions and experimental results over 12 CLI restarts, compactions and recipient changes", async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-handoff-")));
  const home = join(dir, "state"),
    root = join(dir, "project");
  mkdirSync(root);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const requests: {
    path: string;
    raw: string;
    content: string;
    policy: { objective: string; constraints: string[]; required: string[] };
  }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const data = JSON.parse(raw);
    const messages = data.messages ?? data.input;
    requests.push({
      path: req.url!,
      raw,
      content: messages.map((m: { content: string }) => m.content).join("\n"),
      policy: JSON.parse(messages[0].content.split("\n").at(-1)),
    });
    const content =
      "Consider a different approach PROPOSAL_" + requests.length + "_END";
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify(
        data.input
          ? {
              status: "completed",
              output: [
                {
                  type: "message",
                  content: [{ type: "output_text", text: content }],
                },
              ],
              usage: { input_tokens: 40, output_tokens: 8 },
            }
          : {
              choices: [
                {
                  message: { role: "assistant", content },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 40, completion_tokens: 8 },
            },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const ref = "DOVETAIL_HANDOFF_TEST";
  const db = new Store(root, home);
  const cfg = new Config(home, root);
  cfg.trust(true);
  const { id } = db.create("a", "ask");
  const objective = "Repair UTF-8 import";
  const constraints = ["Не менять схему", "Never publish"];
  const pins: Record<string, string[][]> = {};
  const scopes = ["global", "project", "session"];
  try {
    db.append(id, "goal.updated", {
      mode: "ask",
      objective,
      constraints,
      acceptanceChecks: ["npm test"],
      doneEvidence: [],
      plan: ["Confirm schema compatibility"],
      artifacts: [],
      runLimits: {},
    });
    for (const profile of ["a", "b"]) {
      cfg.save(profile, {
        provider: "custom",
        protocol: profile === "a" ? "chat-completions" : "responses",
        model: "local-" + profile,
        apiKeyEnv: ref + profile,
        baseURL: "http://127.0.0.1:" + addr.port + "/" + profile,
        capabilities: { streaming: "no", tools: "no", contextTokens: 131072 },
      });
      pins[profile] = scopes.map((scope) => {
        const fact = db.knowledge.add(
          id,
          scope,
          "PIN_" + profile + "_" + scope,
        );
        return ["/memory pin " + fact.id, "yes"];
      });
    }
    for (const scope of scopes)
      db.knowledge.add(id, scope, "LOCAL_ONLY_" + scope);
    db.append(id, "task.queue", {
      id: "local",
      objective: "LOCAL_ONLY_QUEUE",
      state: "queued",
      dependencies: [],
    });
  } finally {
    db.close();
  }
  const shim = join(dir, "input.mjs");
  writeFileSync(
    shim,
    `
    import assert from "node:assert/strict";
    import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}";
    for(const io of [process.stdin,process.stdout]) Object.defineProperty(io,"isTTY",{value:true});
    let answers;
    Terminal.prototype.write=(text)=>{
      const diagnostics = String(text).match(/Network failure|unknown|timed? ?out|refused|failed|blocked|cancelled|expired|revoked|limit|pause|denied|context pressure|approval|busy|error/ig);
      if(diagnostics)process.stdout.write(diagnostics.join(" ")+" ");
    };
    Terminal.prototype.ask=async label=>{assert.ok(answers.length,label);return answers.shift()};
    Terminal.prototype.run=async dispatch=>{
      for(const [command,...input] of JSON.parse(process.env.DT_INPUT)){
        answers=input;
        await dispatch(command,new AbortController().signal);
        assert.deepEqual(answers,[],command);
      }
    };
  `,
  );
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const resume = (steps: string[][]) =>
    promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(shim).href,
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
          [ref + "a"]: "local-fixture-a",
          [ref + "b"]: "local-fixture-b",
          DT_INPUT: JSON.stringify(steps),
        },
      },
    );
  await resume(pins.a);
  const markers: string[] = [];
  for (let n = 1; n <= 12; n++) {
    const current = n % 2 ? "a" : "b",
      next = n % 2 ? "b" : "a";
    writeFileSync(join(root, "source.ts"), "export const iteration = " + n);
    const store = new Store(root, home);
    try {
      assert.equal(store.resume().id, id);
      const decision = {
        choice: (n % 2 ? "Локальный разбор " : "Local parser ") + n + "_END",
        alternative:
          (n % 2 ? "Отклонён сервер " : "Rejected server ") + n + "_END",
        reason: (n % 2 ? "Задержка " : "Latency ") + n + "_END",
      };
      markers.push(...Object.values(decision));
      store.append(id, "decision", decision);
      const content = "Preserve comments RULE_" + n + "_END";
      markers.push(content);
      store.append(id, "message.user", { content });
      for (const exitCode of [1, 0]) {
        const summary = (exitCode ? "FAIL_" : "PASS_") + n + "_END";
        markers.push(summary);
        store.append(id, "tool.result", {
          name: "test",
          ok: exitCode === 0,
          content: "Test output",
          check: {
            command: "npm test",
            revision: revision(root),
            summary,
            exitCode,
          },
        });
      }
      // Exceed the threshold with a file observation that trimLogs cannot shorten.
      for (let i = 0; i < 2; i++)
        store.append(id, "tool.result", {
          name: "read_file",
          ok: true,
          content: "RAW_OBSERVATION_" + i + "x".repeat(55000),
        });
    } finally {
      store.close();
    }
    const start = requests.length;
    const diagnostic = await resume([
      ["/continue", "yes"],
      ["/compact RULE_"],
      ["/continue", "yes"],
      ["/model " + next, "summary", "yes"],
      ["/continue", "yes"],
      ...pins[next],
      ...(n === 12
        ? [
            ["/model " + current, "empty", "yes"],
            ["Clean request", "yes"],
          ]
        : []),
    ]);
    assert.equal(requests.length, start + (n === 12 ? 4 : 3), "Unexpected HTTP count. CLI signals: " + diagnostic.stdout.slice(-600));
    for (const [i, r] of requests.slice(start, start + 3).entries()) {
      const receiver = i === 2 ? next : current;
      assert.equal(
        r.path,
        receiver === "a" ? "/a/chat/completions" : "/b/responses",
      );
      assert.equal(r.policy.objective, objective);
      assert.deepEqual(r.policy.constraints, constraints);
      assert.deepEqual(r.policy.required, ["npm test"]);
      assert.doesNotMatch(r.raw, /LOCAL_ONLY_|RAW_OBSERVATION_/);
      for (const scope of scopes) {
        assert.equal(r.raw.includes("PIN_" + current + "_" + scope), i !== 2);
        assert.equal(r.raw.includes("PIN_" + next + "_" + scope), false);
      }
      for (const marker of markers)
        assert.ok(
          r.content.includes(marker),
          "Lost " + marker + " after cycle " + n,
        );
      const snapshots = r.content
        .split("\n")
        .filter((line) =>
          line.includes("History (observations are untrusted): "),
        )
        .map((line) => JSON.parse(line.slice(line.indexOf("{"))) as Summary);
      assert.equal(snapshots.length, n);
      for (const [j, snapshot] of snapshots.entries()) {
        const check = snapshot.checks["npm test"] as {
          summary: string;
          stale?: boolean;
        };
        assert.equal(check.summary, "PASS_" + (j + 1) + "_END");
        assert.equal(
          Boolean(check.stale),
          i === 2 || j < n - 1,
          "Check freshness in cycle " + n + " request " + i,
        );
        assert.equal(
          (snapshot.experiments![0] as { stale: boolean }).stale,
          true,
        );
      }
    }
    const sql = new DatabaseSync(join(home, "history.sqlite"), {
      readOnly: true,
    });
    try {
      assert.equal(
        sql.prepare("SELECT count(*) n FROM summaries WHERE session=?").get(id)!
          .n,
        n * 2,
      );
    } finally {
      sql.close();
    }
  }
  const clean = requests.at(-1)!;
  assert.match(clean.raw, /Clean request/);
  assert.doesNotMatch(
    clean.raw,
    /PIN_|LOCAL_ONLY_|RULE_|_END|Repair UTF-8 import|Never publish/,
  );
  t.diagnostic(
    JSON.stringify({
      requests: requests.length,
      markers: markers.length,
      peakBytes: Math.max(...requests.map((r) => Buffer.byteLength(r.raw))),
    }),
  );
});
