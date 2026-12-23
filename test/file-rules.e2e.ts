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
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";

const cases = {
  workspace: "F051 /delegate build routes one inherited delete decision to the parent and keeps the checkout until selection",
  allow: "F043 ask permits one worker deletion without a file rule only after approval",
  refuse: "F043 deny a worker deletion in ask before touching its private tree",
  revoke: "F043 revoking and restoring trust during worker consent invalidates a late yes",
  pipe: "F043 ask without a TTY stops delegation before any worker request",
};
for (const scenario of Object.keys(cases) as (keyof typeof cases)[])
  test(cases[scenario], (t) => checkDeletion(t, scenario));

for (const policy of ["auto", "accept-edits"] as const)
  for(const scenario of ["allow","refuse","revoke"] as const)
    test((policy === "auto" ? "F045" : "F044") + " protected worker deletion " + scenario + " under " + policy,
      t=>checkDeletion(t,scenario,policy));

function checkDeletion(t: TestContext, scenario: keyof typeof cases, policy="ask") {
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
  // Only the workspace control uses a path rule. Ask must also work on its own.
  if (scenario === "workspace")
    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({
        fileRules: [
          { operation: "delete_file", path: "fixture.txt", decision: "ask" },
        ],
      }),
    );
  const shim = join(tmp, "harness.mjs");
  if (scenario === "pipe") new Config(home, root).trust(true);
  writeFileSync(
    shim,
    `
    import { Terminal } from "${new URL("../src/tui/index.js", import.meta.url).href}"
    import { registerAdapter } from "${new URL("../src/providers/index.js", import.meta.url).href}"
    import { Config } from "${new URL("../src/config.js", import.meta.url).href}"
    import { existsSync, readFileSync } from "node:fs"
    import { join } from "node:path"
    import assert from "node:assert/strict"
    const scenario = "${scenario}"
    if (scenario !== "pipe") {
      Object.defineProperty(process.stdin,"isTTY",{value:true})
      Object.defineProperty(process.stdout,"isTTY",{value:true})
    } else {
      assert.ok(!process.stdin.isTTY && !process.stdout.isTTY)
      assert.ok(new Config(process.env.DOVETAIL_HOME, process.cwd()).trusted)
    }
    import { Broker } from "${new URL("../src/broker.js", import.meta.url).href}"
    let prompts = 0, deleted = false, workerPath, refusalObserved = false, requests = 0
    let denied = false, revoked = false
    const execute = Broker.prototype.execute
    Broker.prototype.execute = async function(...args) {
      if (args[0].name !== "delete_file") return execute.apply(this, args)
      const path = join(this.config.root,"fixture.txt")
      try {
        const result = await execute.apply(this, args)
        denied = result.denied === true
        return result
      } catch (error) {
        revoked = /trust changed|revoked/i.test(String(error))
        throw error
      } finally {
        if (scenario === "refuse" || scenario === "revoke") {
          // Inspect before the temporary checkout is removed.
          assert.equal(path, workerPath)
          assert.equal(readFileSync(path,"utf8"),"synthetic")
          refusalObserved = true
        }
      }
    }
    registerAdapter("file-fixture", () => ({
      estimate(){return {input:100,output:50}},
      async *generate(request) {
        requests++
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
        assert.notEqual(scenario,"pipe")
        if (options?.preview?.includes("delete_file")) {
          prompts++
          const lines = options.preview.split("\\n")
          if ("${policy}" === "auto") assert.match(lines[0], /Auto.*high/)
          workerPath = join(lines["${policy}" === "auto" ? 1 : 0], "fixture.txt")
          assert.notEqual(workerPath, join(process.cwd(), "fixture.txt"))
          assert.ok(existsSync(workerPath))
          if (scenario === "refuse") return "n"
          if (scenario === "revoke") {
            const peer = new Config(process.env.DOVETAIL_HOME, process.cwd())
            peer.trust(false)
            peer.trust(true)
          }
        }
        return label.includes("draft N") ? "" : "yes"
      }
      const trust = scenario === "pipe" ? [] : ["/trust on"]
      for (const line of [...trust, "/build", "/permissions ${scenario === "workspace" ? "workspace" : policy}", "/delegate build remove fixture"]) {
        try {
          await dispatch(line, new AbortController().signal)
        } catch (error) {
          if (scenario !== "revoke") throw error
          assert.match(String(error),/trust changed|revoked/i)
        }
      }
      assert.equal(prompts, scenario === "pipe" ? 0 : 1)
      assert.equal(requests === 0, scenario === "pipe")
      assert.equal(deleted, scenario === "workspace" || scenario === "allow")
      assert.equal(refusalObserved, scenario === "refuse" || scenario === "revoke")
      if (scenario === "refuse") assert.ok(denied)
      if (scenario === "revoke") assert.ok(revoked)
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
      ...(scenario === "pipe" || scenario === "workspace" ? ["--ephemeral"] : []),
      "--max-steps",
      "3",
    ],
    { cwd: root, env, encoding: "utf8", timeout: 60000, windowsHide: true },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /worker-delete-confirmed/);
  assert.equal(readFileSync(join(root, "fixture.txt"), "utf8"), "synthetic");
  if (scenario === "pipe" || scenario === "workspace") return;
  // F074. Read the parent's durable history after CLI exit and checkout disposal.
  const store = new Store(root, home);
  try {
    const history = store.approvalHistory(store.list()[0].id);
    assert.doesNotMatch(JSON.stringify(history), /synthetic|fixture\.txt/);
    const rows = history.items.filter((item) => "operationId" in item);
    const read = rows.find((row) => row.name === "read_file");
    const change = rows.find((row) => row.name === "delete_file");
    assert.ok(read && change, JSON.stringify(rows));
    assert.equal(read.agent, change.agent);
    assert.ok(change.agent && change.agent !== "main" && change.batch);
    assert.equal(read.source, "policy");
    assert.equal(read.outcome, "ok");
    assert.notEqual(change.operationId, read.operationId);
    assert.equal(change.source, "prompt");
    assert.equal(change.scope, "once");
    assert.equal(change.revoked, scenario === "revoke");
    assert.equal(change.decision, scenario === "revoke" ? "revoked" : scenario === "allow" ? "approved" : "refused");
    assert.equal(change.outcome, scenario === "revoke" ? "error" : scenario === "allow" ? "ok" : "denied");
  } finally { store.close(); }
}
