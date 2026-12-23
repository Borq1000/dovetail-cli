import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Keep the CLI, terminal decoder, prompts and dispatch intact. Supply raw
// keystrokes over pipes without requiring an OS-specific terminal driver.
const tty =
  "data:text/javascript," +
  encodeURIComponent(
    "process.stdin.isTTY = process.stdout.isTTY = true; process.stdin.setRawMode = () => {};",
  );
const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test("F075 F078 /connect, simultaneous creation, restart, exact recipients and controls, missing key", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "dt-connect-"));
  const cwd = join(temp, "project"),
    home = join(temp, "state");
  mkdirSync(cwd);
  mkdirSync(home, { mode: 0o700 });
  const keys = {
    DT_OLD_KEY: "local-old-secret-425",
    DT_NEW_KEY: "local-new-secret-596",
  };
  const requests: unknown[] = [];
  const streaming: boolean[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const { model, seed, temperature, stream } = JSON.parse(text || "{}");
    streaming.push(stream);
    const auth = req.headers.authorization;
    requests.push([req.method, req.url, auth, model, seed, temperature]);
    // Even a server reflecting credentials must not put them in the journal.
    const content = "reply-" + model + "-" + seed + " " + auth?.slice(7);
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [{ message: { content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    );
  });
  const cleanup: (() => Promise<void>)[] = [];
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await Promise.all(cleanup.map((stop) => stop()));
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const read = () =>
    JSON.parse(readFileSync(join(home, "profiles.json"), "utf8"));
  function checkSecrets(bytes: string | Buffer) {
    for (const value of Object.values(keys)) assert.ok(!bytes.includes(value));
  }
  async function launch(missing = false) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...keys,
      DOVETAIL_HOME: home,
    };
    if (missing) delete env.DT_NEW_KEY;
    const child = spawn(
      process.execPath,
      ["--import", tty, cli, "--plain", "--mode", "ask"],
      {
        cwd,
        env,
        timeout: 45000,
        windowsHide: true,
      },
    );
    const done = once(child, "close");
    cleanup.push(async () => {
      if (child.exitCode === null) child.kill();
      child.stdout.destroy();
      await done;
    });
    let errors = "";
    child.stderr.on("data", (chunk) => {
      errors += chunk;
    });
    const output = child.stdout.setEncoding("utf8")[Symbol.asyncIterator]();
    async function until(pattern: RegExp | string) {
      let text = "";
      while (
        !(typeof pattern === "string"
          ? text.endsWith(pattern)
          : pattern.test(text))
      ) {
        const next = await output.next();
        assert.ok(!next.done, text + errors);
        text += next.value;
      }
      checkSecrets(text);
      return text;
    }
    // Let each line echo before pressing Enter. A combined chunk is a paste.
    async function submit(line: string) {
      child.stdin.write(line);
      await until(line);
      child.stdin.write("\r");
    }
    async function enter(line?: string, prompt?: RegExp) {
      if (line !== undefined) await submit(line);
      const text = await until(/\n[›?] $/);
      assert.match(text, prompt ? /\n\? $/ : /\n› $/);
      if (prompt) assert.match(text, prompt);
      return text;
    }
    await enter();
    async function prepare(options?: object) {
      await enter("/connect custom --options", /URL \[/);
      await enter(url + "/new/v1", /API key ENV/);
      await enter("DT_NEW_KEY", /Model \[/);
      await enter("shared-model", /JSON/);
      if (options) await enter(JSON.stringify(options), /Profile \[/);
    }
    return {
      enter,
      prepare,
      async exit() {
        await submit("/exit");
        child.stdin.end();
        for await (const chunk of child.stdout) checkSecrets(chunk);
        assert.equal((await done)[0], 0, errors);
        checkSecrets(errors);
      },
    };
  }

  const first = await launch();
  await first.enter("/connect", /custom/);
  await first.enter("custom", /URL \[/);
  await first.enter(url + "/old/v1", /API key ENV/);
  await first.enter("DT_OLD_KEY", /Model \[/);
  await first.enter("older-model", /Profile \[/);
  await first.enter("legacy", /old\/v1/);
  await first.enter("y");
  assert.equal(read().defaultProfile, "legacy");
  assert.deepEqual(read().profiles.legacy.capabilities, {
    tools: "unknown",
    streaming: "unknown",
    streamingTools: "unknown",
    parallelTools: "unknown",
  });
  assert.match(await first.enter("/profile"), /"tools": false/);
  await first.enter("/connect --options", /ollama/);
  await first.enter("ollama", /URL \[/);
  await first.enter(url, /API key ENV/);
  await first.enter("DT_OLD_KEY", /Model \[/);
  await first.enter("local-only", /JSON/);
  await first.enter('{"capabilities":{"tools":"yes"}}', /Profile \[/);
  const preview = await first.enter("local", /"tools": "yes"/);
  assert.match(preview, /"streaming": "unknown"/);
  await first.enter("n");
  assert.equal(read().profiles.local, undefined);

  const options = (seed: number) => ({
    capabilities: {
      temperature: "yes",
      parameters: ["seed"],
      streaming: "yes",
    },
    params: { seed, temperature: seed / 10 },
  });
  const sessions = [first, await launch()];
  // Both writers have read the original snapshot and reached confirmation.
  await Promise.all(
    sessions.map(async (session, i) => {
      await session.prepare(options(i + 1));
      const preview = await session.enter("shared", /new\/v1/);
      assert.match(preview, /DT_NEW_KEY/);
      assert.ok(preview.includes('"seed": ' + (i + 1)));
    }),
  );
  const results = await Promise.all(sessions.map((s) => s.enter("y")));
  const conflicts = results.map((text) =>
    text.includes("Profile changed in another process"),
  );
  assert.equal(conflicts.filter(Boolean).length, 1, results.join("\n"));
  const seed = conflicts.indexOf(false) + 1;
  const loser = sessions[conflicts.indexOf(true)];
  assert.deepEqual(read().profiles.shared.params, options(seed).params);
  await loser.prepare();
  assert.match(await loser.enter('{"params":'), /Invalid model options JSON/);
  await loser.prepare();
  assert.match(
    await loser.enter(JSON.stringify({ baseURL: url + "/wrong" })),
    /Expected only/,
  );
  assert.match(await loser.enter("/profile"), /older-model/);
  await loser.prepare({ params: { seed: 4 } });
  assert.match(await loser.enter("invalid"), /seed not enabled/);
  await loser.prepare(options(3));
  await loser.enter("declined", /new\/v1/);
  await loser.enter("n");
  await loser.prepare(options(3));
  await loser.enter("alternate", /new\/v1/);
  await loser.enter("y");
  await Promise.all(sessions.map((s) => s.exit()));
  assert.deepEqual(Object.keys(read().profiles).sort(), [
    "alternate",
    "legacy",
    "shared",
  ]);
  assert.equal(read().defaultProfile, "alternate");
  assert.deepEqual(requests, []);

  const missing = await launch(true);
  assert.match(await missing.enter("/models"), /Missing or invalid DT_NEW_KEY/);
  await missing.enter("missing credential", /possible charge/);
  assert.match(await missing.enter("yes"), /Missing or invalid DT_NEW_KEY/);
  await missing.exit();
  assert.deepEqual(requests, []);

  const restarted = await launch();
  for (const [id, model, value] of [
    ["alternate", "shared-model", 3],
    ["shared", "shared-model", seed],
    ["legacy", "older-model", undefined],
  ] as const) {
    if (id !== "alternate") {
      await restarted.enter("/model " + id, /empty/);
      await restarted.enter("empty", /\[y\/N\]/);
      await restarted.enter("y");
    }
    await restarted.enter("ping-" + id, /possible charge/);
    const reply = "reply-" + model + "-" + value;
    assert.ok((await restarted.enter("y")).includes(reply));
    assert.ok((await restarted.enter("/history")).includes(reply));
  }
  await restarted.exit();
  assert.deepEqual(streaming, [true, true, false]);
  const modern = (n: number) => [
    "POST",
    "/new/v1/chat/completions",
    "Bearer " + keys.DT_NEW_KEY,
    "shared-model",
    n,
    n / 10,
  ];
  assert.deepEqual(requests, [
    modern(3),
    modern(seed),
    [
      "POST",
      "/old/v1/chat/completions",
      "Bearer " + keys.DT_OLD_KEY,
      "older-model",
      undefined,
      undefined,
    ],
  ]);
  for (const f of readdirSync(home, { recursive: true, withFileTypes: true }))
    if (f.isFile()) checkSecrets(readFileSync(join(f.parentPath, f.name)));
});
