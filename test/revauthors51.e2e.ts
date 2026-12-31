import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../src/config.js";
import { revision } from "../src/evidence.js";
import { interactive } from "../src/interactive.js";
import { Board } from "../src/runtime/board.js";
import { AgentRegistry } from "../src/runtime/registry.js";
import { Store } from "../src/store/index.js";
import { Terminal } from "../src/tui/index.js";

test("F048 custom author retry rechecks role, read scope and write approval", (t) =>
  run(t, false));
test(
  "F048 custom author transfers only a tested scoped edit through both replays",
  {
    skip: !process.env.DOVETAIL_WORKER_TEST_IMAGE,
  },
  (t) => run(t, true),
);

async function run(t: TestContext, transfer: boolean) {
  const tmp = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-author-transfer-")),
  );
  const root = join(tmp, "project"),
    home = join(tmp, "state");
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 4 }));
  for (const dir of [root, home, join(root, "src")])
    mkdirSync(dir, { mode: 0o700 });
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
      cwd: root,
      windowsHide: true,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      },
    });
  git("init", "--template=", "-q");
  const target = "src/sum.cjs",
    sibling = "src/other.cjs";
  const suite = { executable: "node", argv: ["--test", "src/sum.test.cjs"] };
  const initial = "module.exports = (a,b) => a - b;\n";
  const dirty = initial + "// preserve unstaged work\n";
  const marker = "HIDDEN_FROM_PRIVATE_AUTHOR";
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  for (const file of [target, sibling])
    writeFileSync(join(root, file), initial);
  writeFileSync(join(root, "private.txt"), marker);
  // Distinguish the restricted author process from the full integration and
  // checkout replays without embedding the private marker in any test source.
  writeFileSync(
    join(root, "src/sum.test.cjs"),
    `
    const test = require("node:test");
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    const sum = require("./sum.cjs");
    const view = fs.existsSync("private.txt") ? fs.readFileSync("private.txt","utf8") : "SCOPED";
    test("addition " + view + " " + require("node:crypto").randomUUID(), () => {
      assert.equal(sum(2, 3), 5);
      assert.equal(sum(-1, 4), 3);
    });
  `,
  );
  git("add", "--", ".");
  const index = git("ls-files", "--stage");
  writeFileSync(join(root, target), dirty);
  const tools = ["read_file", "replace_text", "test"];
  const role = { profile: "worker", mode: "build", tools };
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({
      lang: "en",
      custom: { read: "allow", write: "ask", process: "allow" },
      customWorkers: ["author", "narrow"].map((agent) => ({
        ...role,
        agent,
        paths: [target, sibling],
      })),
      fileRules: [
        { operation: "edit_file", path: "src/**", decision: "allow" },
      ],
      processRules: [
        { tool: "test", ...suite, decision: "allow", worker: "ask" },
      ],
    }),
  );
  const config = new Config(home, root);
  config.trust(true);
  let calls = 0;
  const errors: string[] = [];
  let stage: "sibling" | "retry" = "sibling";
  const server = createServer(async (req, res) => {
    try {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      calls++;
      const body = JSON.parse(raw);
      assert.equal(req.url, "/chat/completions");
      assert.equal(body.model, "worker");
      assert.deepEqual(
        body.tools
          .map((x: { function: { name: string } }) => x.function.name)
          .sort(),
        tools,
      );
      assert(!raw.includes(marker));
      const receipts = body.messages.filter(
        (m: { role: string }) => m.role === "tool",
      );
      const path = stage === "sibling" ? sibling : target;
      const call = (name: string, args: object) => ({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_" + calls,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      });
      let message;
      if (!receipts.length) message = call("read_file", { path });
      else if (receipts.length === 1) {
        assert.match(receipts[0].content, /a - b/);
        if (stage === "retry")
          assert.match(receipts[0].content, /preserve unstaged work/);
        message = call("replace_text", { path, old: "a - b", new: "a + b" });
      } else if (stage === "retry" && transfer && receipts.length === 2) {
        message = call("test", suite);
      } else {
        if (stage === "retry" && transfer)
          assert.match(receipts.at(-1).content, /addition SCOPED/);
        message = { role: "assistant", content: "Worker report" };
      }
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          choices: [
            {
              message,
              finish_reason: "tool_calls" in message ? "tool_calls" : "stop",
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        }),
      );
    } catch (e) {
      errors.push(String(e));
      res.writeHead(400).end("Unexpected request");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  config.save("worker", {
    provider: "custom",
    protocol: "chat-completions",
    model: "worker",
    baseURL: "http://127.0.0.1:" + address.port,
    capabilities: {
      tools: "yes",
      streaming: "no",
      contextTokens: 65536,
      maxOutputTokens: 512,
    },
  });
  const registry = new AgentRegistry(config);
  for (const name of ["author", "narrow", "unlisted"]) {
    await registry.command(
      "create " +
        name +
        " " +
        JSON.stringify({
          ...role,
          instructions: "Fix addition and run the test",
          readPaths: name === "narrow" ? [sibling] : ["src"],
        }),
      async () => true,
    );
  }
  const db = new Store(root, home);
  const session = db.create("worker", "build");
  const job = () => new Board(db, session.id).list()[0];
  new Board(db, session.id).plan([
    {
      key: "sum",
      agent: "author",
      objective: "Fix addition",
      paths: [target],
      after: [],
    },
  ]);
  const priorImage = process.env.DOVETAIL_SANDBOX_IMAGE;
  if (transfer)
    process.env.DOVETAIL_SANDBOX_IMAGE =
      process.env.DOVETAIL_WORKER_TEST_IMAGE!;
  const shown: string[] = [];
  const merges: { before: string; preview?: string }[] = [];
  let editPrompts = 0,
    retryAt = 0;
  t.mock.method(Terminal.prototype, "write", (line: string) =>
    shown.push(line),
  );
  t.mock.method(
    Terminal.prototype,
    "run",
    async function (this: Terminal, dispatch: Parameters<Terminal["run"]>[0]) {
      const send = async (command: string) => {
        const start = shown.length;
        await dispatch(command, new AbortController().signal);
        return shown.slice(start).join("\n");
      };
      this.ask = async (label, _, options) => {
        if (db.events(session.id).at(-1)?.type === "worker.confirming")
          merges.push({ before: read(target), preview: shown.at(-1) });
        // The delegation preview also lists replace_text. Count only the
        // concrete worker action and verify the exact proposed change.
        const edit = /\nreplace_text (\{[^\n]+\})\n/.exec(options?.preview ?? "");
        if (edit) {
          assert(options?.owner && options.owner !== "main");
          assert.deepEqual(JSON.parse(edit[1]), {
            path: target,
            old: "a - b",
            new: "a + b",
          });
          editPrompts++;
          if (!transfer)
            await registry.command(
              'edit author {"readPaths":["src/other.cjs"]}',
              async () => true,
            );
        }
        if (label.includes("draft N"))
          return stage === "retry" && transfer ? "1" : "";
        return "yes";
      };
      await send("/team team");
      const denied = await send("/board run");
      assert.deepEqual(errors, []);
      assert.equal(job().state, "blocked", denied);
      assert.equal(editPrompts, 0);
      assert(
        db
          .events(session.id)
          .some(
            (e) =>
              e.type === "permission.worker" &&
              e.data.name === "replace_text" &&
              !e.data.approved &&
              e.data.reason === "fileRules",
          ),
        denied,
      );
      const blocked = job();
      assert.match(
        await send("/board retry sum narrow Recheck"),
        /outside approved read scope/i,
      );
      assert.match(
        await send("/board retry sum unlisted Recheck"),
        /Custom delegation denied/,
      );
      assert.deepEqual(job(), blocked);
      await send("/board retry sum author Edit sum only");
      assert.equal(job().state, "waiting");
      retryAt = calls;
      stage = "retry";
      await send("/board run");
    },
  );
  const streams = [process.stdin, process.stdout].map((stream) => ({
    stream,
    desc: Object.getOwnPropertyDescriptor(stream, "isTTY"),
  }));
  try {
    for (const { stream } of streams)
      Object.defineProperty(stream, "isTTY", {
        value: true,
        configurable: true,
      });
    await interactive({
      config,
      db,
      session,
      permission: "custom",
      plain: true,
      limits: { maxSteps: 6, maxActions: 8, timeoutMs: 90000 },
    });
    const info = shown.join("\n").slice(-5000);
    assert.deepEqual(errors, [], info);
    assert.equal(editPrompts, 1, info);
    assert.equal(job().tries, 2);
    assert.equal(read(sibling), initial);
    assert.equal(read("private.txt"), marker);
    assert.deepEqual(git("ls-files", "--stage"), index);
    assert.equal(db.usage(session.id).calls, calls);
    assert.equal(db.usage(session.id).pending, 0);
    assert.deepEqual(db.unknown(session.id), []);
    const events = db.events(session.id);
    const applied = events.find((e) => e.type === "worker.applied");
    if (!transfer) {
      assert.equal(calls - retryAt, 2, info);
      assert.equal(merges.length, 0);
      assert.equal(job().state, "blocked");
      assert.match(info, /roster changed/i);
      assert(!applied);
      assert(
        !events.some(
          (e) =>
            e.type === "permission.worker" &&
            e.data.name === "replace_text" &&
            e.data.approved,
        ),
      );
      assert.equal(read(target), dirty);
      return;
    }
    assert.equal(read(target), dirty.replace("a - b", "a + b"), info);
    assert.equal(calls - retryAt, 4);
    assert.equal(merges.length, 1);
    assert.equal(merges[0].before, dirty);
    assert.match(merges[0].preview ?? "", /a \+ b/);
    assert.equal(job().state, "reported", info);
    assert.deepEqual(job().report?.paths, [target]);
    assert(applied);
    const batch = events.filter((e) => e.data.batch === applied.data.batch);
    const candidate = batch.find((e) => e.type === "worker.candidate");
    const integration = batch.find((e) => e.type === "worker.check");
    const approved = batch.find((e) => e.type === "worker.approved");
    const rootCheck = batch.find(
      (e) => e.type === "tool.result" && e.data.scope === "root",
    );
    const result = batch.find((e) => e.type === "worker.result");
    assert(candidate && integration && approved && rootCheck && result);
    assert(
      candidate.seq < integration.seq &&
        integration.seq < approved.seq &&
        approved.seq < applied.seq &&
        applied.seq < rootCheck.seq &&
        rootCheck.seq < result.seq,
    );
    assert.equal(result.data.status, "verified");
    assert.deepEqual(
      batch
        .filter((e) => e.type === "runtime.approval" && e.data.approved)
        .map((e) => e.data.effect),
      ["write", "process"],
    );
    assert.equal(rootCheck.data.check.revision, revision(root));
    const replays = events.filter(
      (e) => e.type === "operation.finished" && e.data.result?.check,
    );
    assert.equal(replays.length, 2);
    assert(replays.every((e) => e.data.result.isolatedUnchanged));
    const checks = [
      candidate.data.checks[0],
      integration.data.check,
      rootCheck.data.check,
    ];
    const ids = checks.map((check, i) => {
      assert.equal(check.exitCode, 0);
      assert.equal(check.command, "node --test src/sum.test.cjs");
      const match = /addition (\w+) ([a-f0-9-]{36})/.exec(check.summary);
      assert(match, check.summary);
      assert.equal(match[1], i === 0 ? "SCOPED" : marker);
      return match[2];
    });
    assert.equal(new Set(ids).size, 3);
  } finally {
    for (const { stream, desc } of streams)
      if (desc) Object.defineProperty(stream, "isTTY", desc);
      else Reflect.deleteProperty(stream, "isTTY");
    if (priorImage === undefined) delete process.env.DOVETAIL_SANDBOX_IMAGE;
    else process.env.DOVETAIL_SANDBOX_IMAGE = priorImage;
    db.close();
  }
}
