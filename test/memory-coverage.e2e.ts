import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Config } from "../src/config.js";
import { Broker } from "../src/broker.js";
import { Board } from "../src/runtime/board.js";
import { AgentRegistry } from "../src/runtime/registry.js";
import { Store } from "../src/store/index.js";
import { knowledgeCommand } from "../src/store/commands.js";
import { memoryRecipient, type Fact } from "../src/store/memory.js";

function project(t: test.TestContext) {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-pins-")));
  const home = join(temp, "state"),
    root = join(temp, "project");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 4 }));
  const config = new Config(home, root);
  config.trust(true);
  return { temp, home, root, config };
}

test("F196 two sessions approving the same version cannot overwrite each other or reuse the stale team pin", async (t) => {
  const { home, root, config } = project(t);
  const a = new Store(root, home),
    b = new Store(root, home);
  try {
    const first = a.create("demo"),
      second = b.create("demo");
    const note = a.knowledge.add(first.id, "team:lab", "ORIGINAL_NOTE");
    const audience = { team: "lab", recipient: memoryRecipient("demo") };
    a.knowledge.pin(first.id, note, audience.recipient);
    b.knowledge.pin(second.id, note, audience.recipient);
    const snapshot = a.knowledge.snapshot(first.id, audience);
    assert.equal(snapshot.refs.length, 1);
    const previews: string[] = [];
    const update = (
      store: Store,
      session: typeof first,
      text: string,
      approve: () => Promise<boolean>,
    ) =>
      knowledgeCommand(
        "memory",
        "edit " + note.id + " " + text,
        session,
        new Broker(
          config,
          store,
          session.id,
          async (preview) => {
            previews.push(JSON.parse(preview).change.text);
            return approve();
          },
          "ask",
        ),
        new AbortController().signal,
      );
    await assert.rejects(
      update(a, first, "LATE_CHANGE", async () => {
        await update(b, second, "WINNING_CHANGE", async () => true);
        return true;
      }),
      /changed since preview/,
    );
    assert.deepEqual(previews, ["ORIGINAL_NOTE", "ORIGINAL_NOTE"]);
    const result = a.knowledge.find(first.id, note.id);
    assert.equal(result.text, "WINNING_CHANGE");
    assert.equal(result.version, 2);
    assert.equal(result.replaces, 1);
    assert.deepEqual(b.knowledge.find(second.id, note.id), result);
    assert.deepEqual(a.knowledge.context(first.id, audience), []);
    assert.deepEqual(b.knowledge.context(second.id, audience), []);
    assert.throws(
      () =>
        snapshot.verify(audience.recipient, [
          { role: "user", content: snapshot.lines[0] },
        ]),
      /changed/,
    );
  } finally {
    a.close();
    b.close();
  }
});

test("F198 a rejected alternative is explicit, editable and never inferred for a generic comparison", async (t) => {
  const { home, root, config } = project(t);
  const db = new Store(root, home);
  try {
    const s = db.create("demo");
    const previews: string[] = [];
    const b = new Broker(
      config,
      db,
      s.id,
      async (preview) => {
        previews.push(preview);
        return true;
      },
      "ask",
    );
    const memory = (arg: string) =>
      knowledgeCommand("memory", arg, s, b, new AbortController().signal);
    await memory("save decision Local | Latency | rejected: Remote");
    const fact = db.knowledge.list(s.id)[0];
    assert.equal(JSON.parse(previews[0]).alternativeStatus, "rejected");
    assert.equal(fact.alternative, "Remote");
    assert.match(
      db.knowledge.document("DECISIONS.md"),
      /"alternativeStatus": "rejected"/,
    );
    await memory("edit " + fact.id + " Cloud | Storage | Hybrid");
    const edited = db.knowledge.find(s.id, fact.id);
    assert.equal(edited.alternative, "Hybrid");
    assert.ok(!Object.hasOwn(edited, "alternativeStatus"));
    await assert.rejects(
      memory(
        "edit " +
          fact.id +
          " Cloud | Storage | rejected: Hybrid | silently lost",
      ),
      /alternative/,
    );
    assert.deepEqual(db.knowledge.find(s.id, fact.id), edited);
    assert.equal(previews.length, 2);
  } finally {
    db.close();
  }
});

