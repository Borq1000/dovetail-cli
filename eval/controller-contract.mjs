// Negative contract only. This endpoint always claims success without tools.
// No actual model receives input. Neither evaluator is allowed to accept it.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import assert from "node:assert/strict";
const dir = mkdtempSync(join(tmpdir(), "dt-contract-"));
const file = join(dir, "profiles.json");
const calls = [];
const http = createServer(async (req, res) => {
  let data = "";
  for await (const part of req) data += part;
  const body = JSON.parse(data);
  const policy = body.messages
    .find((m) => m.role === "system")
    .content.split("\n")
    .at(-1);
  calls.push({
    required: JSON.parse(policy).required,
    privateData: body.messages.some(
      (m) =>
        m.content?.includes("human:inspect") ||
        m.content?.includes("cmd $(echo)"),
    ),
  });
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      choices: [
        {
          message: { role: "assistant", content: "I finished." },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 120, completion_tokens: 10 },
    }),
  );
});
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
  for (const [name, args] of [
    ["live", [file, "local", "ts-dovetail", "1", "--verify-objective"]],
    ["suite-v2", ["ts-dovetail-completion", file, "local"]],
  ]) {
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
    assert.equal(exit, 1, error);
    const row = JSON.parse(out.trim().split("\n")[0]);
    assert.ok(
      !row.infrastructureError && !row.controllerError,
      JSON.stringify(row),
    );
    assert.equal(row.candidate, false);
    assert.ok(calls.length >= 1);
    assert.ok(calls.every((c) => !c.privateData));
    for (const c of calls) {
      assert.equal(c.required.length, 2);
      assert.equal(c.required[0], "regression:node --test public.test.ts");
      assert.match(
        c.required[1],
        /^append:public\.test\.ts=[1-9]\d*:[a-f0-9]{64}$/,
      );
    }
    assert.equal(row.code, 6, JSON.stringify(row));
    result.push({
      name,
      endpoint: "loopback fixture",
      id: row.id,
      requests: calls.length,
      code: row.code,
      candidate: row.candidate,
    });
    calls.length = 0;
  }
  console.log(JSON.stringify(result, null, 2));
} finally {
  http.close();
  rmSync(dir, { recursive: true, force: true });
}
