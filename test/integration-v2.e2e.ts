import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Board } from "../src/runtime/board.js";
import { GoalQueue } from "../src/queue.js";
import { Store } from "../src/store/index.js";
import { revision } from "../src/evidence.js";

// Model responses and terminal answers are scripted. Everything else runs in
// the actual CLI, including tool transport, both authors and every test replay.
const plans = [
  {
    key: "pricing",
    agent: "backend",
    profile: "producer",
    paths: ["Pricing.cjs"],
    after: [],
    objective:
      "Migrate the producer to integer subtotalCents and round the discount to the nearest cent.",
  },
  {
    key: "invoice",
    agent: "frontend",
    profile: "consumer",
    paths: ["Invoice.cjs"],
    after: [],
    objective:
      "Add shipping to the quote in the invoice. Preserve legacy compatibility.",
  },
  {
    key: "review",
    agent: "qa",
    profile: "reviewer",
    paths: [],
    after: ["pricing", "invoice"],
    objective:
      "Check the producer and consumer fields in the integrated files.",
  },
];
const oldPrice = "({subtotal: cents - Math.floor(cents * rate / 100)})";
const newPrice = "({subtotalCents: cents - Math.round(cents * rate / 100)})";
const oldInvoice = "quote.subtotal - shipping";
const incompatible = "(quote.amountCents ?? quote.subtotal) + shipping";
const compatible = "(quote.subtotalCents ?? quote.subtotal) + shipping";
const command = {
  executable: "node",
  argv: ["--test", "Pricing.test.cjs", "Invoice.test.cjs"],
};
const invocation = [command.executable, ...command.argv].join(" ");
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

