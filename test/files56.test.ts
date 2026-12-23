import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { run as runAgent } from "../src/runner.js";
import { Store } from "../src/store/index.js";
import { FileTools } from "../src/tools/index.js";

const digest = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");

function project(t: TestContext) {
  const base = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "dt-files56-")),
  );
  const root = join(base, "repo");
  fs.mkdirSync(root);
  const state = join(base, "state");
  fs.mkdirSync(state);
  const open = () => new FileTools(root, state, "files");
  const at = (path: string) => join(root, path);
  const write = (path: string, text: string | Buffer) =>
    fs.writeFileSync(at(path), text);
  const read = (path: string) => fs.readFileSync(at(path));
  const broker = () => {
    const config = new Config(state, root);
    config.trust(true);
    const db = new Store(root, ":memory:");
    t.after(() => db.close());
    const prompts: string[] = [];
    const app = new Broker(
      config,
      db,
      db.create("fixture", "build").id,
      async (text) => {
        prompts.push(text);
        return true;
      },
      "workspace",
    );
    let serial = 0;
    const run = (name: string, args: Record<string, unknown>) =>
      app.execute(
        { name, arguments: args, id: String(++serial) },
        "build",
        AbortSignal.timeout(30000),
      );
    return { app, run, prompts };
  };
  t.after(() =>
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 }),
  );
  return { open, at, read, write, broker };
}

test("F156 UTF-8 after 1 MiB uses physical lines and a whole-file byte hash", (t) => {
  const { open, write } = project(t);
  const files = open();
  const path = "данные.txt";
  const text =
    "\uFEFFпервая\r\n" +
    "я".repeat(530000) +
    "\r\nтретья\r\nчетвёртая\r\nAPI_KEY=fixture_private_string\r\n";
  write(path, text);
  const view = (start: number, end: number) =>
    JSON.parse(files.read("read_file", { path, start, end }));
  assert.deepEqual(view(3, 4), {
    path,
    start: 3,
    end: 4,
    hash: digest(text),
    bom: true,
    lineEndings: "crlf",
    bytes: Buffer.byteLength(text),
    content: "третья\nчетвёртая",
    truncated: false,
    readOnly: true,
  });
  assert.equal(view(1, 1).content, "первая");
  assert.equal(view(2, 2).truncated, true);
  assert.equal(view(5, 9).end, 5);
  assert.equal(view(5, 9).content, "API_KEY=[redacted]\n");
  assert.throws(() => view(6, 6), /Invalid range/);
  assert.throws(() => view(3, 2004), /2001/);
  write(path, text.replace("первая", "другая"));
  assert.notEqual(view(3, 4).hash, digest(text));
  assert.throws(() => files.prepare("write_file", { path, content: "x" }));
});

test("F156 neither a sliced multiline credential nor invalid UTF-8 discloses its body", (t) => {
  const { open, write } = project(t);
  const files = open();
  const path = "text";
  const body = "fixture_body_hidden";
  const view = (start: number, end: number) =>
    files.read("read_file", { path, start, end });
  for (const prefix of ["x\n", "x".repeat(1048577) + "\n"]) {
    for (const marker of [
      "-----BEGIN PRIVATE KEY-----",
      "password=",
      "Bearer",
    ]) {
      write(
        path,
        prefix + marker + "\n" + body + "\n-----END PRIVATE KEY-----",
      );
      assert.doesNotMatch(view(3, 3), new RegExp(body));
      assert.throws(
        () => view(7, 7),
        (error) => !String(error).includes(body),
      );
    }
    write(
      path,
      Buffer.concat([Buffer.from(prefix + body), Buffer.from([255])]),
    );
    assert.throws(
      () => view(2, 2),
      (error) => !String(error).includes(body),
    );
  }
});

test("F157 exact BOM, CRLF and missing final newline survive create, rewrite and restart undo", (t) => {
  const { open, at, read } = project(t);
  const path = "код.ts";
  const before = "\uFEFFпервая\r\nвторая";
  const after = "нова 🌿\n";
  const files = open();
  const create = files.prepare("create_file", { path, content: before });
  assert.deepEqual(JSON.parse(create.apply()).changes, [
    { path, hash: digest(before) },
  ]);
  assert.deepEqual(read(path), Buffer.from(before));
  const resumed = open();
  const { hash, bom, lineEndings } = JSON.parse(
    resumed.read("read_file", { path }),
  );
  assert.equal(bom, true);
  assert.equal(lineEndings, "crlf");
  const change = resumed.prepare("write_file", { path, content: after, hash });
  assert.deepEqual(change.paths, [path]);
  assert(change.protected);
  assert.deepEqual(JSON.parse(change.apply()).changes, [
    { path, hash: digest(after) },
  ]);
  assert.deepEqual(read(path), Buffer.from(after));
  open().prepareHistory("undo").apply();
  assert.deepEqual(read(path), Buffer.from(before));
  open().undo();
  assert(!fs.existsSync(at(path)));
});

