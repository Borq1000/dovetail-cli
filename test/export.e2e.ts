import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";

test("F228 /export after restart preserves the selected history and usage, rejects collisions and replaced directories", async (t) => {
  const tmp = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "dt export ")),
  );
  const home = join(tmp, "state"),
    root = join(tmp, "alpha"),
    other = join(tmp, "beta");
  t.after(() =>
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4 }),
  );
  for (const dir of [
    home,
    root,
    other,
    join(root, "docs"),
    join(root, "swap"),
    join(root, "link"),
  ])
    fs.mkdirSync(dir, { mode: 0o700 });
  const credential = "ACCOUNT_MARKER_PRIVATE";
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(body);
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: "RESULT_A " + credential + " sk-EXAMPLE_ONLY_000000",
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 31, completion_tokens: 7 },
      }),
    );
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const config = new Config(home, root);
  config.trust(true);
  config.save("local", {
    provider: "custom",
    model: "fixture",
    protocol: "chat-completions",
    baseURL: "http://127.0.0.1:" + addr.port,
    apiKeyEnv: "DT_LOCAL_ACCOUNT",
    capabilities: { streaming: "no", tools: "no", contextTokens: 65536 },
    tariff: { currency: "EUR", input: 2, output: 8 },
  });
  function store<T>(workspace: string, fn: (db: Store) => T) {
    const db = new Store(workspace, home);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }
  const id = store(root, (db) => {
    const id = db.create("local", "ask").id;
    db.append(id, "message.user", { content: "Context for USER_A" });
    db.append(id, "tool.result", {
      name: "read_file",
      ok: true,
      content: "x".repeat(9000),
    });
    return id;
  });
  // Script terminal replies and capture output. Change paths during approval.
  const adapter = join(tmp, "terminal.mjs");
  fs.writeFileSync(
    adapter,
    `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { join, resolve } from "node:path";
    import { Terminal } from "${new URL("../src/tui/index.js", import.meta.url).href}";
    for (const stream of [process.stdin, process.stdout])
      Object.defineProperty(stream, "isTTY", {value: true});
    Terminal.prototype.run = async function(dispatch) {
      for (const [command, answer, race] of JSON.parse(process.env.DT_INPUT)) {
        const output = [];
        let asked = 0;
        this.write = text => output.push(text);
        this.ask = async () => {
          asked++;
          if (race === "file") fs.writeFileSync("race.json", "winner", {flag: "wx"});
          if (race === "swap" || race === "link") {
            fs.renameSync(race, race + "-old");
            if (race === "swap") fs.mkdirSync(race);
            else fs.symlinkSync(resolve("../beta"), race, "junction");
          }
          if (race === "policy")
            fs.writeFileSync(join(process.env.DOVETAIL_HOME, "settings.json"), '{"fileRules":[]}');
          return answer ?? "no";
        };
        await dispatch(command, new AbortController().signal);
        assert.equal(asked, answer ? 1 : 0, command + " " + output.join("\\n"));
        console.log("OUTPUT " + JSON.stringify(output.join("\\n")));
      }
    };
  `,
  );
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  async function run(steps: string[][]) {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(adapter).href,
        cli,
        "resume",
        id,
        "--plain",
        "--root",
        root,
        "--permissions",
        "workspace",
      ],
      {
        cwd: root,
        timeout: 45000,
        windowsHide: true,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: home,
          USERPROFILE: home,
          DOVETAIL_HOME: home,
          DT_INPUT: JSON.stringify(steps),
          DT_LOCAL_ACCOUNT: credential,
          NO_COLOR: "1",
        },
      },
    );
    return stdout
      .split(/\r?\n/)
      .filter((s) => s.startsWith("OUTPUT "))
      .map((s) => JSON.parse(s.slice(7)) as string);
  }
  await run([["USER_A Привет", "yes"], ["/compact"]]);
  assert.equal(requests.length, 1);
  assert.match(requests[0], /USER_A Привет/);
  // The key may become known to the CLI only after a legacy event was stored.
  const legacy = store(root, (db) =>
    db.append(db.resume(id).id, "message.user", {
      content: "OLD_A " + credential,
    }),
  );
  assert.equal(legacy.data.content, "OLD_A " + credential);
  for (const project of [root, other]) {
    store(project, (db) => {
      const peer = db.create("local", "ask").id;
      db.append(peer, "message.user", { content: "UNRELATED_" + peer });
      const usage = { input: 100, output: 20 };
      db.settle(
        db.reserve(peer, "local", usage, {
          currency: "USD",
          input: 1,
          output: 2,
        }),
        usage,
      );
    });
  }
  const dest = "docs/отчёт А.json";
  const [preview, ...out] = await run([
    ["/export"],
    ["/export " + dest, "yes"],
    ["/export " + dest, "yes"],
    ["/export declined.json", "no"],
    ["/export ../beta/escape.json"],
    ["/export .env"],
    ["/export race.json", "yes", "file"],
    ["/export swap/log.json", "yes", "swap"],
    ["/export link/log.json", "yes", "link"],
    ["/export blocked.json", "yes", "policy"],
    ["/permissions read-only"],
    ["/export readonly.json"],
    ["/permissions custom"],
    ["/export custom.json"],
  ]);
  assert.equal(requests.length, 1);
  assert.match(out[1], /already exists/i);
  assert.match(out[3], /outside allowed scope/);
  assert.match(out[4], /sensitive/);
  assert.match(out[5], /already exists/i);
  assert.match(out[6], /directory changed/);
  assert.match(out[7], /linked/);
  assert.match(out[8], /denied by fileRules/);
  assert.match(out[10], /disabled by policy/);
  assert.match(out[12], /blocked by custom policy/);
  assert.deepEqual(fs.readdirSync(other), []);
  assert.deepEqual(fs.readdirSync(root).sort(), [
    "docs",
    "link",
    "link-old",
    "race.json",
    "swap",
    "swap-old",
  ]);
  for (const dir of ["link-old", "swap", "swap-old"])
    assert.deepEqual(fs.readdirSync(join(root, dir)), []);
  assert.deepEqual(fs.readdirSync(join(root, "docs")), ["отчёт А.json"]);
  assert.equal(fs.readFileSync(join(root, "race.json"), "utf8"), "winner");
  const text = fs.readFileSync(join(root, dest), "utf8");
  assert.equal(preview, text);
  assert.ok(out[0].includes(Buffer.byteLength(text) + " bytes"));
  assert.match(text, /USER_A Привет/);
  assert.match(text, /RESULT_A/);
  assert.ok(text.includes("OLD_A [secret]"));
  assert.doesNotMatch(text, /UNRELATED_|ACCOUNT_MARKER_PRIVATE|EXAMPLE_ONLY/);
  const exported = JSON.parse(text);
  assert.equal(exported.version, 1);
  assert.equal(exported.session.id, id);
  assert.equal(exported.usage.byCurrency.EUR.spentMicros, 118);
  assert.equal(exported.usage.input, 31);
  assert.equal(exported.usage.output, 7);
  assert.ok(exported.summary?.text);
  store(root, (db) => {
    assert.deepEqual(db.outstanding(), []);
    assert.deepEqual(exported.usage, JSON.parse(JSON.stringify(db.usage(id))));
    assert.deepEqual(exported.summary, db.summary(id));
    const events = db.events(id);
    const original = events.find((e) => e.seq === legacy.seq)!;
    assert.equal(original.data.content, "OLD_A " + credential);
    original.data.content = "OLD_A [secret]";
    const approvals = events.filter(
      (e) => e.type === "operation.approved" && e.data.args.name === "export",
    );
    assert.deepEqual(
      approvals.map((e) => e.data.args.paths[0]),
      [
        dest,
        dest,
        "race.json",
        "swap/log.json",
        "link/log.json",
        "blocked.json",
      ],
    );
    const firstExport = events.indexOf(approvals[0]);
    assert.ok(firstExport > 0);
    assert.deepEqual(exported.events, events.slice(0, firstExport));
    const receipt = events[firstExport + 2];
    assert.equal(receipt.type, "operation.finished");
    assert.equal(
      receipt.data.operationId,
      events[firstExport].data.operationId,
    );
    assert.equal(receipt.data.result.bytes, Buffer.byteLength(text));
  });
});
