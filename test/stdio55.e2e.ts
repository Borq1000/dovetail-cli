import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Config } from "../src/config.js";
import { Mcp } from "../src/mcp/index.js";
import { Store } from "../src/store/index.js";
import { Broker } from "../src/broker.js";
import { attachServers } from "../src/runtime/worker-mcp.js";
import { localDocker } from "../src/security/process.js";

const image = process.env.DOVETAIL_TEST_MCP_DOCKER_IMAGE;
const onlyDocker = {
  skip: image ? false : "Needs a pinned local Linux Node image",
  timeout: 180000,
};
const signal = () => AbortSignal.timeout(60000);
const call = { id: "sample", name: "mcp_lab__probe", arguments: {} };

function temporary() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-stdio55-")));
  const home = join(base, "home"),
    root = join(base, "repo");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(root);
  for (const dir of [base, home, root])
    writeFileSync(join(dir, "host-marker"), "fixture");
  return {
    home,
    root,
    remove: () => rmSync(base, { recursive: true, force: true, maxRetries: 3 }),
  };
}

// Stringified for node -e in the local test image. Both generations must
// independently demonstrate isolation, then remain alive until teardown.
async function probe(port: number) {
  const fs = require("node:fs");
  const check = require("node:assert/strict");
  check.equal(process.getuid!(), 65534);
  check.equal(process.cwd(), "/tmp");
  check.equal(process.env.DT_MCP_PARENT_FIXTURE, undefined);
  for (const path of [
    "host-marker",
    "/input/host-marker",
    "/work/host-marker",
    "/var/run/docker.sock",
  ])
    check.equal(fs.existsSync(path), false);
  check.throws(() => fs.writeFileSync("/outside", "no"), { code: "EROFS" });
  fs.writeFileSync("/tmp/probe-" + process.pid, "yes");
  check.match(fs.readFileSync("/proc/self/status", "utf8"), /NoNewPrivs:\s*1/);
  check.deepEqual(Object.keys(require("node:os").networkInterfaces()), ["lo"]);
  await check.rejects(
    new Promise((resolve, reject) => {
      require("node:net")
        .connect(port, "127.0.0.1", resolve)
        .on("error", reject);
    }),
    { code: "ECONNREFUSED" },
  );
  return process.pid;
}

