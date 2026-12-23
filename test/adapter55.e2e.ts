import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultPlan, instruction } from "../src/core/index.js";

test("F076 real CLI installs, connects and restarts a pinned JSON protocol", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "dt-adapter55-"));
  const root = join(tmp, "repo"),
    home = join(tmp, "state");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
  const requests: unknown[] = [];
  let valid = true;
  let replaceOnRetry = false;
  const server = createServer(async (req, res) => {
    let text = "";
    req.setEncoding("utf8");
    for await (const chunk of req) text += chunk;
    requests.push({
      path: req.url,
      method: req.method,
      auth: req.headers.authorization,
      type: req.headers["content-type"],
      body: JSON.parse(text),
    });
    if (replaceOnRetry) {
      replaceOnRetry = false;
      writeFileSync(path, other);
      return res.writeHead(429, { "Retry-After": "0" }).end();
    }
    if (requests.length === 1)
      return res.writeHead(429, { "Retry-After": "0" }).end();
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        final: valid,
        result: { reply: valid ? "Завершено" : "PARTIAL-CANARY" },
        counts: { read: 77, written: 9 },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const endpoint =
    "http://127.0.0.1:" +
    (server.address() as { port: number }).port +
    "/service/reply/";
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  async function run(...args: string[]) {
    const child = spawn(process.execPath, [cli, "--root", root, ...args], {
      cwd: root,
      timeout: 30000,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        DOVETAIL_HOME: home,
        DT_ADAPTER_KEY: "secret-canary",
      },
    });
    let out = "",
      err = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (err += chunk));
    const [code] = await once(child, "close");
    assert.doesNotMatch(out + err, /secret-canary|PARTIAL-CANARY/);
    return { code, out, err };
  }
  const name = "json-orbit";
  const source = JSON.stringify({
    version: 1,
    protocol: name,
    request: {
      model: "route.id",
      messages: "data.turns",
      maxOutputTokens: "data.limit",
    },
    response: {
      text: "result.reply",
      completed: "final",
      input: "counts.read",
      output: "counts.written",
    },
  });
  const other = source.replace("data.turns", "data.other");
  const path = join(home, "adapters", name + ".json");
  writeFileSync(join(root, "orbit.json"), source);
  const install = () => run("adapter", "install", "orbit.json");
  const race = await Promise.all([install(), install()]);
  assert.deepEqual(
    race.map((r) => r.code).sort(),
    [0, 2],
    JSON.stringify(race),
  );
  assert.match(race.find((r) => r.code === 2)!.err, /already installed/);
  const sha256 = createHash("sha256").update(source).digest("hex");
  assert.deepEqual(JSON.parse(race.find((r) => r.code === 0)!.out), {
    protocol: name,
    sha256,
  });
  writeFileSync(join(root, "orbit.json"), other);
  assert.match((await install()).err, /already installed/);
  assert.equal(readFileSync(path, "utf8"), source);
  const connect = (url: string) =>
    run("adapter", "connect", name, "local/small", url, "--profile", "orbit");
  const connected = await connect(endpoint);
  assert.equal(connected.code, 0, connected.err);
  assert.match((await connect(endpoint + "other")).err, /new profile ID/);
  const profilesFile = join(home, "profiles.json");
  const profiles = JSON.parse(readFileSync(profilesFile, "utf8"));
  assert.deepEqual(profiles.profiles.orbit, {
    protocol: name + "@" + sha256,
    provider: name,
    model: "local/small",
    baseURL: endpoint,
  });
  profiles.profiles.orbit.capabilities = { maxOutputTokens: 111 };
  profiles.profiles.orbit.tariff = { currency: "EUR", input: 2, output: 7 };
  writeFileSync(profilesFile, JSON.stringify(profiles));
  assert.equal((await run("trust")).code, 0);
  const exec = (...args: string[]) =>
    run(
      "exec",
      "--profile",
      "orbit",
      "--mode",
      "ask",
      "--permissions",
      "read-only",
      "--json",
      ...args,
      "Привет",
    );
  assert.notEqual((await exec()).code, 0);
  const denied = await exec(
    "--send",
    "prompt",
    "--max-cost",
    "0",
    "--currency",
    "EUR",
  );
  assert.notEqual(denied.code, 0);
  assert.match(denied.out, /budget/i);
  assert.equal(requests.length, 0);
  const ok = await exec("--send", "prompt");
  assert.equal(ok.code, 0, ok.out + ok.err);
  const events = ok.out
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(
    events.find((e) => e.type === "message.assistant").data.content,
    "Завершено",
  );
  const usage = events.at(-1).data.usage;
  assert.deepEqual([usage.httpAttempts, usage.retries], [2, 1]);
  assert.deepEqual(usage.byCurrency.EUR, {
    spentMicros: 217,
    reservedMicros: 0,
  });
  assert.deepEqual(
    [usage.input, usage.output, usage.calls, usage.pending],
    [77, 9, 1, 0],
  );
  const expected = {
    method: "POST",
    path: "/service/reply/",
    auth: undefined,
    type: "application/json",
    body: {
      route: { id: "local/small" },
      data: {
        limit: 111,
        turns: [
          {
            role: "system",
            content:
              instruction("ask", []) +
              "\n" +
              JSON.stringify({
                mode: "ask",
                constraints: [],
                required: [],
                plan: defaultPlan("ask"),
              }),
          },
          { role: "user", content: "Привет" },
        ],
      },
    },
  };
  assert.deepEqual(requests, [expected, expected]);
  // Changing the file during backoff cannot switch the mapping or retry
  // under the edition approved for the previous request.
  replaceOnRetry = true;
  const revoked = await exec("--send", "prompt");
  assert.notEqual(revoked.code, 0);
  assert.match(revoked.out, /adapter missing or changed before dispatch/);
  assert.equal(requests.length, 3);
  const refusal = JSON.parse(revoked.out.trim().split("\n").at(-1)!).data.usage;
  assert.deepEqual([refusal.pending, refusal.rejected], [0, 1]);
  const changed = await exec("--send", "prompt");
  assert.match(changed.err, /adapter changed/);
  assert.equal(requests.length, 3);
  writeFileSync(path, source);
  valid = false;
  const bad = await exec("--send", "prompt");
  assert.notEqual(bad.code, 0);
  assert.equal(requests.length, 4);
  assert.equal(
    JSON.parse(bad.out.trim().split("\n").at(-1)!).data.usage.pending,
    1,
  );
});
