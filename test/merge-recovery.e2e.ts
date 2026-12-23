import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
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
import { Store } from "../src/store/index.js";
import { Config } from "../src/config.js";

// Each run starts a fresh CLI. Only the two providers and keyboard are scripted.
for (const build of [false, true])
  test(
    "N07 provider process dies, retain the successful " +
      (build ? "patch" : "review") +
      " across restart without another charge",
    {
      skip:
        build && !process.env.DOVETAIL_WORKER_TEST_IMAGE
          ? "Set DOVETAIL_WORKER_TEST_IMAGE to a trusted local Linux Node image"
          : false,
      timeout: 240000,
    },
    async (t) => {
      const scratch = realpathSync.native(
        mkdtempSync(join(tmpdir(), "dt-n07-")),
      );
      t.after(() =>
        rmSync(scratch, { recursive: true, force: true, maxRetries: 4 }),
      );
      const root = join(scratch, "repo"),
        home = join(scratch, "state");
      mkdirSync(root);
      mkdirSync(home, { mode: 0o700 });
      const env: NodeJS.ProcessEnv = {
        DOVETAIL_HOME: home,
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        PATH: dirname(process.execPath) + delimiter + process.env.PATH,
      };
      if (build)
        env.DOVETAIL_SANDBOX_IMAGE = process.env.DOVETAIL_WORKER_TEST_IMAGE;
      for (const key of [
        "SystemRoot",
        "WINDIR",
        "TEMP",
        "TMP",
        "PATHEXT",
        "ComSpec",
        ...(build
          ? ["USERPROFILE", "LOCALAPPDATA", "APPDATA", "ProgramFiles", "HOME"]
          : []),
      ])
        if (process.env[key]) env[key] = process.env[key];
      const options = { cwd: root, env, windowsHide: true };
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "core.autocrlf=false", ...args], options);
      git("init", "--template=", "-q");
      const names = ["left", "right"];
      const roles = build ? ["backend", "frontend"] : ["qa", "critic"];
      const staged = "module.exports = 0;\n";
      const original = staged + "// user edit\r\n";
      const changed = original.replace("= 0", "= 1");
      const read = (model: string) =>
        readFileSync(join(root, model + ".cjs"), "utf8");
      for (const model of names) {
        writeFileSync(join(root, model + ".cjs"), staged);
        writeFileSync(
          join(root, model + ".test.cjs"),
          'require("node:test")("changed",()=>require("node:assert/strict").equal(require("./' +
            model +
            '.cjs"),1));\n',
        );
      }
      git("add", "--", ".");
      const index = readFileSync(join(root, ".git", "index"));
      for (const name of names)
        writeFileSync(join(root, name + ".cjs"), original);
      const crash = spawn(
        process.execPath,
        [
          "-e",
          `
        const api = require("node:http").createServer(async req => {
          let wire = "";
          for await (const chunk of req) wire += chunk;
          if (JSON.parse(wire).model !== "right" || req.headers.authorization) process.exit(2);
          process.exit(71);
        });
        api.listen(0,"127.0.0.1",()=>console.log(api.address().port));
      `,
        ],
        options,
      );
      t.after(() => {
        if (crash.exitCode === null) crash.kill();
      });
      const death = once(crash, "exit");
      const port = Number((await once(crash.stdout, "data"))[0]);
      assert(Number.isInteger(port) && port > 0);
      const traffic: string[] = [],
        errors: string[] = [];
      const server = () =>
        createServer(async (req, res) => {
          try {
            let wire = "";
            for await (const part of req) wire += part;
            const { model, messages } = JSON.parse(wire);
            assert(names.includes(model));
            assert.equal(req.headers.authorization, undefined);
            const n = traffic.filter((x) => x === model).length;
            traffic.push(model);
            const path = model + ".cjs";
            const tool = (name: string, args: object) => ({
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: model + n,
                  type: "function",
                  function: { name, arguments: JSON.stringify(args) },
                },
              ],
            });
            if (n) {
              const result = JSON.parse(messages.at(-1).content);
              assert(result.ok, result.content);
            }
            const message =
              build && n === 0
                ? tool("read_file", { path })
                : build && n === 1
                  ? tool("replace_text", { path, old: "= 0", new: "= 1" })
                  : build && n === 2
                    ? tool("test", {
                        executable: "node",
                        argv: ["--test", model + ".test.cjs"],
                      })
                    : { role: "assistant", content: "Checked " + model };
            res.setHeader("Content-Type", "application/json");
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message,
                    finish_reason:
                      "tool_calls" in message ? "tool_calls" : "stop",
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
      const listen = async (port: number) => {
        const api = server();
        api.listen(port, "127.0.0.1");
        await once(api, "listening");
        t.after(() => {
          api.closeAllConnections();
          api.close();
        });
        const address = api.address();
        assert(address && typeof address !== "string");
        return address.port;
      };
      const left = await listen(0);
      const config = new Config(home, root);
      config.trust(true);
      for (const model of names)
        config.save(model, {
          model,
          provider: "custom",
          protocol: "chat-completions",
          baseURL: "http://127.0.0.1:" + (model === "left" ? left : port),
          capabilities: {
            tools: "yes",
            streaming: "no",
            contextTokens: 131072,
            maxOutputTokens: 4096,
          },
          tariff: { currency: "USD", input: 1, output: 2 },
        });
      const db = new Store(root, home);
      const id = db.create("left", "build").id;
      try {
        new Board(db, id).plan(
          names.map((key, i) => ({
            key,
            profile: key,
            agent: roles[i],
            paths: build ? [key + ".cjs"] : [],
            objective: (build ? "Change to one in " : "Check ") + key,
            after: [],
          })),
        );
      } finally {
        db.close();
      }
      async function run(reconcile?: string) {
        const lines = ["/team team", "/permissions workspace"];
        if (reconcile)
          lines.push(
            "/cost reconcile " + reconcile + " 0 0",
            "/board retry right " +
              roles[1] +
              " retry after service restoration",
          );
        lines.push("/board run");
        const shim = join(scratch, "tty.mjs");
        writeFileSync(
          shim,
          `
          import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}"
          Object.defineProperty(process.stdin,"isTTY",{value:true})
          Object.defineProperty(process.stdout,"isTTY",{value:true})
          Terminal.prototype.write=function(text){console.log(text)}
          const choices = ${JSON.stringify(reconcile ? ["1"] : ["1,2", "1"])}
          Terminal.prototype.ask=async function(label){
            if(label.startsWith("Номера"))return choices.shift() ?? ""
            if(label.startsWith("Источник"))return "loopback terminated before inference"
            if(label.includes("workspace"))return "workspace"
            if(label.includes("y/N"))return "yes"
            throw Error("Unexpected prompt "+label)
          }
          Terminal.prototype.run=async function(dispatch){
            for(const line of ${JSON.stringify(lines)})await dispatch(line,new AbortController().signal)
          }
        `,
        );
        const { stdout } = await promisify(execFile)(
          process.execPath,
          [
            "--import",
            pathToFileURL(shim).href,
            fileURLToPath(new URL("../src/cli.js", import.meta.url)),
            "--plain",
            "--permissions",
            "workspace",
            "--continue",
          ],
          { ...options, timeout: 110000 },
        );
        assert.deepEqual(errors, []);
        assert.deepEqual(readFileSync(join(root, ".git", "index")), index);
        const store = new Store(root, home);
        try {
          assert.equal(store.resume().id, id);
          assert.deepEqual(store.unknown(id), []);
          return {
            jobs: new Board(store, id).list(),
            charges: store.charges(id),
            usage: store.usage(id),
            events: store.events(id),
            stdout,
          };
        } finally {
          store.close();
        }
      }
      const first = await run();
      assert.deepEqual(
        first.jobs.map((j) => j.state),
        ["reported", "blocked"],
        first.stdout.slice(-3000),
      );
      assert.equal((await death)[0], 71);
      const requests = build ? 4 : 1;
      assert.deepEqual(traffic, Array(requests).fill("left"));
      assert.equal(first.usage.pending, 1);
      const lost = first.events.find(
        (e) => e.type === "worker.candidate" && e.data.profile === "right",
      );
      assert.equal(lost?.data.code, 5);
      const pending = first.charges.filter((x) => x.finished === null);
      assert.equal(pending.length, 1);
      const settled = first.charges.filter((x) => x.finished !== null);
      assert.equal(settled.length, requests);
      assert.equal(read("left"), build ? changed : original);
      assert.equal(read("right"), original);
      if (build) {
        const invalid = first.events.find(
          (e) => e.type === "worker.selection_rejected",
        );
        assert.deepEqual(invalid?.data.available, [1]);
        const approved = first.events.find((e) => e.type === "worker.approved");
        assert(approved && invalid && approved.seq > invalid.seq);
        assert.deepEqual(approved.data.paths, ["left.cjs"]);
        const pendingCandidate = first.events.find(
          (e) => e.type === "worker.candidate" && e.data.profile === "left",
        );
        assert.equal(pendingCandidate?.data.code, 6);
        assert.ok(pendingCandidate?.data.confirmation.length);
        assert.deepEqual(
          approved.data.confirmed,
          pendingCandidate?.data.confirmation,
        );
        const result = first.events.find((e) => e.type === "worker.result");
        assert.equal(result?.data.phase, "checkout");
        assert.deepEqual(result?.data.selected, [1]);
      }
      await listen(port);
      const second = await run(pending[0].id);
      assert.deepEqual(
        second.jobs.map((j) => j.state),
        ["reported", "reported"],
        second.stdout.slice(-3000),
      );
      assert.deepEqual(second.jobs[0], first.jobs[0]);
      assert.deepEqual(
        second.jobs.map((j) => j.tries),
        [1, 2],
      );
      assert.deepEqual(traffic, [
        ...Array(requests).fill("left"),
        ...Array(requests).fill("right"),
      ]);
      assert.deepEqual(
        second.charges.filter((x) => settled.some((c) => c.id === x.id)),
        settled,
      );
      assert.equal(second.usage.pending, 0);
      assert.equal(second.charges.length, requests * 2 + 1);
      assert.equal(second.usage.input, 120 * requests * 2);
      assert.equal(second.usage.output, 10 * requests * 2);
      assert.deepEqual(
        names.map(read),
        Array(2).fill(build ? changed : original),
      );
    },
  );
