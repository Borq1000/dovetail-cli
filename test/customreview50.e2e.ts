import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Config, atomic } from "../src/config.js";
import { interactive } from "../src/interactive.js";
import { registerAdapter } from "../src/providers/index.js";
import { Board } from "../src/runtime/board.js";
import { Store } from "../src/store/index.js";
import { Terminal } from "../src/tui/index.js";

const author = {
  agent: "author",
  mode: "build",
  profile: "worker",
  tools: ["create_file"],
  paths: ["draft.txt"],
};
const reviewer = {
  agent: "inspector",
  mode: "review",
  profile: "worker",
  tools: ["read_file"],
};
const settings = {
  custom: { read: "allow", write: "ask" },
  fileRules: [{ operation: "create_file", path: "draft.txt", decision: "ask" }],
  customWorkers: [author, reviewer],
};

function fixture(t: test.TestContext) {
  const temp = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-custom-lead-")),
  );
  const root = join(temp, "project"),
    home = join(temp, "state");
  for (const dir of [root, home]) mkdirSync(dir, { mode: 0o700 });
  const path = join(home, "settings.json");
  atomic(path, settings);
  const config = new Config(home, root);
  const db = new Store(root, home);
  t.after(() => {
    db.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  });
  return { root, home, path, config, db };
}

test("F047 settings reject impossible specialist names, malformed scopes and excluded capabilities", (t) => {
  const { root, home, path } = fixture(t);
  for (const change of [
    { agent: "Author" },
    { agent: "2bad" },
    { agent: "constructor" },
    { tools: ["http_get"] },
    { tools: ["read_file", "read_file"] },
    { paths: undefined },
    { paths: ["draft."] },
    { paths: ["a".repeat(256)] },
    { paths: ["../draft.txt"] },
    { paths: ["**"] },
    { mcp: ["server"] },
  ]) {
    atomic(path, { ...settings, customWorkers: [{ ...author, ...change }] });
    assert.throws(
      () => new Config(home, root),
      /Invalid settings.json at \/customWorkers\/0/,
      JSON.stringify({ ...author, ...change }),
    );
  }
});