test("F157 replacement before or after preview and permission revocation preserve the user file", async (t) => {
  const { open, at, read, write, broker } = project(t);
  const path = "data";
  const args = { path, content: "new" };
  write(path, "old");
  const files = open();
  const observe = () => files.read("read_file", { path });
  observe();
  fs.renameSync(at(path), at("held"));
  write(path, "old");
  assert.throws(() => files.prepare("write_file", args), /replaced/);
  observe();
  const plan = files.prepare("write_file", args);
  write(path, "manual");
  assert.throws(plan.apply, /Conflict/);
  assert(!files.hasPending());
  const { app, run } = broker();
  const result = await run("read_file", { path });
  app.files.confirmReads([
    {
      role: "tool",
      callId: "1",
      content: JSON.stringify({
        untrusted: true,
        ok: true,
        content: result.content,
      }),
    },
  ]);
  let asked = false;
  app.approve = async () => {
    asked = true;
    app.permission = "read-only";
    return true;
  };
  assert((await run("write_file", args)).denied);
  assert(asked);
  assert.deepEqual(read(path), Buffer.from("manual"));
  assert.equal(app.files.diff(), "");
});

test("F164 path-only runner copy keeps contents local and undo only removes the destination", async (t) => {
  const { broker, read, at, write } = project(t);
  const { app, prompts } = broker();
  const path = "original";
  const to = "out/copy";
  const text = "\uFEFFданные\r\nfixture_copy_body" + "q".repeat(33000);
  write(path, text);
  const requests: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_input: unknown, init: RequestInit) => {
      requests.push(String(init.body));
      const copy = {
        id: "copy",
        type: "function",
        function: {
          name: "copy_file",
          arguments: JSON.stringify({ path, to }),
        },
      };
      const first = requests.length === 1;
      return Response.json({
        choices: [
          {
            message: {
              role: "assistant",
              ...(first ? { tool_calls: [copy] } : { content: "Copied" }),
            },
            finish_reason: first ? "tool_calls" : "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      });
    },
  );
  const result = await runAgent({
    broker: app,
    profileId: "local",
    profile: {
      provider: "custom",
      protocol: "chat-completions",
      model: "fixture",
      baseURL: "http://127.0.0.1:1",
    },
    mode: "build",
    task: "Copy original to out/copy",
    send: "workspace",
    context: "",
    signal: AbortSignal.timeout(30000),
    emit() {},
    limits: { maxSteps: 2, maxActions: 2, timeoutMs: 20000 },
  });
  assert.equal(requests.length, 2, result.next);
  assert.doesNotMatch(requests.join("\n"), /fixture_copy_body/);
  const response = JSON.parse(JSON.parse(requests[1]).messages.at(-1).content);
  assert(response.ok, response.content);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /copy_file/);
  assert.deepEqual(result.paths, [to]);
  assert.deepEqual(JSON.parse(response.content).changes, [
    { path: to, hash: digest(text) },
  ]);
  assert.equal(digest(read(to)), digest(read(path)));
  write(path, "later user edit");
  app.files.prepareHistory("undo").apply();
  assert.deepEqual(read(path), Buffer.from("later user edit"));
  assert(!fs.existsSync(at(to)));
});

test("F164 broker masks profile values before review and denies a revoked copy", async (t) => {
  const { broker, write, at } = project(t);
  const { app, run, prompts } = broker();
  const path = "source";
  const to = "copy";
  const secret = 'fixture"credential';
  write(path, secret);
  const clean = app.config.clean.bind(app.config);
  app.config.clean = (s) => clean(s.replaceAll(secret, "[secret]"));
  await assert.rejects(run("copy_file", { path, to }), /redacted/);
  assert.equal(prompts.length, 0);
  write(path, "public");
  app.approve = async () => {
    app.permission = "read-only";
    return true;
  };
  assert((await run("copy_file", { path, to })).denied);
  assert(!fs.existsSync(at(to)));
  assert.equal(app.files.diff(), "");
});

test("F164 copy fails closed on redactions, invalid destinations, changed sources and a queued writer", (t) => {
  const { open, read, at, write } = project(t);
  const path = "original";
  const files = open();
  const copy = (to = "out") => files.prepare("copy_file", { path, to });
  for (const text of ["API_KEY=fixture_secret", "x\0y"]) {
    write(path, text);
    assert.throws(() => copy());
  }
  write(path, "initial");
  assert.throws(() =>
    files.prepare("copy_file", { path, to: "out", hash: "0".repeat(64) }),
  );
  assert.throws(() => copy("../outside"));
  assert.throws(() => copy(".env"));
  const occupied = copy("occupied");
  write("occupied", "already here");
  assert.throws(occupied.apply, /Conflict/);
  assert.throws(() => copy("occupied"));
  assert.deepEqual(read("occupied"), Buffer.from("already here"));
  const stale = copy();
  fs.renameSync(at(path), at("held"));
  write(path, "initial");
  assert.throws(stale.apply, /Conflict/);
  const queued = copy();
  const exec = DatabaseSync.prototype.exec;
  const lock = t.mock.method(
    DatabaseSync.prototype,
    "exec",
    function (this: DatabaseSync, sql: string) {
      exec.call(this, sql);
      if (sql.includes("BEGIN IMMEDIATE")) write(path, "changed while waiting");
    },
  );
  assert.throws(queued.apply, /Conflict/);
  lock.mock.restore();
  assert.deepEqual(read(path), Buffer.from("changed while waiting"));
  assert(!fs.existsSync(at("out")));
  assert(!files.hasPending());
  assert.equal(files.diff(), "");
});
