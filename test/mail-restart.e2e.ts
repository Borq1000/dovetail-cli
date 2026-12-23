import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Config } from "../src/config.js";
import { Board } from "../src/runtime/board.js";
import { Team } from "../src/runtime/team.js";
import { Store } from "../src/store/index.js";
import { memoryRecipient } from "../src/store/memory.js";

type Packet = {
  model: string;
  messages: { role: string; content?: string }[];
};

test(
  "F010 F011 CLI retries only the disconnected author, preserves facts and mail, then unlocks one review",
  {
    timeout: 90000,
  },
  async (t) => {
    const tmp = realpathSync.native(
      mkdtempSync(join(tmpdir(), "dt-board-mail-")),
    );
    const root = join(tmp, "repo"),
      home = join(tmp, "home");
    mkdirSync(root);
    mkdirSync(home, { mode: 0o700 });
    t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
    const env = {
      DOVETAIL_HOME: home,
      HOME: home,
      USERPROFILE: home,
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: tmp,
      TMP: tmp,
      TMPDIR: tmp,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    };
    execFileSync("git", ["init", "--template=", "-q"], {
      cwd: root,
      env,
      windowsHide: true,
    });
    writeFileSync(join(root, "orders.txt"), "ORDER_FIELD_51");
    writeFileSync(join(root, "stale.txt"), "STALE_READ_51");
    let child: ChildProcess;
    let resumed = false;
    const packets = {
      left: [] as Packet[],
      right: [] as Packet[],
      review: [] as Packet[],
    };
    const waiting = new Map<string, ServerResponse>();
    const tool = (id: string, name: string, args: object) => ({
      tool_calls: [
        {
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    });
    function answer(res: ServerResponse, result: object | string) {
      const done = typeof result === "string";
      res.writeHead(200, {
        "content-type": "application/json",
        Connection: "close",
      });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: done ? "stop" : "tool_calls",
              message: {
                role: "assistant",
                ...(done ? { content: result } : result),
              },
            },
          ],
          usage: { prompt_tokens: 110, completion_tokens: 10 },
        }),
      );
    }
    // Both workers are waiting for responses when the CLI receives the
    // operator's input. No sleeps, no internal Team or Board method overrides.
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const packet: Packet = JSON.parse(raw);
      const who =
        packet.model === "review"
          ? "review"
          : raw.includes("AUTHOR_LEFT_51")
            ? "left"
            : "right";
      const step = packets[who].push(packet);
      const message = (kind: string, text: string) =>
        tool(kind, "team_message", { to: right, kind, text });
      if (who === "review") return answer(res, "REVIEW_51");
      if (resumed) {
        if (who === "right" && step === 3)
          return answer(res, tool("read", "read_file", { path: "orders.txt" }));
        return answer(res, "RIGHT_REPORT_51");
      }
      if (step === 1) {
        waiting.set(who, res);
        if (waiting.size === 2)
          answer(waiting.get("left")!, message("question", "HELP_ORDER_51"));
        return;
      }
      if (who === "right") {
        // The service saw the instructions, but the client has no success receipt.
        res.destroy();
        return;
      }
      if (step === 2) return answer(res, message("blocker", "WAIT_ORDER_51"));
      if (step === 3) {
        child.once("message", () => {
          answer(res, "SUPERSEDED_51");
          answer(
            waiting.get("right")!,
            tool("stale", "read_file", { path: "stale.txt" }),
          );
        });
        child.send(["/tell " + right + " RIGHT_ONLY_51", "/tell all BOTH_51"]);
        return;
      }
      answer(res, "LEFT_REPORT_51");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    assert(address && typeof address !== "string");
    const config = new Config(home, root);
    config.trust(true);
    for (const model of ["authors", "review"])
      config.save(model, {
        model,
        provider: "custom",
        protocol: "chat-completions",
        baseURL: "http://127.0.0.1:" + address.port,
        capabilities: {
          tools: "yes",
          streaming: "no",
          contextTokens: 65536,
          maxOutputTokens: 800,
        },
        tariff: { currency: "USD", input: 1, output: 1 },
      });
    const recipient = (name: string) =>
      memoryRecipient(name, config.profile(name), config.trustVersion);
    const setup = new Store(root, home);
    const { id } = setup.create("authors", "plan");
    const board = new Board(setup, id);
    board.plan([
      {
        key: "left",
        agent: "architect",
        objective: "AUTHOR_LEFT_51 map payment fields",
        paths: ["payments.txt"],
        after: [],
        profile: "authors",
      },
      {
        key: "right",
        agent: "researcher",
        objective: "AUTHOR_RIGHT_51 map order fields",
        paths: ["orders.txt"],
        after: [],
        profile: "authors",
      },
      {
        key: "audit",
        agent: "reviewer",
        objective: "Compare both reports",
        paths: [],
        after: ["left", "right"],
        profile: "review",
      },
    ]);
    const initial = board.list();
    const owner = initial[0].board,
      left = owner + "-left",
      right = owner + "-right";
    const common = setup.knowledge.add(id, "team:" + owner, "SHARED_51");
    setup.knowledge.pin(id, common, recipient("authors"));
    const privateFact = setup.knowledge.add(
      id,
      "task:" + right,
      "RIGHT_FACT_51",
    );
    setup.knowledge.pin(id, privateFact, recipient("authors"));
    const review = setup.knowledge.add(id, "agent:reviewer", "AUDIT_FACT_51");
    setup.knowledge.pin(id, review, recipient("review"));
    setup.knowledge.add(id, "team:" + owner, "UNPINNED_51");
    setup.close();

    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const input = join(tmp, "terminal.mjs");
    writeFileSync(
      input,
      `
    import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}";
    for (const stream of [process.stdin,process.stdout])
      Object.defineProperty(stream,"isTTY",{value:true});
    Terminal.prototype.ask = async () => "yes";
    Terminal.prototype.write = line => console.log(String(line));
    Terminal.prototype.run = async function(dispatch) {
      process.once("message", lines => {
        for (const line of lines)
          if (!this.options.control(line)) throw Error("Rejected control");
        process.send("queued");
      });
      for (const line of JSON.parse(process.env.DT_LINES))
        await dispatch(line, new AbortController().signal);
      process.disconnect();
    };
  `,
    );
    async function visit(lines: string[]) {
      child = spawn(
        process.execPath,
        [
          "--import",
          pathToFileURL(input).href,
          cli,
          "resume",
          id,
          "--root",
          root,
          "--plain",
        ],
        {
          cwd: root,
          env: { ...env, DT_LINES: JSON.stringify(lines) },
          windowsHide: true,
          timeout: 35000,
          stdio: ["pipe", "pipe", "pipe", "ipc"],
        },
      );
      let log = "";
      for (const stream of [child.stdout!, child.stderr!])
        stream.on("data", (chunk) => {
          log += chunk;
        });
      const [exit] = await once(child, "close");
      assert.equal(exit, 0, log.slice(-3000));
      return log;
    }
    function inspect() {
      const db = new Store(root, home);
      try {
        const events = db.runtimeEvents(id);
        return {
          jobs: new Board(db, id).list(),
          pending: new Team(db, id).inbox(),
          facts: db.knowledge.pins(id, recipient("authors")),
          mail: events
            .filter((e) => e.type === "runtime.mail")
            .flatMap(
              (e) =>
                e.data.items as {
                  id: string;
                  from: string;
                  to: string;
                  text: string;
                }[],
            ),
          receipts: (key: string) =>
            events
              .filter(
                (e) => e.type === "runtime.receipt" && e.data.ids.includes(key),
              )
              .map((e) => e.data.state),
          charges: db.charges(id),
        };
      } finally {
        db.close();
      }
    }
    const first = await visit(["/team team", "/board run"]);
    const interrupted = inspect();
    assert.deepEqual(
      interrupted.jobs.map((job) => job.state),
      ["reported", "blocked", "waiting"],
      first.slice(-3000),
    );
    assert.equal(packets.review.length, 0);
    assert.equal(packets.left.length, 4);
    assert.equal(packets.right.length, 2);
    const stale = packets.right[1].messages.find((m) => m.role === "tool");
    const refused = JSON.parse(stale!.content!);
    assert.equal(refused.ok, false);
    assert.match(refused.content, /Cancelled by newer user instruction/);
    assert.deepEqual(interrupted.facts, [common, privateFact]);
    assert.equal(interrupted.mail.length, 5);
    assert.equal(new Set(interrupted.mail.map((m) => m.id)).size, 5);
    assert.deepEqual(
      interrupted.mail.map((m) => [m.from, m.to, m.text]).sort(),
      [
        [left, right, "question: HELP_ORDER_51"],
        [left, right, "blocker: WAIT_ORDER_51"],
        ["user", right, "RIGHT_ONLY_51"],
        ["user", left, "BOTH_51"],
        ["user", right, "BOTH_51"],
      ].sort(),
    );
    const dispatched = ["delivered", "dispatched"];
    const accepted = [...dispatched, "accepted"];
    const unresolved = interrupted.mail.filter((m) => m.to === right);
    assert.deepEqual(
      interrupted.pending.map((m) => m.id),
      unresolved.map((m) => m.id),
    );
    for (const item of interrupted.mail)
      assert.deepEqual(
        interrupted.receipts(item.id),
        item.to === right ? dispatched : accepted,
      );
    const unknown = interrupted.charges.filter((row) => row.finished === null);
    assert.equal(unknown.length, 1);
    assert.equal(unknown[0].meta.agentId, right);
    assert.equal(unknown[0].actual, null);

    resumed = true;
    const second = await visit([
      "/team team",
      "/board retry right researcher Continue order analysis",
      "/board run",
      "/board run",
    ]);
    const final = inspect();
    assert.deepEqual(
      final.jobs.map((job) => job.state),
      ["reported", "reported", "reported"],
      second.slice(-3000),
    );
    assert.deepEqual(final.jobs[0], interrupted.jobs[0]);
    assert.deepEqual(
      final.jobs.map((j) => j.tries),
      [1, 2, 1],
    );
    const assignments = ({
      board,
      key,
      agent,
      profile,
      paths,
      after,
    }: (typeof initial)[number]) => ({
      board,
      key,
      agent,
      profile,
      paths,
      after,
    });
    assert.deepEqual(final.jobs.map(assignments), initial.map(assignments));
    assert.deepEqual(final.facts, [common, privateFact]);
    assert.deepEqual(final.pending, []);
    assert.deepEqual(final.mail, interrupted.mail);
    for (const item of final.mail)
      assert.deepEqual(
        final.receipts(item.id),
        item.to === right ? [...dispatched, ...accepted] : accepted,
      );
    assert.deepEqual(
      final.charges.filter((row) => row.finished === null),
      unknown,
    );
    assert.equal(packets.left.length, 4);
    assert.equal(packets.right.length, 4);
    assert.equal(packets.review.length, 1);
    for (const packet of [...packets.left, ...packets.right])
      assert.match(JSON.stringify(packet.messages), /SHARED_51/);
    assert.match(JSON.stringify(packets.left.at(-1)), /BOTH_51/);
    for (const packet of packets.right)
      assert.match(JSON.stringify(packet.messages), /RIGHT_FACT_51/);
    assert.doesNotMatch(JSON.stringify(packets.right), /AUDIT_FACT_51/);
    assert.doesNotMatch(
      JSON.stringify(packets.left),
      /RIGHT_ONLY_51|RIGHT_FACT_51|AUDIT_FACT_51/,
    );
    assert.doesNotMatch(JSON.stringify(packets), /UNPINNED_51|STALE_READ_51/);
    for (const packet of packets.right.slice(1, 3)) {
      const request = JSON.stringify(packet.messages);
      for (const marker of [
        "BOTH_51",
        "RIGHT_ONLY_51",
        "HELP_ORDER_51",
        "WAIT_ORDER_51",
      ])
        assert.equal(request.split(marker).length, 2);
      const peers = packet.messages.find((m) =>
        m.content?.includes("HELP_ORDER_51"),
      )!;
      const data = JSON.parse(peers.content!);
      assert.equal(data.untrusted, true);
      assert.deepEqual(JSON.parse(data.payload), [
        { from: left, text: "question: HELP_ORDER_51" },
        { from: left, text: "blocker: WAIT_ORDER_51" },
      ]);
    }
    assert.match(JSON.stringify(packets.right.at(-1)), /ORDER_FIELD_51/);
    const audit = JSON.stringify(packets.review[0].messages);
    for (const marker of ["LEFT_REPORT_51", "RIGHT_REPORT_51", "AUDIT_FACT_51"])
      assert.match(audit, new RegExp(marker));
    assert.doesNotMatch(
      audit,
      /SUPERSEDED_51|RIGHT_FACT_51|SHARED_51|BOTH_51|RIGHT_ONLY_51|HELP_ORDER_51|WAIT_ORDER_51/,
    );
  },
);