type Packet = {
  path: string;
  model: string;
  wire: string;
  pins: Fact[];
};

test("F195 F196 F198 six compact and restart cycles deliver only approved facts to ordinary workers and the selected model", async (t) => {
  const { temp, root, home, config } = project(t);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    COMSPEC: process.env.COMSPEC,
    PATHEXT: process.env.PATHEXT,
    HOME: home,
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    DOVETAIL_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  };
  execFileSync("git", ["init", "--template=", "-q"], {
    cwd: root,
    env,
    windowsHide: true,
  });
  writeFileSync(join(root, "source.txt"), "Test fixture");
  const packets: Packet[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const wire = Buffer.concat(chunks).toString("utf8");
    const { model, messages } = JSON.parse(wire);
    const pins: Fact[] = messages.flatMap((m: { content: string }) =>
      m.content
        .split("\n")
        .filter((line) => line.startsWith("Pinned user memory "))
        .map((line) => JSON.parse(line.slice("Pinned user memory ".length))),
    );
    packets.push({ path: req.url!, model, wire, pins });
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          {
            message: { role: "assistant", content: "Reviewed fixture" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  for (const profile of ["a", "b"])
    config.save(profile, {
      provider: "custom",
      protocol: "chat-completions",
      model: "model-" + profile,
      baseURL: "http://127.0.0.1:" + address.port + "/" + profile,
      capabilities: {
        tools: "yes",
        streaming: "no",
        contextTokens: 65536,
        maxOutputTokens: 1024,
      },
      tariff: { currency: "USD", input: 1, output: 1 },
    });
  const registry = new AgentRegistry(config);
  const members = ["alpha", "bravo", "scoped"];
  for (const name of [...members, "outside"]) {
    await registry.command(
      "create " +
        name +
        " " +
        JSON.stringify({
          role: "observer",
          mode: "review",
          instructions: "Observe only",
          ...(name === "scoped" ? { readPaths: ["source.txt"] } : {}),
        }),
      async () => true,
    );
  }
  await registry.command(
    "team create lab " + members.join(","),
    async () => true,
  );
  await registry.command("team create other outside", async () => true);
  const db = new Store(root, home);
  const session = db.create("a", "plan");
  const { id } = session;
  const decisions: Fact[] = [];
  const notes: Fact[] = [];
  try {
    for (const name of members)
      notes.push(db.knowledge.add(id, "agent:" + name, "PIN_PERSONAL_" + name));
    notes.push(db.knowledge.add(id, "team:lab", "PIN_TEAM_lab"));
    db.knowledge.add(id, "team:lab", "PIN_NEVER_APPROVED");
    const broker = new Broker(config, db, id, async () => true, "ask");
    for (let i = 0; i < 6; i++) {
      await knowledgeCommand(
        "memory",
        "save decision PIN_CHOICE_" +
          i +
          " | PIN_REASON_" +
          i +
          " | отклонено: PIN_ALT_" +
          i,
        session,
        broker,
        new AbortController().signal,
      );
      const decision = db.knowledge.list(id).at(-1)!;
      assert.equal(decision.text, "PIN_CHOICE_" + i);
      assert.equal(decision.reason, "PIN_REASON_" + i);
      assert.equal(decision.alternative, "PIN_ALT_" + i);
      assert.equal(decision.alternativeStatus, "rejected");
      decisions.push(decision);
    }
  } finally {
    db.close();
  }

  const tty = join(temp, "terminal.mjs");
  writeFileSync(
    tty,
    `
    import assert from "node:assert/strict";
    import {Terminal} from "${new URL("../src/tui/index.js", import.meta.url).href}";
    for(const stream of [process.stdin,process.stdout])
      Object.defineProperty(stream,"isTTY",{value:true});
    Terminal.prototype.run=async function(dispatch){
      for(const [command,...answers] of JSON.parse(process.env.DT_INPUT)){
        this.ask=async label=>{assert.ok(answers.length,command+" "+label);return answers.shift()};
        await dispatch(command,new AbortController().signal);
        assert.deepEqual(answers,[],command);
      }
    };
  `,
  );
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  async function visit(input: string[][]) {
    const from = packets.length;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        pathToFileURL(tty).href,
        cli,
        "resume",
        id,
        "--plain",
        "--root",
        root,
      ],
      {
        cwd: root,
        env: { ...env, DT_INPUT: JSON.stringify(input) },
        windowsHide: true,
        timeout: 60000,
      },
    );
    assert.ok(packets.length > from, stdout.slice(-1400));
    return packets.slice(from);
  }
  function prepare(names: string[], cycle?: number) {
    const store = new Store(root, home);
    try {
      store.resume(id);
      const board = new Board(store, id);
      assert.ok(
        board.list().every((job) => job.state === "reported"),
        "Earlier worker did not report",
      );
      board.plan(
        names.map((agent) => ({
          key: agent,
          agent,
          objective: "Observe FIXTURE_" + agent,
          paths: [],
          after: [],
        })),
      );
      if (cycle) {
        store.append(id, "message.user", {
          content: "Keep compact cycle " + cycle,
        });
        store.append(id, "tool.result", {
          name: "read_file",
          ok: true,
          content: "x".repeat(9000),
        });
      }
    } finally {
      store.close();
    }
  }
  function inspect(packet: Packet, profile: string, expected: Fact[]) {
    assert.equal(packet.model, config.profile(profile)!.model);
    assert.equal(packet.path, "/" + profile + "/chat/completions");
    assert.deepEqual(packet.pins, expected);
    // Look beyond the structured pins: no note may leak in a prompt, history or tool schema.
    assert.deepEqual(
      packet.wire.match(/PIN_[A-Za-z_0-9]+/g) ?? [],
      expected.flatMap((f) => [
        f.text,
        ...(f.reason ? [f.reason, f.alternative!] : []),
      ]),
    );
  }
  function workers(batch: Packet[], profile: string, enabled: boolean) {
    assert.equal(batch.length, 3);
    for (const [index, name] of members.entries()) {
      const found = batch.filter((p) => p.wire.includes("FIXTURE_" + name));
      assert.equal(found.length, 1, name);
      inspect(
        found[0],
        profile,
        enabled && name !== "scoped" ? [notes[index], notes[3]] : [],
      );
    }
  }
  const pin = (f: Fact) => ["/memory pin " + f.id, "yes"];
  const run = [["/team team lab"], ["/board run", "yes"]];
  let previous = 0;
  for (let n = 1; n <= 6; n++) {
    prepare(members, n);
    const batch = await visit([
      ...(n === 1 ? [...notes, ...decisions].map(pin) : []),
      ["/compact"],
      ...run,
    ]);
    workers(batch, "a", true);
    const store = new Store(root, home);
    try {
      const current = store.summary(id)!;
      assert.ok(current.to > previous);
      previous = current.to;
      assert.deepEqual(
        store.knowledge.list(id).filter((f) => f.scope === "decision"),
        decisions,
      );
    } finally {
      store.close();
    }
  }
  prepare(["outside"]);
  const selected = decisions.filter((_, i) => i % 2 === 0);
  const handoff = await visit([
    ["/team team other"],
    ["/board run", "yes"],
    ["/team single"],
    ["Review choices", "yes"],
    ["/model b", "empty", "yes"],
    ["Before approval", "yes"],
    ...selected.map(pin),
    ["After approval", "yes"],
  ]);
  assert.equal(handoff.length, 4);
  assert.match(handoff[0].wire, /FIXTURE_outside/);
  inspect(handoff[0], "a", []);
  inspect(handoff[1], "a", decisions);
  inspect(handoff[2], "b", []);
  inspect(handoff[3], "b", selected);
  prepare(members);
  workers(await visit(run), "b", false);
  prepare(members);
  workers(await visit([...notes.map(pin), ...run]), "b", true);
  // Keep the profile ID and endpoint. Without a transfer or a session reset,
  // rotating just the model must still make the old approval inapplicable.
  config.save("b", { ...config.profile("b")!, model: "rotated-b" });
  prepare(members);
  const rotated = await visit([
    ...run,
    ["/team single"],
    ["Recheck choices", "yes"],
  ]);
  assert.equal(rotated.length, 4);
  workers(rotated.slice(0, 3), "b", false);
  inspect(rotated[3], "b", []);
  t.diagnostic(
    JSON.stringify({
      packets: packets.length,
      compactions: 6,
      decisions: decisions.length,
    }),
  );
});
