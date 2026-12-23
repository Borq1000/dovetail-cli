import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { join } from "node:path";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";

test("G07 G08 CLI strict refusal before transport, approved local contract, persistent controls and per-project usage", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dt-contract-"));
  const cwd = join(dir, "root");
  const home = join(dir, "state");
  mkdirSync(cwd);
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const options = {
    cwd,
    env: { ...process.env, DOVETAIL_HOME: home, NO_COLOR: "1" },
    timeout: 30000,
  };
  const invoke = promisify(execFile);
  const posts: any[] = [];
  const server = createServer(async (req, res) => {
    let bytes = "";
    for await (const chunk of req) bytes += chunk;
    res.setHeader("content-type", "application/json");
    if (req.url === "/models") {
      res.end(
        JSON.stringify({
          data: [
            {
              id: "foo",
              max_context_length: 12288,
              capabilities: { function_calling: false },
            },
          ],
        }),
      );
      return;
    }
    posts.push(JSON.parse(bytes));
    res.end(
      JSON.stringify({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 120, completion_tokens: 10 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseURL = "http://127.0.0.1:" + addr.port;
  await invoke(process.execPath, [cli, "trust", "--root", "."], options);
  const path = join(home, "profiles.json");
  const target = { protocol: "chat-completions", baseURL, model: "foo" };
  function save(strict: boolean) {
    const local = {
      ...target,
      provider: "custom",
      capabilities: { streaming: "no", tools: "no", effort: ["low", "medium"] },
      tariff: {
        currency: "USD",
        input: 1,
        output: 1,
        version: "fixture",
        source: "fixture contract",
        ...(strict
          ? {
              ceiling: {
                ...target,
                maxRequestMicros: 100000,
                expiresAt: "2099-01-01T00:00:00Z",
              },
            }
          : {}),
      },
    };
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        defaultProfile: "local",
        profiles: { local },
      }),
      { mode: 0o600 },
    );
  }
  save(false);
  const args = [
    cli,
    "exec",
    "--permissions",
    "read-only",
    "--mode",
    "ask",
    "--send",
    "prompt",
    "--max-cost",
    "0.1",
    "--currency",
    "USD",
    "--strict-budget",
    "--json",
    "ping",
  ];
  await assert.rejects(
    invoke(process.execPath, args, options),
    (e: any) => e.code === 4 && /ceiling/.test(e.stdout + e.stderr),
  );
  assert.equal(posts.length, 0);
  save(true);
  const result = await invoke(process.execPath, args, options);
  const end = JSON.parse(result.stdout.trim().split("\n").at(-1)!).data;
  assert.equal(end.usage.calls, 1);
  assert.equal(end.usage.cached, null);
  assert.equal(end.budget.spentMicros, 130);
  assert.equal(end.budget.strict, true);
  assert.equal(posts.length, 1);
  const input =
    "/profile favorite on\n/effort medium\n/models favorites\n/stats role\n/budget 2 USD\n/budget month 1\n/budget\n/exit\n";
  const out = spawnSync(process.execPath, [cli, "--plain"], {
    ...options,
    input,
    encoding: "utf8",
  });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  const profile = JSON.parse(readFileSync(path, "utf8")).profiles.local;
  assert.equal(profile.effort, "medium");
  assert.equal(profile.favorite, true);
  assert.match(out.stdout, /"spentMicros":\s*130/);
  assert.match(out.stdout, /"month":\s*1/);
  assert.equal(posts.length, 1);
});