test(
  "I06 two real writers, broken combined contract, durable retry and verified integration",
  {
    skip: process.env.DOVETAIL_WORKER_TEST_IMAGE
      ? false
      : "Needs a trusted local Docker Node image in DOVETAIL_WORKER_TEST_IMAGE",
    timeout: 360000,
  },
  async (t) => {
    const scratch = realpathSync.native(
      mkdtempSync(join(tmpdir(), "dt-integration-")),
    );
    const root = join(scratch, "checkout"),
      home = join(scratch, "private");
    mkdirSync(root);
    mkdirSync(home, { mode: 0o700 });
    t.after(() =>
      rmSync(scratch, { recursive: true, force: true, maxRetries: 4 }),
    );
    const env: NodeJS.ProcessEnv = {
      DOVETAIL_HOME: home,
      DOVETAIL_SANDBOX_IMAGE: process.env.DOVETAIL_WORKER_TEST_IMAGE,
      NO_COLOR: "1",
      PATH: dirname(process.execPath) + delimiter + process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    };
    for (const key of [
      "SystemRoot",
      "WINDIR",
      "TEMP",
      "TMP",
      "PATHEXT",
      "ComSpec",
      "USERPROFILE",
      "LOCALAPPDATA",
      "APPDATA",
      "ProgramFiles",
      "HOME",
    ])
      if (process.env[key]) env[key] = process.env[key];
    const options = { cwd: root, env, windowsHide: true };
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "core.autocrlf=false", ...args], options);
    const write = (path: string, data: string) =>
      writeFileSync(join(root, path), data);
    const read = (path: string) => readFileSync(join(root, path), "utf8");
    git("init", "--template=", "-q");
    write(
      "Pricing.cjs",
      "module.exports = (cents, rate) => " + oldPrice + ";\n",
    );
    write(
      "Invoice.cjs",
      "module.exports = (quote, shipping) => " + oldInvoice + ";\n",
    );
    write(
      "Pricing.test.cjs",
      [
        'const test=require("node:test"), assert=require("node:assert/strict"), price=require("./Pricing.cjs");',
        'test("discount rounds half cents",()=>assert.deepEqual(price(105,10),{subtotalCents:94}));',
        'test("zero rate",()=>assert.deepEqual(price(1200,0),{subtotalCents:1200}));',
      ].join("\n") + "\n",
    );
    write(
      "Invoice.test.cjs",
      [
        'const test=require("node:test"), assert=require("node:assert/strict"), invoice=require("./Invoice.cjs"), price=require("./Pricing.cjs");',
        'test("legacy quote",()=>assert.equal(invoice({subtotal:15},5),20));',
        'test("producer consumer contract",()=>assert.equal(invoice(price(1200,0),100),1300));',
      ].join("\n") + "\n",
    );
    git("add", "--", ".");
    const index = git("ls-files", "--stage");
    write("Pricing.cjs", read("Pricing.cjs") + "// local work retained\n");
    write("notes.txt", "unstaged user note\n");
    const base = revision(root),
      before = git("status", "--porcelain=v1");
    const expected = [
      read("Pricing.cjs").replace(oldPrice, newPrice),
      read("Invoice.cjs").replace(oldInvoice, compatible),
    ];
    const criteria = [
      "regression:" + invocation,
      ...expected.map(
        (value, i) => "sha256:" + plans[i].paths[0] + "=" + hash(value),
      ),
    ].join("|");
    const suite = () =>
      spawnSync(process.execPath, command.argv, {
        ...options,
        encoding: "utf8",
      });
    const baseline = suite();
    assert.equal(baseline.status, 1);
    assert.match(baseline.stdout, /discount rounds half cents/);
    assert.match(baseline.stdout, /producer consumer contract/);
    const errors: string[] = [];
    let retry = false;
    const traffic: string[][] = [[], []];
    const barriers = traffic.map(() => {
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const arrived = new Set<string>();
      let timer: ReturnType<typeof setTimeout>;
      t.after(() => clearTimeout(timer));
      return async (name: string) => {
        arrived.add(name);
        if (arrived.size === 1) timer = setTimeout(release, 20000);
        if (arrived.size === 2) release();
        await wait;
        assert.equal(
          arrived.size,
          2,
          "both authors must have applied their private edits before either runs tests",
        );
        assert.equal(
          revision(root),
          base,
          "parallel changes must not touch the checkout",
        );
      };
    });
    const api = createServer(async (req, res) => {
      try {
        let wire = "";
        for await (const part of req) wire += part;
        const body = JSON.parse(wire),
          model: string = body.model;
        assert.equal(req.url, "/" + model + "/chat/completions");
        assert.equal(req.headers.authorization, undefined);
        const phase = Number(retry),
          requests = traffic[phase];
        const n = requests.filter((x) => x === model).length;
        requests.push(model);
        const tools = body.tools.map((v: any) => v.function.name);
        const last = body.messages.at(-1);
        const receipt = () => {
          assert.equal(last.role, "tool");
          return JSON.parse(last.content);
        };
        const action = (name: string, args: Record<string, unknown> = {}) => {
          assert(tools.includes(name), model + ": missing " + name);
          return {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: model + "-" + phase + "-" + n,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          };
        };
        const answer = (content: string) => ({ role: "assistant", content });
        let message;
        if (model === "lead") {
          if (n === 0)
            message = retry
              ? action("team_board")
              : action("team_plan", { assignments: plans });
          else if (n === 1) {
            const before = receipt();
            assert(before.ok, before.content);
            const snapshot = JSON.parse(before.content);
            assert.deepEqual(
              snapshot.map((x: any) => x.state),
              ["waiting", "waiting", "waiting"],
            );
            message = action("team_run");
          } else if (n === 2) {
            const result = receipt();
            assert.equal(result.ok, retry, result.content);
            if (retry) {
              const snapshot = JSON.parse(result.content);
              assert.deepEqual(
                snapshot.map((x: any) => x.state),
                ["reported", "reported", "reported"],
              );
              assert.match(snapshot[2].report.summary, /checked both modules/);
            } else {
              assert.equal(result.content, "Error: Integration verification failed. Inspect the local worker log.");
              assert.doesNotMatch(result.content, /Pricing|Invoice|subtotal|node --test/);
            }
            message = action("test", command);
          } else {
            assert(n <= 4);
            if (n === 3) assert.equal(receipt().ok, retry);
            // A false assertion in the first turn must not close the goal.
            message = answer("Both patches integrated and verified.");
          }
        } else {
          assert.doesNotMatch(wire, /COORDINATOR_ONLY|team_plan|team_run/);
          if (model === "reviewer") {
            assert(retry, "dependency released before integration");
            assert(!tools.includes("replace_text") && !tools.includes("test"));
            assert.match(wire, /producer candidate/);
            assert.match(wire, /consumer candidate/);
            assert.deepEqual(
              plans.slice(0, 2).map((p) => read(p.paths[0])),
              expected,
            );
            if (n === 0) message = action("read_file", { path: "Pricing.cjs" });
            else if (n === 1) {
              assert.match(receipt().content, /subtotalCents/);
              message = action("read_file", { path: "Invoice.cjs" });
            } else {
              assert.equal(n, 2);
              assert.match(receipt().content, /quote.subtotalCents/);
              message = answer("checked both modules");
            }
          } else {
            assert(["producer", "consumer"].includes(model));
            const producer = model === "producer";
            const path = producer ? "Pricing.cjs" : "Invoice.cjs";
            if (retry)
              assert.match(
                wire,
                producer ? /preserve field/ : /consume subtotalCents/,
              );
            if (n === 0) message = action("read_file", { path });
            else if (n === 1) {
              const old = producer ? oldPrice : oldInvoice;
              assert(receipt().content.includes(old));
              message = action("replace_text", {
                path,
                old,
                new: producer ? newPrice : retry ? compatible : incompatible,
              });
            } else if (n === 2) {
              assert(receipt().ok, receipt().content);
              await barriers[phase](model);
              message = action("test", {
                executable: "node",
                argv: ["--test", path.replace(".cjs", ".test.cjs")],
              });
            } else {
              assert.equal(n, 3);
              assert(receipt().ok, receipt().content);
              assert.match(
                receipt().content,
                producer
                  ? /discount rounds half cents/
                  : /producer consumer contract/,
              );
              message = answer(model + " candidate");
            }
          }
        }
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            choices: [
              {
                message,
                finish_reason: "tool_calls" in message ? "tool_calls" : "stop",
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 10 },
          }),
        );
      } catch (error) {
        errors.push(String(error));
        res.writeHead(400).end();
      }
    });
    api.keepAliveTimeout = 120000;
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      api.closeAllConnections();
      api.close();
    });
    const address = api.address();
    assert(address && typeof address !== "string");
    const profiles = Object.fromEntries(
      ["lead", "producer", "consumer", "reviewer"].map((model) => [
        model,
        {
          model,
          provider: "custom",
          protocol: "chat-completions",
          baseURL: "http://127.0.0.1:" + address.port + "/" + model,
          capabilities: {
            tools: "yes",
            streaming: "no",
            contextTokens: 131072,
            maxOutputTokens: 4096,
          },
          tariff: { currency: "USD", input: 1, output: 2 },
        },
      ]),
    );
    writeFileSync(
      join(home, "profiles.json"),
      JSON.stringify({ version: 1, defaultProfile: "lead", profiles }),
      { mode: 0o600 },
    );
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const run = async (lines: string[]) => {
      const shim = join(scratch, "stdin.mjs");
      writeFileSync(
        shim,
        [
          "import {Terminal} from " +
            JSON.stringify(
              new URL("../src/tui/index.js", import.meta.url).href,
            ),
          'Object.defineProperty(process.stdin,"isTTY",{value:true})',
          'Object.defineProperty(process.stdout,"isTTY",{value:true})',
          "Terminal.prototype.write=function(text){console.log(text)}",
          "Terminal.prototype.ask=async function(label){",
          ' if(label.startsWith("Ограничения")) return ""',
          ' if(label.startsWith("Проверки")) return ' +
            JSON.stringify(criteria),
          ' if(label.startsWith("Номера")) return "1,2"',
          ' if(label.includes("workspace"))return "workspace"',
          ' if(label.includes("y/N"))return "yes"',
          ' throw Error("Unexpected approval: "+label)',
          "}",
          "Terminal.prototype.run=async function(dispatch){",
          "for(const line of " +
            JSON.stringify(lines) +
            ")await dispatch(line,new AbortController().signal)",
          "}",
        ].join("\n"),
      );
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          "--import",
          pathToFileURL(shim).href,
          cli,
          "--plain",
          "--root",
          root,
          "--permissions",
          "workspace",
          ...(retry ? ["--continue"] : []),
        ],
        { ...options, timeout: 140000, maxBuffer: 2 ** 21 },
      ).catch((e) => {
        throw Error(
          JSON.stringify(errors) +
            "\n" +
            e.stdout?.slice(-2500) +
            "\n" +
            e.stderr,
        );
      });
      assert.deepEqual(
        errors,
        [],
        JSON.stringify(errors) + "\n" + stdout.slice(-2500),
      );
      return stdout;
    };
    const state = () => {
      const db = new Store(root, home);
      try {
        const { id } = db.resume();
        assert.deepEqual(db.unknown(id), []);
        const usage = db.usage(id);
        assert.equal(usage.pending, 0);
        assert.equal(usage.calls, traffic.flat().length);
        assert.equal(usage.input, 120 * usage.calls);
        assert.equal(usage.output, 10 * usage.calls);
        const items = new GoalQueue(db, id, () => true).list();
        assert.equal(items.length, 1);
        return {
          id,
          goal: items[0],
          jobs: new Board(db, id).list(),
          events: db.events(id),
        };
      } finally {
        db.close();
      }
    };
    const first = await run([
      "/trust on",
      "/build",
      "/permissions workspace",
      "/team team",
      "/goal COORDINATOR_ONLY migrate pricing and invoice, preserve legacy clients",
    ]);
    assert.match(first, /Integration verification failed/);
    const failed = state();
    assert.equal(failed.goal.state, "paused");
    assert.deepEqual(
      failed.events.findLast((e) => e.type === "goal.updated")?.data.artifacts,
      [],
    );
    assert.deepEqual(
      failed.jobs.map((j) => j.state),
      ["blocked", "blocked", "waiting"],
    );
    assert.deepEqual(
      failed.jobs.map((j) => j.tries),
      [1, 1, 0],
    );
    assert(!traffic[0].includes("reviewer"));
    const rejected = failed.events.find((e) => e.type === "worker.result");
    assert.equal(rejected?.data.status, "blocked");
    assert.match(rejected?.data.error, /Verification failed/);
    const started = failed.events.find((e) => e.type === "worker.verifying");
    assert(started && rejected && started.data.batch === rejected.data.batch);
    const initialReplay = failed.events
      .filter(
        (e) =>
          e.type === "operation.finished" &&
          e.seq > started.seq &&
          e.seq < rejected.seq,
      )
      .map((e) => e.data.result);
    assert(initialReplay.every((r) => r.isolatedUnchanged));
    assert.deepEqual(
      initialReplay.map((r) => [r.check.command, r.check.exitCode]),
      [
        ["node --test Pricing.test.cjs", 0],
        ["node --test Invoice.test.cjs", 1],
      ],
    );
    assert.match(initialReplay[1].check.summary, /producer consumer contract/);
    assert.equal(
      initialReplay[0].check.revision,
      initialReplay[1].check.revision,
    );
    assert.equal(
      failed.events.filter(
        (e) =>
          e.type === "worker.candidate" &&
          e.data.code === 6 &&
          e.data.confirmation?.length &&
          e.data.checks.some(
            (check: { exitCode: number; stale?: boolean }) =>
              check.exitCode === 0 && !check.stale,
          ),
      ).length,
      2,
    );
    assert(
      !failed.events.some(
        (e) =>
          e.type === "worker.approved" ||
          e.type === "worker.applied" ||
          e.data.args?.name === "merge",
      ),
    );
    assert.equal(revision(root), base);
    assert.deepEqual(git("status", "--porcelain=v1"), before);
    assert.deepEqual(git("ls-files", "--stage"), index);
    assert.equal(suite().status, 1);
    retry = true;
    const second = await run([
      "/permissions workspace",
      "/team team",
      "/board retry pricing backend preserve field and correct rounding",
      "/board retry invoice frontend consume subtotalCents and legacy subtotal",
      "/goal resume",
      "/board",
      "/goal status",
    ]);
    const success = state();
    assert.equal(success.id, failed.id);
    assert.equal(success.goal.id, failed.goal.id);
    assert.equal(
      success.goal.state,
      "awaiting_confirmation",
      second.slice(-2800),
    );
    assert.equal(success.goal.receipt?.approvedAt, undefined);
    assert.deepEqual(success.goal.receipt?.evaluation.pending, [
      "human: " + failed.goal.objective,
    ]);
    assert.equal(success.goal.receipt?.evaluation.revision, revision(root));
    assert.deepEqual(
      success.events
        .findLast((e) => e.type === "goal.updated")
        ?.data.artifacts.sort(),
      ["Invoice.cjs", "Pricing.cjs"],
    );
    assert.deepEqual(
      success.goal.receipt?.evaluation.artifacts.map((a) => [a.path, a.sha256]),
      plans.slice(0, 2).map((p, i) => [p.paths[0], hash(expected[i])]),
    );
    assert.deepEqual(success.goal.receipt?.evaluation.passed, [0, 1, 2]);
    assert.deepEqual(
      success.jobs.map((j) => j.state),
      ["reported", "reported", "reported"],
    );
    assert.deepEqual(
      success.jobs.map((j) => j.tries),
      [2, 2, 1],
    );
    assert(
      success.jobs.every(
        (j, i) =>
          j.board === failed.jobs[i].board && j.profile === plans[i].profile,
      ),
    );
    assert(
      success.jobs
        .slice(0, 2)
        .every((j, i) => j.attempt !== failed.jobs[i].attempt),
    );
    const e = success.events;
    const applied = e.filter((x) => x.type === "worker.applied");
    assert.equal(applied.length, 1);
    assert.deepEqual(applied[0].data.paths.sort(), [
      "Invoice.cjs",
      "Pricing.cjs",
    ]);
    const batch = applied[0].data.batch;
    const approved = e.find(
      (x) => x.type === "worker.approved" && x.data.batch === batch,
    );
    const merged = e.filter(
      (x) => x.type === "operation.approved" && x.data.args?.name === "merge",
    );
    assert.equal(merged.length, 1);
    assert(
      approved &&
        approved.seq < merged[0].seq &&
        merged[0].seq < applied[0].seq,
    );
    const staged = e.filter(
      (x) => x.type === "worker.check" && x.data.batch === batch,
    );
    const rootChecks = e.filter(
      (x) =>
        x.type === "tool.result" &&
        x.data.scope === "root" &&
        x.data.batch === batch,
    );
    const review = e.find(
      (x) => x.type === "worker.started" && x.data.mode === "review",
    );
    for (const rows of [staged, rootChecks]) {
      assert.deepEqual(rows.map((x) => x.data.check.command).sort(), [
        "node --test Invoice.test.cjs",
        "node --test Pricing.test.cjs",
      ]);
      assert(rows.every((x) => x.data.check.exitCode === 0));
    }
    assert(staged.every((x) => x.seq < approved.seq));
    assert(
      review &&
        rootChecks.every(
          (x) =>
            applied[0].seq < x.seq &&
            x.seq < review.seq &&
            x.data.check.revision === revision(root),
        ),
    );
    const combined = e.filter(
      (x) => x.type === "tool.result" && x.data.check?.command === invocation,
    );
    assert.deepEqual(
      combined.map((x) => x.data.check.exitCode),
      [1, 0],
    );
    assert.equal(combined[0].data.check.revision, base);
    assert.equal(combined[1].data.check.revision, revision(root));
    assert.deepEqual(git("ls-files", "--stage"), index);
    assert.equal(read("notes.txt"), "unstaged user note\n");
    assert.deepEqual([read("Pricing.cjs"), read("Invoice.cjs")], expected);
    const final = suite();
    assert.equal(final.status, 0, final.stdout);
    // Hidden oracle outside the checkout. No test fixture or model output can
    // substitute for an exhaustive check of the actual integrated functions.
    const oracle = execFileSync(
      process.execPath,
      [
        "-e",
        [
          'const price=require("./Pricing.cjs"), invoice=require("./Invoice.cjs"), assert=require("node:assert/strict");',
          "let checked=0;",
          "for(let cents=0;cents<=1000;cents++) for(let rate=0;rate<=100;rate++) {",
          " const expected=cents-Math.floor((cents*rate+50)/100);",
          " assert.equal(invoice(price(cents,rate),17),expected+17);",
          " assert.equal(invoice({subtotal:expected},17),expected+17);",
          " checked++;",
          "} console.log(checked);",
        ].join("\n"),
      ],
      options,
    );
    assert.equal(String(oracle).trim(), "101101");
    assert.equal(approved.data.confirmed.length, 2);
    const beforeApproval = traffic.flat().length;
    await run(["/goal approve " + success.goal.id]);
    const accepted = state();
    assert.equal(accepted.goal.state, "completed");
    assert.equal(
      accepted.goal.receipt?.attemptId,
      success.goal.receipt?.attemptId,
    );
    assert.equal(accepted.goal.receipt?.evaluation.revision, revision(root));
    assert.ok(accepted.goal.receipt?.approvedAt);
    assert.equal(traffic.flat().length, beforeApproval);
    t.diagnostic(
      "Rejected incompatible pair before approval. Retried same board and goal. " +
        traffic.flat().length +
        " loopback requests, " +
        staged.length +
        " integration checks, " +
        rootChecks.length +
        " root replays, 101101 independent cases.",
    );
  },
);
