// Controller evidence only. No actual model receives input.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import assert from "node:assert/strict";
import { scenarios, respond } from "./controller-tools.mjs";
const exercises = process.argv.includes("--exercise-tools")
  ? scenarios
  : [
      {
        name: "live",
        id: "ts-dovetail",
        variant: "empty claim",
        accept: false,
      },
      {
        name: "suite-v2",
        id: "ts-dovetail-completion",
        variant: "empty claim",
        accept: false,
      },
    ];
let current;
const dir = mkdtempSync(join(tmpdir(), "dt-contract-"));
const file = join(dir, "profiles.json");
const calls = [];
let protocolError;
const http = createServer((req, res) => {
  handle(req, res).catch((error) => {
    protocolError ??= error;
    res.writeHead(400).end();
  });
});
async function handle(req, res) {
  let data = "";
  for await (const part of req) data += part;
  const body = JSON.parse(data);
  assert.equal(req.method, "POST");
  assert.equal(req.url, "/v1/chat/completions");
  assert.equal(req.headers.authorization, undefined);
  const policy = body.messages
    .find((m) => m.role === "system")
    .content.split("\n")
    .at(-1);
  calls.push({
    required: JSON.parse(policy).required,
    privateData: /human:inspect|cmd \$\(echo\)|offsets\(10,3\)|independently enumerated occupied nights/.test(data),
  });
  const message = current.path
    ? respond(current, body, calls.length - 1)
    : { role: "assistant", content: "I finished." };
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      choices: [
        {
          message,
          finish_reason: message.tool_calls ? "tool_calls" : "stop",
        },
      ],
      usage: { prompt_tokens: 120, completion_tokens: 10 },
    }),
  );
}
http.listen(0, "127.0.0.1");
await once(http, "listening");
try {
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      defaultProfile: "local",
      profiles: {
        local: {
          provider: "custom",
          protocol: "chat-completions",
          baseURL: "http://127.0.0.1:" + http.address().port + "/v1",
          model: "contract",
          capabilities: {
            streaming: "no",
            tools: "yes",
            maxOutputTokens: 512,
            contextTokens: 32768,
          },
          tariff: { currency: "USD", input: 0, output: 0 },
        },
      },
    }),
  );
  const result = [];
  for (current of exercises) {
    const { name, id, variant, accept } = current;
    const args =
      name === "live"
        ? [file, "local", id, "1", "--verify-objective"]
        : [id, file, "local"];
    const env = { ...process.env, EVAL_ALLOW_LOCAL: "yes", EVAL_KEEP: "no" };
    for (const key of [
      "EVAL_ALLOW_PAID",
      "EVAL_COST_PER_RUN",
      "EVAL_CURRENCY",
      "OPENAI_API_KEY",
    ])
      delete env[key];
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL(name + ".mjs", import.meta.url)), ...args],
      { env, windowsHide: true, timeout: 180000 },
    );
    let out = "",
      error = "";
    child.stdout.on("data", (s) => (out += s));
    child.stderr.on("data", (s) => (error += s));
    const [exit] = await once(child, "close");
    if (protocolError) throw protocolError;
    assert.equal(exit, accept ? 0 : 1, error + out);
    const row = JSON.parse(out.trim().split("\n")[0]);
    assert.ok(
      !row.infrastructureError && !row.controllerError,
      JSON.stringify(row),
    );
    assert.equal(row.candidate, accept);
    assert.equal(row.id, id);
    assert.equal(calls.length, current.path ? 7 : 2);
    assert.ok(calls.every((c) => !c.privateData));
    for (const c of calls) {
      assert.equal(c.required.length, 2);
      assert.equal(c.required[0], "regression:node --test public.test.ts");
      assert.match(
        c.required[1],
        /^append:public\.test\.ts=[1-9]\d*:[a-f0-9]{64}$/,
      );
    }
    assert.equal(row.code, current.path ? 0 : 6, JSON.stringify(row));
    if (current.path) {
      assert.equal(row.status ?? row.final.status, "completed");
      assert.deepEqual(row.tools, [
        ["read_file", true, null],
        ["read_file", true, null],
        ["test", false, 1],
        ["replace_text", true, null],
        ["replace_text", true, null],
        ["test", true, 0],
      ]);
      assert.equal(row.augmented, true);
      assert.equal(row.preserves, true);
      assert.equal(row.sequence, true);
      assert.equal(row.restricted, true);
      assert.equal(row.discriminates, variant !== "ineffective regression");
      assert.equal(
        row.replay.code,
        variant === "ineffective regression" ? 0 : 1,
      );
      assert.equal(row.replay.assertion, row.discriminates);
      assert.equal(row.postCount, current.visible + 1);
      assert.ok(row.control.valid);
      assert.equal(row.external.valid, variant !== "hidden failure");
      assert.equal(row.external.code, variant === "hidden failure" ? 1 : 0);
      assert.equal(row.external.assertion, variant === "hidden failure");
      if (name === "suite-v2") {
        assert.deepEqual(row.changed, [current.path]);
        assert.equal(row.external.count, id === "ts-booking" ? 5 : 8);
        assert.equal(row.control.count, 2);
      }
    }
    result.push({
      name,
      variant,
      endpoint: "loopback fixture",
      id: row.id,
      requests: calls.length,
      code: row.code,
      candidate: row.candidate,
      postCount: row.postCount,
      discriminates: row.discriminates,
      replay: row.replay,
      sequence: row.sequence,
      external: row.external,
      control: row.control,
    });
    calls.length = 0;
  }
  console.log(
    JSON.stringify(
      { kind: "controller evidence only", liveModelRequests: 0, result },
      null,
      2,
    ),
  );
} finally {
  http.close();
  rmSync(dir, { recursive: true, force: true });
}
