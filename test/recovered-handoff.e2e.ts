import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Config } from "../src/config.js";
import { revision } from "../src/evidence.js";
import { interactive } from "../src/interactive.js";
import { Store } from "../src/store/index.js";
import { Terminal } from "../src/tui/index.js";

test("F225 F141 reconciled raw handoff retires checks and automatic edits before the new recipient acts", async (t) => {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-recovered-")));
  const home = join(tmp, "home"),
    root = join(tmp, "project");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const packets: { model: string; messages: { content: string }[] }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const first = packets.push(JSON.parse(body)) === 1;
    const message = first
      ? {
          role: "assistant",
          tool_calls: [
            {
              id: "proposal",
              type: "function",
              function: {
                name: "create_file",
                arguments: JSON.stringify({
                  path: "proposal.txt",
                  content: "new",
                }),
              },
            },
          ],
        }
      : { role: "assistant", content: "Finished" };
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        choices: [{ message, finish_reason: first ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 60, completion_tokens: 8 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const db = new Store(root, home);
  t.after(() => {
    server.closeAllConnections();
    server.close();
    db.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  const config = new Config(home, root);
  config.trust(true);
  for (const model of ["original", "receiver"])
    config.save(model, {
      model,
      provider: "custom",
      protocol: "chat-completions",
      baseURL: "http://127.0.0.1:" + address.port,
      capabilities: { tools: "yes", streaming: "no", contextTokens: 65536 },
    });
  const session = db.create("original", "build");
  const source = join(root, "source.txt");
  writeFileSync(source, "v1");
  const check = {
    command: "node --test",
    revision: revision(root),
    exitCode: 0,
    summary: "PASS",
  };
  db.append(session.id, "goal.updated", {
    objective: "Check source",
    doneEvidence: [check],
    verification: { revision: check.revision },
  });
  db.append(session.id, "tool.result", {
    name: "test",
    ok: true,
    check,
    content: "PASS",
  });
  db.begin(session.id, "prior-op", {
    name: "create_file",
    paths: ["report.txt"],
  });
  for (const stream of [process.stdin, process.stdout]) {
    const desc = Object.getOwnPropertyDescriptor(stream, "isTTY");
    Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
    t.after(() => {
      if (desc) Object.defineProperty(stream, "isTTY", desc);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
  const output: string[] = [];
  t.mock.method(Terminal.prototype, "write", (text: string) =>
    output.push(text),
  );
  t.mock.method(Terminal.prototype, "editor", async (text: string) => text);
  t.mock.method(
    Terminal.prototype,
    "run",
    async function (this: Terminal, dispatch: Parameters<Terminal["run"]>[0]) {
      const command = async (text: string, ...answers: string[]) => {
        this.ask = async () => answers.shift() ?? "no";
        await dispatch(text, new AbortController().signal);
        assert.deepEqual(answers, [], text + output.join("\n").slice(-500));
      };
      await command("/continue", "yes", "CONFIRMED_NO_WRITE");
      await command("/permissions accept-edits");
      await command("/instructions PRIVATE_BEFORE_SWITCH", "yes");
      assert.equal(
        db.refreshEvidence(session.id, () => revision(root)),
        false,
      );
      assert.doesNotMatch(db.context(session.id), /"stale":true/);
      await command("/model receiver", "edit", "yes");
      writeFileSync(source, "v2");
      await command("Review this change", "workspace");
    },
  );
  await interactive({
    db,
    session,
    config,
    permission: "ask",
    plain: true,
    limits: { maxSteps: 3, maxActions: 3, timeoutMs: 20000 },
  });
  assert.equal(packets[0]?.model, "receiver", output.join("\n").slice(-900));
  const history = packets[0].messages.map((m) => m.content).join("\n");
  assert.match(history, /CONFIRMED_NO_WRITE/);
  assert.doesNotMatch(JSON.stringify(packets), /PRIVATE_BEFORE_SWITCH/);
  assert.equal(existsSync(join(root, "proposal.txt")), false);
  assert.ok(
    db
      .events(session.id)
      .some(
        (e) =>
          e.type === "permission.decision" &&
          e.data.name === "create_file" &&
          !e.data.approved,
      ),
  );
  assert.equal(history.match(/"stale":true/g)?.length, 3, history);
  assert.deepEqual(
    db.events(session.id).find((e) => e.type === "tool.result")?.data.check,
    check,
  );
});
