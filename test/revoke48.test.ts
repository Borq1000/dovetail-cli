import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { interactive } from "../src/interactive.js";
import { McpNotDispatched } from "../src/mcp/errors.js";
import { Mcp } from "../src/mcp/index.js";
import { run } from "../src/runner.js";
import { attachServers } from "../src/runtime/worker-mcp.js";
import { ApprovalBook } from "../src/security/approvals.js";
import { Store } from "../src/store/index.js";
import { FileTools } from "../src/tools/index.js";
import { Terminal } from "../src/tui/index.js";

const signal = () => AbortSignal.timeout(30000);

function fixture(t: TestContext, worker = false) {
  const tmp = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "dt-revoke-")),
  );
  const dir = (name: string) => {
    const path = join(tmp, name);
    fs.mkdirSync(path, { mode: 0o700 });
    return path;
  };
  const home = dir("home"),
    root = dir("parent");
  const issuer = new Config(home, root);
  issuer.trust(true);
  const generation = issuer.trustVersion;
  const config = worker ? new Config(dir("private"), dir("worker")) : issuer;
  if (worker) issuer.bindChild(config);
  const stores = new Set<Store>();
  const open = (cfg: Config) => {
    const db = new Store(cfg.root, cfg.home);
    stores.add(db);
    return db;
  };
  t.after(() => {
    for (const db of stores) db.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4 });
  });
  const db = open(config);
  const session = db.create("demo", "build");
  const broker = new Broker(
    config,
    db,
    session.id,
    async () => true,
    "workspace",
    !worker,
  );
  const reopen = () => {
    db.close();
    stores.delete(db);
    const fresh = open(config);
    return { db: fresh, session: fresh.resume(session.id) };
  };
  // Use the public persistent APIs in another OS process. Waiting for the
  // peer to exit makes the interleaving deterministic even on a busy host.
  let changes = 0;
  const revoke = (id?: string) => {
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const [, base, home, root, id] = process.argv;
       if (id) {
         const { ApprovalBook } = await import(new URL("security/approvals.js", base));
         if (new ApprovalBook(home, root).revoke(id) !== 1) throw Error("missing rule");
       } else {
         const { Config } = await import(new URL("config.js", base));
         const owner = new Config(home, root);
         owner.trust(false);
         owner.trust(true);
       }`,
        new URL("../src/", import.meta.url).href,
        home,
        root,
        ...(id ? [id] : []),
      ],
      { timeout: 20000, windowsHide: true, stdio: "pipe" },
    );
    changes++;
  };
  const afterBegin = (store: Store, rule?: string) => {
    const begin = store.begin.bind(store);
    store.begin = (...args) => {
      begin(...args);
      store.begin = begin;
      revoke(rule);
    };
  };
  const verify = () => {
    assert.equal(changes, 1);
    assert.notEqual(new Config(home, root).trustVersion, generation);
    assert.equal(config.trusted, !worker);
  };
  return {
    config,
    issuer,
    home,
    root,
    broker,
    db,
    session,
    open,
    reopen,
    revoke,
    afterBegin,
    verify,
  };
}

for (const command of [
  "/undo",
  "/redo",
  "/checkpoint restore base",
  "/recover",
]) {
  test(
    "F073 peer revocation after journal write blocks " + command,
    async (t) => {
      const f = fixture(t);
      const { root, home } = f;
      const files = new FileTools(root, home, f.session.id);
      const paths = command === "/recover" ? ["a", "b"] : ["a"];
      for (const path of paths) {
        fs.writeFileSync(join(root, path), "before");
        files.read("read_file", { path });
      }
      if (command.startsWith("/checkpoint"))
        f.db.append(f.session.id, "checkpoint", {
          name: "base",
          id: files.checkpoint(),
        });
      const edit = files.prepare("apply_patch", {
        changes: paths.map((path) => ({ path, old: "before", new: "after" })),
      });
      if (command === "/recover") {
        const rename = fs.renameSync;
        const fail = t.mock.method(
          fs,
          "renameSync",
          (...args: Parameters<typeof rename>) => {
            if (args[1] === join(root, "b")) throw Error("EIO");
            rename(...args);
          },
        );
        assert.throws(() => edit.apply(), /EIO/);
        fail.mock.restore();
        assert.deepEqual(
          files.inspectRecovery()?.paths.map((p) => p.state),
          ["applied", "unchanged"],
        );
      } else edit.apply();
      if (command === "/redo") files.undo();
      const before = paths.map((p) => fs.readFileSync(join(root, p), "utf8"));
      const { db, session } = f.reopen();
      if (command === "/recover") {
        const append = db.append.bind(db);
        db.append = (...args) => {
          const event = append(...args);
          if (event.type === "recovery.approved") {
            db.append = append;
            f.revoke();
          }
          return event;
        };
      } else f.afterBegin(db);
      for (const stream of [process.stdin, process.stdout]) {
        const desc = Object.getOwnPropertyDescriptor(stream, "isTTY");
        Object.defineProperty(stream, "isTTY", {
          value: true,
          configurable: true,
        });
        t.after(() => {
          if (desc) Object.defineProperty(stream, "isTTY", desc);
          else Reflect.deleteProperty(stream, "isTTY");
        });
      }
      const output: string[] = [];
      t.mock.method(Terminal.prototype, "write", (text: string) => {
        output.push(text);
      });
      t.mock.method(
        Terminal.prototype,
        "run",
        async function (
          this: Terminal,
          dispatch: Parameters<Terminal["run"]>[0],
        ) {
          let prompts = 0;
          this.ask = async () => {
            prompts++;
            return "yes";
          };
          await dispatch(command, signal());
          f.verify();
          assert.deepEqual(
            paths.map((p) => fs.readFileSync(join(root, p), "utf8")),
            before,
          );
          assert.equal(files.hasPending(), command === "/recover");
          assert.deepEqual(db.unknown(session.id), []);
          assert.match(output.join("\n"), /trust revoked/i);
          // A new decision under the current grant must still work.
          await dispatch(command, signal());
          assert.equal(prompts, 2);
        },
      );
      await interactive({
        db,
        session,
        config: new Config(home, root),
        permission: "ask",
        plain: true,
        limits: { maxSteps: 1, maxActions: 1, timeoutMs: 30000 },
      });
      assert.deepEqual(
        paths.map((p) => fs.readFileSync(join(root, p), "utf8")),
        paths.map(() => (command === "/redo" ? "after" : "before")),
      );
      assert(!files.hasPending());
      assert.deepEqual(db.unknown(session.id), []);
    },
  );
}

test("F073 peer revokes a consumed project rule before write and after restart", async (t) => {
  const f = fixture(t);
  const book = new ApprovalBook(f.home, f.root);
  const generation = f.config.trustVersion;
  const action = {
    id: "edit",
    name: "create_file",
    arguments: { path: "proof", content: "x" },
  };
  f.broker.permission = "ask";
  let rule = "";
  f.broker.approve = async (_text, _scope, request) => {
    assert(request);
    rule = book.save("project", generation, { ...request }, []);
    assert.equal(book.consume(generation, request), rule);
    f.afterBegin(f.db, rule);
    return true;
  };
  await assert.rejects(
    f.broker.execute(action, "build", signal()),
    /Approval revoked/,
  );
  assert(rule);
  assert.equal(f.config.trustVersion, generation);
  assert.deepEqual(f.db.unknown(f.session.id), []);
  const { db, session } = f.reopen();
  const fresh = new ApprovalBook(f.home, f.root);
  assert.deepEqual(fresh.list(generation), []);
  // A new OS process with no shared JS objects also sees the deletion.
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const [, file, home, root, generation] = process.argv;
       const { ApprovalBook } = await import(file);
       if (new ApprovalBook(home, root).list(generation).length)
         throw Error("revoked approval survived restart");`,
      new URL("../src/security/approvals.js", import.meta.url).href,
      f.home,
      f.root,
      generation,
    ],
    { timeout: 20000, windowsHide: true, stdio: "pipe" },
  );
  const retry = new Broker(
    new Config(f.home, f.root),
    db,
    session.id,
    async (_text, _scope, request) =>
      !!request && !!fresh.consume(generation, request),
    "ask",
  );
  assert((await retry.execute(action, "build", signal())).denied);
  assert(!fs.existsSync(join(f.root, "proof")));
});

