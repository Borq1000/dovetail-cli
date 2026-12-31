import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { rmSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { once } from "node:events";

import { fileURLToPath } from "node:url";
const task = process.argv[2];
if (
  ![
    "ts-booking",
    "ts-dovetail",
    "weekend",
    "ts-dovetail-completion",
    "next-filters",
  ].includes(task) ||
  process.argv[3] !== "--allow-codex"
)
  throw Error(
    "Choose a fixture and explicitly enable --allow-codex. This uses the active ChatGPT subscription.",
  );
const cli =
  process.env.DOVETAIL_CODEX_JS ||
  (process.platform === "win32" && process.env.APPDATA
    ? join(process.env.APPDATA, "npm/node_modules/@openai/codex/bin/codex.js")
    : undefined);
if (!cli)
  throw Error("Set DOVETAIL_CODEX_JS to the installed Codex CLI entry point");
const environment = { ...process.env };
for (const key of [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "OPENAI_BASE_URL",
  "EVAL_ALLOW_PAID",
  "EVAL_COST_PER_RUN",
])
  delete environment[key];
const login = spawnSync(process.execPath, [cli, "login", "status"], {
  encoding: "utf8",
  windowsHide: true,
  env: environment,
  timeout: 10000,
});
if (
  login.status !== 0 ||
  !/Logged in using ChatGPT/.test(login.stdout + login.stderr)
)
  throw Error("ChatGPT sign-in required. No API key fallback.");
const dir = mkdtempSync(join(tmpdir(), "dt-operator-")),
  nonce = randomUUID();
const schema = join(dir, "action.json"),
  result = join(dir, "reply.json");
writeFileSync(
  schema,
  JSON.stringify({
    type: "object",
    properties: {
      tool: { type: "string" },
      argumentsJSON: { type: "string" },
      report: { type: "string" },
    },
    required: ["tool", "argumentsJSON", "report"],
    additionalProperties: false,
  }),
);
let n = 0,
  busy = false;
const server = createServer(async (req, res) => {
  if (
    req.method !== "POST" ||
    req.url !== "/" + nonce + "/chat/completions" ||
    busy ||
    n >= 16
  )
    return res.writeHead(403).end();
  busy = true;
  try {
    let data = "";
    for await (const chunk of req) {
      data += chunk;
      if (data.length > 512000) throw Error("Oversized model packet");
    }
    JSON.parse(data);
    const i = ++n;
    const out = result + i;
    const child = spawn(
      process.execPath,
      [
        cli,
        "exec",
        "--ephemeral",
        "--ignore-user-config",
        "--no-read-memories",
        "--no-subagents",
        "--web-search",
        "disabled",
        "--sandbox",
        "read-only",
        "--skip-git-repo-check",
        "--effort",
        "low",
        "--output-schema",
        schema,
        "-o",
        out,
        "-",
      ],
      { cwd: dir, env: environment, windowsHide: true, timeout: 85000 },
    );
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.stdout.resume();
    child.stdin.on("error", () => {});
    child.stdin.end(
      "You are the model choosing ONE next action for a Dovetail coding session. Do not use any of your own tools, filesystem, or network. Return the next tool name from the supplied list and its exact JSON arguments as a serialized string, with empty report. When done, return empty tool and argumentsJSON with a concise final report. Use the actual tool responses below. Never invent results. The following is the Dovetail model request.\n" +
        data,
    );
    const [code] = await once(child, "close");
    if (code !== 0) throw Error("codex exit " + code);
    const a = JSON.parse(readFileSync(out, "utf8"));
    console.error(i, a.tool || "final", err.match(/^model: .+$/m)?.[0]);
    const message = a.tool
      ? {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "choice_" + i,
              type: "function",
              function: { name: a.tool, arguments: a.argumentsJSON },
            },
          ],
        }
      : { role: "assistant", content: a.report };
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(
        JSON.stringify({
          choices: [{ message, finish_reason: a.tool ? "tool_calls" : "stop" }],
        }),
      );
  } catch (e) {
    console.error("Codex operator step failed");
    res.writeHead(400).end();
  } finally {
    busy = false;
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const profile = join(dir, "profiles.json");
writeFileSync(
  profile,
  JSON.stringify({
    version: 1,
    defaultProfile: "local",
    profiles: {
      local: {
        provider: "custom",
        protocol: "chat-completions",
        baseURL: "http://127.0.0.1:" + server.address().port + "/" + nonce,
        model: "openai-codex-operator",
        capabilities: {
          streaming: "no",
          tools: "yes",
          contextTokens: 65536,
          maxOutputTokens: task === "weekend" ? 6000 : 2048,
        },
      },
    },
  }),
);

try {
  const args =
    task === "weekend"
      ? ["weekend.mjs", profile, "local"]
      : ["suite-v2.mjs", task, profile, "local"];
  args[0] = fileURLToPath(new URL(args[0], import.meta.url));
  const p = spawn(process.execPath, args, {
    env: {
      ...environment,
      EVAL_ALLOW_LOCAL: "yes",
      DOVETAIL_SANDBOX_IMAGE:
        environment.DOVETAIL_SANDBOX_IMAGE || "node:24-bookworm",
    },
    stdio: "inherit",
    windowsHide: true,
  });
  const [code] = await once(p, "close");
  process.exitCode = code ?? 1;
} finally {
  server.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
