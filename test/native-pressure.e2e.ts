import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config } from "../src/config.js";

test("long Responses run retains complete native exchanges through repeated pressure", async (t) => {
  const base = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-responses-")),
  );
  const home = join(base, "home"),
    root = join(base, "root");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(root);
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 4 }));
  const count = 45;
  for (let i = 0; i < count; i++)
    writeFileSync(join(root, i + ".txt"), "observation " + i);
  const seen: string[][] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const data of req) text += data;
    const { input } = JSON.parse(text);
    const ids: string[] = [];
    for (let i = 0; i < input.length; i++) {
      if (input[i].type === "function_call") {
        assert.equal(input[i - 1].type, "reasoning");
        assert.equal(input[i + 1].type, "function_call_output");
        assert.equal(input[i + 1].call_id, input[i].call_id);
        ids.push(input[i].call_id);
      }
    }
    const n = seen.length;
    seen.push(ids);
    const output =
      n < count
        ? [
            { type: "reasoning", encrypted_content: "x".repeat(4700) },
            {
              type: "function_call",
              name: "read_file",
              call_id: "c" + n,
              arguments: JSON.stringify({ path: n + ".txt" }),
            },
          ]
        : [
            {
              type: "message",
              content: [{ type: "output_text", text: "Inspection finished." }],
            },
          ];
    res.writeHead(200, {
      "content-type": "application/json",
      connection: "close",
    });
    res.end(
      JSON.stringify({
        status: "completed",
        output,
        usage: { input_tokens: 100, output_tokens: 10 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const a = server.address();
  assert(a && typeof a === "object");
  const config = new Config(home, root);
  config.trust(true);
  config.save("local", {
    provider: "custom",
    protocol: "responses",
    model: "fixture",
    baseURL: "http://127.0.0.1:" + a.port,
    capabilities: {
      streaming: "no",
      tools: "yes",
      contextTokens: 92000,
      maxOutputTokens: 2048,
    },
  });
  const result = await promisify(execFile)(
    process.execPath,
    [
      fileURLToPath(new URL("../src/cli.js", import.meta.url)),
      "exec",
      "--profile",
      "local",
      "--mode",
      "plan",
      "--permissions",
      "read-only",
      "--send",
      "workspace",
      "--max-steps",
      "50",
      "--json",
      "Inspect all numbered files.",
    ],
    {
      cwd: root,
      env: { ...process.env, DOVETAIL_HOME: home },
      maxBuffer: 8000000,
      timeout: 60000,
      windowsHide: true,
    },
  );
  assert.match(result.stdout, /context.retired/);
  assert.equal(seen.length, count + 1);
  assert.ok(seen.at(-1)!.length < count);
  for (let n = 1; n < seen.length; n++) {
    assert.equal(seen[n].at(-1), "c" + (n - 1));
    assert.ok(seen[n].slice(0, -1).every((id) => seen[n - 1].includes(id)));
  }
});
