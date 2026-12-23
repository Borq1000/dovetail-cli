import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

test("Live harness contract only • exact URL, budget, synthetic HTTP challenge, patch and retest", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dovetail-contract-"));
  let n = 0;
  const server = createServer(async (req, res) => {
    n++;
    if (req.url === "/models")
      return res.end(JSON.stringify({ data: [{ id: "controlled" }] }));
    let text = "";
    for await (const b of req) text += b;
    const body = JSON.parse(text);
    const call = (name: string, args: unknown) => ({
      tool_calls: [
        {
          index: 0,
          id: "id" + n,
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    });
    const delta =
      n === 2
        ? call("echo_nonce", {
            nonce: body.messages[0].content
              .split("with nonce ")[1]
              .split(" ")[0],
          })
        : n === 3
          ? { content: body.messages.at(-1).content }
          : n === 4 || n === 7
            ? call("check_rates", {})
            : n === 5
              ? call("read_file", { path: "rates.json" })
              : n === 6
                ? call("replace_text", {
                    path: "rates.json",
                    old: "0.15",
                    new: "15",
                  })
                : { content: "done" };
    const data = {
      choices: [{ delta, finish_reason: "stop" }],
      usage: { prompt_tokens: 120, completion_tokens: 10 },
    };
    res.end("data: " + JSON.stringify(data) + "\n\ndata: [DONE]\n\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const baseURL =
    "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const profile = {
    provider: "custom",
    model: "controlled",
    protocol: "chat-completions",
    baseURL,
    tariff: {
      source: "mock",
      version: "1",
      currency: "EUR",
      input: 2,
      output: 8,
    },
  };
  const path = join(dir, "profiles.json");
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      defaultProfile: "fixture",
      profiles: { fixture: profile },
    }),
  );
  async function run(
    expected: number,
    url: string,
    budget: string,
    allow = true,
  ) {
    const script = fileURLToPath(
      new URL("../../scripts/live.mjs", import.meta.url),
    );
    const p = spawn(
      process.execPath,
      [
        script,
        "--profile",
        "fixture",
        "--profiles",
        path,
        "--confirm-url",
        url,
        "--max-cost",
        budget,
        "--currency",
        "EUR",
        ...(allow ? ["--allow-live"] : []),
      ],
      {
        env: { ...process.env, TEMP: dir, TMPDIR: dir, TMP: dir },
        timeout: 20000,
      },
    );
    let text = "",
      err = "";
    p.stdout.setEncoding("utf8").on("data", (s) => (text += s));
    p.stderr.setEncoding("utf8").on("data", (s) => (err += s));
    const exit = await new Promise((r) => p.once("close", r));
    assert.equal(exit, expected, text + err);
    if (text) {
      const report = JSON.parse(text);
      assert.equal(report.ok, expected === 0);
      assert.equal(resolve(report.folder, ".."), resolve(dir));
      if (expected === 0) {
        assert.deepEqual(report.actions.map((a: {name:string}) => a.name),
          ["check_rates","read_file","replace_text","check_rates"]);
        assert.deepEqual(report.actions[0].check,report.before);
        assert.deepEqual(report.actions[3].check,report.after);
        assert.equal(report.before.exitCode, 1);
        assert.equal(report.after.exitCode, 0);
        assert.equal(report.usage.pending, 0);
      }
    }
  }
  await run(1, baseURL, "1", false);
  await run(1, baseURL + "/other", "1");
  await run(1, baseURL, "0");
  assert.equal(n, 0);
  await run(0, baseURL, "1");
  assert.equal(n, 8);
});
