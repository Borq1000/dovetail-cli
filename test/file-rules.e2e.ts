import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

for (const refuse of [false, true])
test(refuse ? "F043 deny a worker deletion in ask before touching its private tree" : "F051 /delegate build routes one inherited delete decision to the parent and keeps the checkout until selection",
  (t) => checkDeletion(t, refuse),
);

function checkDeletion(t: TestContext, refuse: boolean) {
  const tmp = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-worker-delete-")),
  );
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 4 }));
  const root = join(tmp, "repo"),
    home = join(tmp, "state");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    DOVETAIL_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  };
  for (const key of [
    "PATH",
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "PATHEXT",
    "ComSpec",
  ])
    if (process.env[key]) env[key] = process.env[key];
  execFileSync("git", ["init", "--template=", "-q"], { cwd: root, env });
  writeFileSync(join(root, "fixture.txt"), "synthetic");
  writeFileSync(
    join(home, "profiles.json"),
    JSON.stringify({
      version: 1,
      defaultProfile: "local",
      profiles: {
        local: {
          provider: "custom",
          protocol: "file-fixture",
          model: "fixture",
          baseURL: "http://127.0.0.1:1",
        },
      },
    }),
  );
  writeFileSync(
    join(home, "settings.json"),
    JSON.stringify({
      fileRules: [
        { operation: "delete_file", path: "fixture.txt", decision: "ask" },
      ],
    }),
  );
  const shim = join(tmp, "harness.mjs");
  writeFileSync(
    shim,
    `
    import { Terminal } from "${new URL("../src/tui/index.js", import.meta.url).href}"
    import { registerAdapter } from "${new URL("../src/providers/index.js", import.meta.url).href}"
    import { existsSync } from "node:fs"
    import { join } from "node:path"
    import assert from "node:assert/strict"
    Object.defineProperty(process.stdin,"isTTY",{value:true})
    Object.defineProperty(process.stdout,"isTTY",{value:true})
    import { Broker } from "${new URL("../src/broker.js", import.meta.url).href}"
    let prompts = 0, deleted = false, workerPath, refusalObserved = false
    const execute = Broker.prototype.execute
    Broker.prototype.execute = async function(...args) {
      const result = await execute.apply(this, args)
      if (${refuse} && args[0].name === "delete_file") {
        assert.equal(result.denied, true)
        assert.ok(workerPath && existsSync(workerPath))
        refusalObserved = true
      }
      return result
    }
    registerAdapter("file-fixture", () => ({
      estimate(){return {input:100,output:50}},
      async *generate(request) {
        const replies = request.messages.filter(m => m.role === "tool")
        if (replies.length < 2) {
          const name = replies.length ? "delete_file" : "read_file"
          assert.ok(request.tools.some(t => t.name === name))
          yield {type:"tool.complete",call:{id:name,name,arguments:{path:"fixture.txt"}}}
        } else {
          assert.equal(JSON.parse(replies.at(-1).content).ok,true)
          assert.ok(workerPath && !existsSync(workerPath))
          assert.ok(existsSync("fixture.txt"))
          deleted = true
          yield {type:"text.delta",text:"finished"}
        }
        yield {type:"usage", usage:{input:100,output:50}}
        yield {type:"completed"}
      }
    }))
    Terminal.prototype.run = async function(dispatch) {
      this.ask = async (label, _, options) => {
        if (options?.preview?.includes("delete_file")) {
          prompts++
          workerPath = join(options.preview.split("\\n")[0], "fixture.txt")
          assert.notEqual(workerPath, join(process.cwd(), "fixture.txt"))
          assert.ok(existsSync(workerPath))
          if (${refuse}) return "n"
        }
        return label.includes("draft N") ? "" : "yes"
      }
      for (const line of ["/trust on", "/build", "/permissions ${refuse ? "ask" : "workspace"}", "/delegate build remove fixture"])
        await dispatch(line, new AbortController().signal)
      assert.equal(prompts,1)
      assert.equal(deleted,${!refuse})
      assert.equal(refusalObserved,${refuse})
      process.stdout.write("worker-delete-confirmed")
    }
  `,
  );
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      pathToFileURL(shim).href,
      fileURLToPath(new URL("../src/cli.js", import.meta.url)),
      "--plain",
      "--ephemeral",
      "--max-steps",
      "3",
    ],
    { cwd: root, env, encoding: "utf8", timeout: 60000, windowsHide: true },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /worker-delete-confirmed/);
  assert.equal(readFileSync(join(root, "fixture.txt"), "utf8"), "synthetic");
}