async function local(t: TestContext, listener: RequestListener) {
  const server = createServer(listener);
  await new Promise<void>((ok, fail) =>
    server.once("error", fail).listen(0, "127.0.0.1", ok),
  );
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return "http://127.0.0.1:" + (server.address() as { port: number }).port;
}

for (const role of ["parent", "worker"]) {
  const worker = role === "worker";
  test("F073 peer revocation before " + role + " write", async (t) => {
    const f = fixture(t, worker);
    f.broker.permission = "ask";
    if (worker) f.broker.approveFile = async () => true;
    f.afterBegin(f.db);
    await assert.rejects(
      f.broker.execute(
        {
          id: "edit",
          name: "create_file",
          arguments: { path: "proof", content: "x" },
        },
        "build",
        signal(),
      ),
      /trust revoked/i,
    );
    f.verify();
    assert(!fs.existsSync(join(f.config.root, "proof")));
    assert.deepEqual(f.reopen().db.unknown(f.session.id), []);
  });

  const image = process.env.DOVETAIL_WORKER_TEST_IMAGE;
  test(
    "F073 peer revocation before " + role + " process launch",
    {
      skip:
        worker && !image
          ? "Worker needs a trusted local Linux Node image"
          : false,
    },
    async (t) => {
      const saved = process.env.DOVETAIL_SANDBOX_IMAGE;
      if (worker && image) process.env.DOVETAIL_SANDBOX_IMAGE = image;
      else delete process.env.DOVETAIL_SANDBOX_IMAGE;
      t.after(() => {
        if (saved === undefined) delete process.env.DOVETAIL_SANDBOX_IMAGE;
        else process.env.DOVETAIL_SANDBOX_IMAGE = saved;
      });
      const f = fixture(t, worker);
      f.broker.permission = "ask";
      if (worker) f.broker.approveProcess = async () => true;
      f.afterBegin(f.db);
      await assert.rejects(
        f.broker.execute(
          {
            id: "version",
            name: "run_process",
            arguments: {
              executable: worker ? "node" : process.execPath,
              argv: ["--version"],
            },
          },
          "build",
          signal(),
        ),
        /trust revoked/i,
      );
      f.verify();
      const { db, session } = f.reopen();
      const events = db.events(session.id);
      assert(!events.some((event) => event.type === "operation.process"));
      assert.equal(
        events.find((event) => event.type === "operation.finished")?.data.result
          .dispatched,
        false,
      );
      assert.deepEqual(db.unknown(session.id), []);
    },
  );

  test("F073 peer revocation before " + role + " model dispatch", async (t) => {
    const f = fixture(t, worker);
    let packets = 0;
    const baseURL = await local(t, (_req, res) => {
      packets++;
      res.writeHead(403).end();
    });
    const profile = {
      provider: "custom",
      protocol: "chat-completions",
      model: "fixture",
      baseURL,
    };
    const out = await run({
      broker: f.broker,
      profile,
      profileId: "fixture",
      mode: "build",
      task: "check",
      context: "",
      signal: signal(),
      limits: { maxSteps: 1, maxActions: 1, timeoutMs: 30000 },
      emit(type) {
        if (type === "request.reserved") f.revoke();
      },
    });
    f.verify();
    assert.notEqual(out.code, 0);
    assert.match(out.next, /trust revoked|permission changed before dispatch/i);
    assert.equal(packets, 0);
    const charges = f.reopen().db.charges(f.session.id);
    assert.equal(charges.length, 1);
    assert.deepEqual(charges[0].actual, { input: 0, output: 0 });
  });

  for (const kind of ["MCP", "browser"]) {
    test(
      "F073 peer revocation before " + role + " " + kind + " dispatch",
      async (t) => {
        const f = fixture(t, worker);
        let dispatched = 0;
        const url = await local(t, async (req, res) => {
          if (kind === "browser") {
            dispatched++;
            return res.end();
          }
          if (req.method !== "POST") return res.writeHead(405).end();
          let body = "";
          for await (const chunk of req) body += chunk;
          const { method, params, id } = JSON.parse(body);
          if (method === "tools/call") dispatched++;
          if (id === undefined) return res.writeHead(202).end();
          const result =
            method === "initialize"
              ? {
                  protocolVersion: params.protocolVersion,
                  serverInfo: { name: "lab", version: "1" },
                  capabilities: { tools: {} },
                }
              : {
                  tools: [{ name: "observe", inputSchema: { type: "object" } }],
                };
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
        });
        const browser = kind === "browser";
        const name = browser ? "mcp_lab__inspect" : "mcp_lab__observe";
        const mcp = new Mcp(f.home, async () => true, {
          project: f.root,
          trustVersion: () => f.issuer.trustVersion,
        });
        await mcp.command(
          "add lab " + JSON.stringify(browser ? { browser: url } : { url }),
          signal(),
        );
        let close = () => mcp.close();
        if (worker) {
          const parent = f.open(f.issuer);
          close = await attachServers(
            new Broker(
              f.issuer,
              parent,
              parent.create("demo", "build").id,
              async () => false,
              "workspace",
            ),
            f.broker,
            {
              name: "reviewer",
              role: "reviewer",
              description: "fixture",
              instructions: "check",
              mode: "build",
              tools: [name],
              mcp: ["lab"],
            },
            "bravo",
            signal(),
            async () => true,
            () => {},
          );
        } else {
          await mcp.command("connect lab", signal());
          f.broker.extension = mcp;
        }
        try {
          assert(f.broker.extension?.tools.some((tool) => tool.name === name));
          f.afterBegin(f.db);
          let refusal: unknown;
          await assert.rejects(
            f.broker.execute(
              {
                id: "probe",
                name,
                arguments: browser ? { width: 375, height: 720 } : {},
              },
              "build",
              signal(),
            ),
            (error: unknown) => {
              refusal = error;
              return (
                error instanceof Error && /trust revoked/i.test(error.message)
              );
            },
          );
          f.verify();
          assert.equal(dispatched, 0);
          const { db, session } = f.reopen();
          assert.deepEqual(db.unknown(session.id), []);
          const receipt = db
            .events(session.id)
            .find((event) => event.type === "operation.finished");
          assert.equal(receipt?.data.result.dispatched, false);
          assert(refusal instanceof McpNotDispatched);
        } finally {
          await close();
        }
      },
    );
  }
}