for (const answer of [
  "approve",
  "decline",
  "replace-settings",
  "unlisted-tool",
]) {
  test(
    "F047 custom team from lead planning to scoped review • " + answer,
    async (t) => {
      const { root, path, config, db } = fixture(t);
      execFileSync("git", ["init", "--template=", "-q"], {
        cwd: root,
        windowsHide: true,
      });
      writeFileSync(join(root, "visible.txt"), "VISIBLE_WORKER_BYTES");
      writeFileSync(join(root, "hidden.txt"), "PRIVATE_WORKSPACE_BYTES");
      const skill = join(root, ".agents", "skills", "trace");
      mkdirSync(skill, { recursive: true });
      writeFileSync(join(skill, "SKILL.md"), "TRACE_SKILL_BYTES");
      config.trust(true);
      for (const stream of [process.stdin, process.stdout]) {
        const before = Object.getOwnPropertyDescriptor(stream, "isTTY");
        Object.defineProperty(stream, "isTTY", {
          value: true,
          configurable: true,
        });
        t.after(() => {
          if (before) Object.defineProperty(stream, "isTTY", before);
          else Reflect.deleteProperty(stream, "isTTY");
        });
      }
      const protocol = "custom-lead-" + answer;
      const workers: string[] = [];
      const offered: string[][] = [];
      let firstRefusal = "";
      let turns = 0;
      const call = (
        id: string,
        name: string,
        args: Record<string, unknown>,
      ) => ({
        type: "tool.complete" as const,
        call: { id, name, arguments: args },
      });
      registerAdapter(protocol, (p) => ({
        async listModels() {
          throw Error("unexpected lookup");
        },
        async probe() {
          throw Error("unexpected probe");
        },
        estimate() {
          return { input: 100, output: 50 };
        },
        async *generate(req) {
          if (p.model === "lead") {
            turns++;
            if (answer === "approve" && turns === 2)
              firstRefusal =
                req.messages.find((m) => m.role === "tool")?.content ?? "";
            const invalid = answer === "approve" && turns === 1;
            const step = turns - Number(answer === "approve");
            if (invalid || step === 1) {
              const tool = req.tools?.find((x) => x.name === "team_plan");
              const params = tool?.parameters as {
                properties: {
                  assignments: {
                    items: {
                      properties: {
                        agent: { enum: string[] };
                      };
                    };
                  };
                };
              };
              offered.push(
                params.properties.assignments.items.properties.agent.enum,
              );
              yield call("plan" + turns, "team_plan", {
                assignments: [
                  {
                    key: "inspect",
                    agent: invalid ? "author" : "inspector",
                    objective: "Check the assigned input",
                    paths: [],
                    after: [],
                  },
                ],
              });
            } else if (step === 2) yield call("start", "team_run", {});
            else yield { type: "text.delta", text: "Review returned" };
          } else {
            workers.push(JSON.stringify(req));
            if (answer === "unlisted-tool")
              yield call("unlisted", "list_files", {});
            else if (workers.length <= 2)
              yield call("read" + workers.length, "read_file", {
                path: workers.length === 1 ? "visible.txt" : "hidden.txt",
              });
            else
              yield {
                type: "text.delta",
                text: JSON.stringify({ summary: "Checked the permitted file" }),
              };
          }
          yield { type: "usage", usage: { input: 100, output: 50 } };
          yield { type: "completed" };
        },
      }));
      for (const model of ["lead", "worker"])
        config.save(model, {
          provider: "custom",
          protocol,
          model,
          baseURL: "http://127.0.0.1:1",
          capabilities: {
            tools: "yes",
            streaming: "no",
            contextTokens: 65536,
            maxOutputTokens: 512,
          },
        });
      const session = db.create("lead", "plan");
      const shown: string[] = [];
      const approvals: string[] = [];
      const teams: string[][] = [],
        eligible: string[][] = [];
      t.mock.method(Terminal.prototype, "write", (text: string) => {
        shown.push(text);
        if (text.startsWith("{")) {
          const info = JSON.parse(text);
          if (info.specialists) teams.push(info.specialists);
          if (info.eligible) eligible.push(info.eligible);
        }
      });
      t.mock.method(
        Terminal.prototype,
        "run",
        async function (
          this: Terminal,
          dispatch: Parameters<Terminal["run"]>[0],
        ) {
          this.ask = async () => {
            const preview = shown.at(-1) ?? "";
            if (preview.startsWith("{") && preview.includes('"recipients"')) {
              approvals.push(preview);
              if (answer === "replace-settings") atomic(path, settings);
              if (answer === "decline") return "no";
            }
            return "yes";
          };
          for (const line of [
            "/build",
            "/roster create author " +
              JSON.stringify({
                mode: author.mode,
                tools: author.tools,
                profile: author.profile,
                instructions: "Prepare the draft",
              }),
            "/roster create inspector " +
              JSON.stringify({
                mode: reviewer.mode,
                tools: reviewer.tools,
                profile: reviewer.profile,
                instructions: "Inspect the input",
                readPaths: ["visible.txt"],
              }),
            "/permissions custom",
            "/plan",
            "/permissions",
            "/ask",
            "/permissions",
            "/build",
            "/skills assign author project:trace",
            "/permissions",
            "/skills assign author off",
            "/team review",
            "/permissions",
            "/team team",
            "Check the assigned input file with the inspector.",
            "/permissions",
          ])
            await dispatch(line, new AbortController().signal);
        },
      );
      await interactive({
        config,
        db,
        session,
        plain: true,
        permission: "ask",
        limits: { maxSteps: 6, maxActions: 5, timeoutMs: 30000 },
      });
      const info = shown.join("\n").slice(-1800);
      const jobs = new Board(db, session.id).list();
      assert.deepEqual(
        jobs.map((x) => x.agent),
        ["inspector"],
        info,
      );
      assert.equal(approvals.length, 1, info);
      const preview = JSON.parse(approvals[0]);
      assert.deepEqual(preview.snapshots, [
        { profile: "worker", readPaths: ["visible.txt"] },
      ]);
      assert.deepEqual(preview.customWorkers, [reviewer]);
      assert.equal(preview.recipients[0].url, "http://127.0.0.1:1");
      assert.doesNotMatch(
        workers.join(""),
        /TRACE_SKILL_BYTES|PRIVATE_WORKSPACE_BYTES/,
      );
      if (answer === "approve") {
        assert.match(firstRefusal, /Custom delegation denied for author/);
        assert.equal(workers.length, 3, info);
        assert.deepEqual(
          JSON.parse(workers[0]).tools.map((x: { name: string }) => x.name),
          ["read_file"],
        );
        assert.match(workers[1], /VISIBLE_WORKER_BYTES/);
        assert.deepEqual(jobs[0].report?.actions, [
          { name: "read_file", ok: 1, failed: 1 },
        ]);
        assert.equal(jobs[0].state, "reported", info);
      } else if (answer === "unlisted-tool") {
        assert.equal(workers.length, 1, info);
        assert.equal(jobs[0].state, "blocked", info);
        assert.deepEqual(jobs[0].report?.actions, []);
      } else {
        assert.equal(workers.length, 0, info);
        assert.equal(jobs[0].state, "blocked", info);
        assert(!db.events(session.id).some((x) => x.type === "worker.started"));
      }
      for (const names of offered)
        assert.deepEqual(names, ["author", "inspector"]);
      assert.deepEqual(teams, [["inspector"], ["author", "inspector"]]);
      assert.deepEqual(eligible, [
        ["author", "inspector"],
        ["inspector"],
        [],
        ["inspector"],
        ["inspector"],
        answer === "replace-settings" ? [] : ["author", "inspector"],
      ]);
    },
  );
}