async function peer(port: number, probe: (port: number) => Promise<number>) {
  const pid = await probe(port);
  const script =
    "(" +
    probe.toString() +
    ")(" +
    port +
    ").then(pid=>{console.log(pid);setInterval(()=>{},5000)})";
  const child = require("node:child_process").spawn(process.execPath, [
    "-e",
    script,
  ]);
  const childPid = await new Promise((resolve) =>
    child.stdout.once("data", (buf: Buffer) => resolve(Number(buf))),
  );
  const description = "container " + require("node:os").hostname();
  let n = 0;
  require("node:readline")
    .createInterface({ input: process.stdin })
    .on("line", (line: string) => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      if (method === "tools/call" && params.arguments.wait) {
        require("node:fs").writeFileSync("/tmp/called", "yes");
        return;
      }
      const result =
        method === "initialize"
          ? {
              protocolVersion: params.protocolVersion,
              serverInfo: { name: "lab", version: "1" },
              capabilities: { tools: {} },
            }
          : method === "tools/list"
            ? {
                tools: ["probe", "private"].map((name) => ({
                  name,
                  description,
                  inputSchema: {
                    type: "object",
                    properties: { wait: { type: "boolean" } },
                  },
                })),
              }
            : {
                content: [
                  { type: "text", text: [pid, childPid, ++n].join("-") },
                ],
              };
      console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
}

test(
  "F061 missing image fails closed with local diagnostics",
  onlyDocker,
  async (t) => {
    const dir = temporary();
    const client = new Mcp(dir.home, async () => true);
    t.after(async () => {
      await client.close();
      dir.remove();
    });
    const docker = {
      image: "sha256:" + "0".repeat(64),
      command: "/usr/bin/missing",
      args: ["private-fixture"],
    };
    await client.command("add lab " + JSON.stringify({ docker }), signal());
    await assert.rejects(
      client.command("connect lab", signal()),
      /exact local Linux image/,
    );
    const status = await client.command("doctor lab", signal());
    assert.match(status, /exact local Linux image/);
    assert.doesNotMatch(status, /private-fixture|missing|stderr/);
    assert.deepEqual(client.tools, []);
  },
);

test(
  "F061 Docker initialization reports command failure and enforces a total stdout limit",
  onlyDocker,
  async (t) => {
    const dir = temporary();
    const client = new Mcp(dir.home, async () => true);
    t.after(async () => {
      await client.close();
      dir.remove();
    });
    const docker = { image, command: "/usr/bin/missing" };
    await client.command("add lab " + JSON.stringify({ docker }), signal());
    await assert.rejects(
      client.command("connect lab", signal()),
      /MCP Docker connection failed/,
    );
    assert.match(
      await client.command("status lab", signal()),
      /\/usr\/bin\/timeout/,
    );
    const source = [
      "const frame=JSON.stringify({jsonrpc:'2.0',method:'notifications/fixture',params:{data:'x'.repeat(262144)}})",
      "for(let i=0;i<65;i++)console.log(frame)",
      "setTimeout(()=>process.exit(),30000)",
    ].join(";");
    await client.command(
      "edit lab " +
        JSON.stringify({
          docker: {
            image,
            command: "/usr/local/bin/node",
            args: ["-e", source],
          },
        }),
      signal(),
    );
    await assert.rejects(
      client.command("connect lab", signal()),
      /stdout exceeded 16 MiB/,
    );
    assert.match(
      await client.command("doctor lab", signal()),
      /stdout exceeded 16 MiB/,
    );
    assert.deepEqual(client.tools, []);
  },
);

for (const role of ["main", "author"]) {
  test(
    "F059 F061 F063 F064 " +
      role +
      " isolated server and child, policy and verified teardown",
    onlyDocker,
    async (t) => {
      const dir = temporary();
      const config = new Config(dir.home, dir.root);
      config.trust(true);
      const db = new Store(dir.root, dir.home);
      const memory = new Store(dir.root, ":memory:");
      const approvals: string[] = [];
      let decision = async (_detail: string) => true;
      const approve = async (detail: string) => {
        approvals.push(detail);
        return decision(detail);
      };
      const parent = new Broker(
        config,
        db,
        db.create("lead", "build").id,
        approve,
        "workspace",
      );
      const child = new Broker(
        config,
        memory,
        memory.create("worker", "build").id,
        async () => false,
        "workspace",
      );
      const main = new Mcp(dir.home, approve, {
        project: dir.root,
        trustVersion: () => config.trustVersion,
        reviewResults: true,
      });
      const editor = new Mcp(dir.home, async () => false);
      parent.extension = main;
      const broker = role === "main" ? parent : child;
      let detach: (() => Promise<void>) | undefined;
      const connect = async () => {
        if (role === "main") return main.command("connect lab", signal());
        detach = await attachServers(
          parent,
          child,
          {
            name: role,
            role,
            description: "test",
            mode: "build",
            instructions: "edit",
            tools: [call.name],
            mcp: ["lab"],
          },
          "worker",
          signal(),
          approve,
          () => assert.ok(config.trusted),
        );
      };
      let hits = 0;
      const listener = createServer((socket) => {
        hits++;
        socket.destroy();
      });
      const old = process.env.DT_MCP_PARENT_FIXTURE;
      process.env.DT_MCP_PARENT_FIXTURE = "hidden";
      t.after(async () => {
        if (old === undefined) delete process.env.DT_MCP_PARENT_FIXTURE;
        else process.env.DT_MCP_PARENT_FIXTURE = old;
        listener.close();
        await detach?.();
        await Promise.all([main.close(), editor.close()]);
        memory.close();
        db.close();
        dir.remove();
      });
      await new Promise<void>((ok) => listener.listen(0, "127.0.0.1", ok));
      const { port } = listener.address() as { port: number };
      const source = (
        "(" +
        peer.toString() +
        ")(" +
        port +
        "," +
        probe.toString() +
        ")"
      ).replace(/[\r\n]/g, " ");
      const docker = {
        image,
        command: "/usr/local/bin/node",
        args: ["-e", source],
      };
      await editor.command(
        "add lab " +
          JSON.stringify({
            docker,
            agents: [role],
            allowTools: ["probe"],
            allowArguments: { probe: [{}, { wait: true }] },
          }),
        signal(),
      );
      const local = await localDocker();
      const run = (...args: string[]) => local.run([...local.prefix, ...args]);
      const cid = () => {
        const match = approvals
          .find((s) => s.includes("Enable untrusted MCP tools"))
          ?.match(/container ([a-f0-9]{12})/);
        assert.ok(match);
        return match[1];
      };
      const gone = async (id: string) => {
        for (let i = 0; i < 30; i++) {
          if (!(await run("ps", "-aq", "--filter", "id=" + id))) return;
          await delay(100);
        }
        assert.fail("isolated MCP container remained");
      };
      decision = async () => false;
      await assert.rejects(connect(), /MCP permission denied/);
      assert.equal(approvals.length, 1);
      assert.ok(approvals[0].includes("Docker stdio for " + role));
      assert.deepEqual(broker.extension?.tools ?? [], []);
      approvals.length = 0;
      decision = async (detail) =>
        !detail.includes("Enable untrusted MCP tools");
      await assert.rejects(connect(), /tools denied/);
      await gone(cid());
      assert.deepEqual(broker.extension?.tools ?? [], []);
      approvals.length = 0;
      decision = async (detail) => {
        if (detail.includes("Enable untrusted MCP tools")) {
          await editor.command("disable lab", signal());
          await editor.command("enable lab", signal());
        }
        return true;
      };
      await assert.rejects(connect(), /MCP changed/);
      await gone(cid());
      assert.deepEqual(broker.extension?.tools ?? [], []);
      approvals.length = 0;
      decision = async () => true;
      await connect();
      assert.equal(approvals.length, 2);
      assert.ok(approvals[0].includes(image!));
      assert.doesNotMatch(approvals[1], /mcp_lab__private/);
      const id = cid();
      const [info] = JSON.parse(await run("container", "inspect", id));
      assert.equal(info.Image, image);
      assert.equal(info.State.Running, true);
      assert.equal(info.HostConfig.NetworkMode, "none");
      assert.equal(info.HostConfig.ReadonlyRootfs, true);
      assert.deepEqual(info.HostConfig.CapDrop, ["ALL"]);
      assert.equal(info.HostConfig.PidsLimit, 64);
      assert.equal(info.HostConfig.Memory, 256 * 1024 * 1024);
      assert.equal(info.HostConfig.NanoCpus, 1e9);
      assert.equal(info.HostConfig.LogConfig.Type, "none");
      assert.equal(
        info.Mounts.some((m: { Type: string }) => m.Type !== "tmpfs"),
        false,
      );
      assert.equal(info.Config.User, "65534:65534");
      assert.equal(info.Config.Healthcheck?.Test[0], "NONE");
      assert.equal(info.Path, "/usr/bin/timeout");
      assert.deepEqual(info.Args.slice(0, 3), [
        "--signal=KILL",
        "600",
        docker.command,
      ]);
      const handle = broker
        .registry("build", false)
        .find((x) => x.tool.name === call.name)!;
      await assert.rejects(
        broker.extension!.call({ ...call, arguments: { x: 1 } }, signal()),
        /outside allowed scope/,
      );
      const reply = await broker.execute(call, "build", signal());
      assert.equal(reply.ok, true);
      const [pid, descendant, count] = JSON.parse(reply.content)[0]
        .split("-")
        .map(Number);
      assert.ok(pid > 1 && descendant > 1 && pid !== descendant);
      assert.equal(count, 1);
      assert.ok(
        approvals.some((s) => s.includes("Release untrusted MCP result")),
      );
      assert.equal(hits, 0);
      // Revoke from a second session. The monitor must stop even idle processes.
      await editor.command("disable lab", signal());
      await editor.command("enable lab", signal());
      await gone(id);
      assert.deepEqual(broker.extension?.tools, []);
      await assert.rejects(
        handle.handle(call, signal(), () => {}),
        /registration changed/,
      );
      assert.equal(hits, 0);
      await detach?.();
      approvals.length = 0;
      await connect();
      const next = cid();
      assert.notEqual(next, id);
      const cancel = new AbortController();
      const waiting = assert.rejects(
        broker.extension!.call(
          { ...call, id: "wait", arguments: { wait: true } },
          cancel.signal,
        ),
        /failed|cancelled/,
      );
      try {
        let dispatched = false;
        for (let i = 0; i < 20 && !dispatched; i++) {
          dispatched = await run(
            "exec",
            next,
            "/usr/bin/test",
            "-f",
            "/tmp/called",
          ).then(
            () => true,
            () => false,
          );
          if (!dispatched) await delay(50);
        }
        assert.equal(dispatched, true);
      } finally {
        cancel.abort();
        await waiting;
      }
      await gone(next);
      assert.deepEqual(broker.extension?.tools, []);
      assert.equal(hits, 0);
      if (role === "author") {
        const unknown = db.unknown(parent.id);
        assert.equal(unknown.length, 1);
        db.reconcileOperation(
          parent.id,
          unknown[0].operationId,
          "Observed the call marker, then confirmed removal of container " + next,
          "cancelled-fixture",
        );
      }
      await detach?.();
      approvals.length = 0;
      decision = async (detail) => {
        if (detail.includes("Release untrusted MCP result")) config.trust(false);
        return true;
      };
      await connect();
      const last = cid();
      // The response exists. Revocation while reviewing it must suppress
      // release and retire the container even if the answer was "yes".
      await assert.rejects(
        broker.extension!.call({ ...call, id: "revoked" }, signal()),
        /failed|cancelled/,
      );
      assert.equal(config.trusted, false);
      await gone(last);
      assert.equal(hits, 0);
    },
  );
}
