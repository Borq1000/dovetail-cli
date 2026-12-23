import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  linkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { Mcp } from "../src/mcp/index.js";
import { run } from "../src/runner.js";

const chrome = { skip: !process.env.DOVETAIL_CHROME_MCP };
// End-to-end repairs execute a repository test as an unattended agent.
// The test supervisor must supply its real isolation image, never host fallback.
function isolatedWorkspace(t: TestContext) {
  const prior = process.env.DOVETAIL_SANDBOX_IMAGE;
  const image = process.env.DOVETAIL_WORKER_TEST_IMAGE || prior;
  assert.ok(image, "Set DOVETAIL_WORKER_TEST_IMAGE for the isolated UI repair suite");
  process.env.DOVETAIL_SANDBOX_IMAGE = image;
  t.after(() => {
    if (prior === undefined) delete process.env.DOVETAIL_SANDBOX_IMAGE;
    else process.env.DOVETAIL_SANDBOX_IMAGE = prior;
  });
  const f = workspace(t);
  return {...f, checkSandbox() {
    const receipts = f.db.events(f.id).filter(e =>
      e.type === "operation.finished" && e.data.result?.check?.command === "node --test ui.test.cjs");
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].data.result.isolatedUnchanged, true);
    assert.equal(receipts[0].data.result.check.exitCode, 0);
  }};
}
async function bind(t: TestContext, s: Server) {
  await new Promise<void>((ok, reject) =>
    s.once("error", reject).listen(0, "127.0.0.1", ok),
  );
  t.after(() => {
    s.closeAllConnections();
    s.close();
  });
  return "http://127.0.0.1:" + (s.address() as { port: number }).port;
}
function workspace(t: TestContext) {
  const temp = realpathSync.native(
    mkdtempSync(join(tmpdir(), "browser-loop-")),
  );
  const home = join(temp, "home"),
    root = join(temp, "app");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(root);
  const config = new Config(home, root);
  config.trust(true);
  const db = new Store(root, home);
  const { id } = db.create("loop", "build");
  const permits: string[] = [];
  const approve = async (text: string) => {
    permits.push(text);
    return true;
  };
  const broker = new Broker(config, db, id, approve, "workspace");
  const mcp = new Mcp(home, approve, {
    project: root,
    guard: () => {
      if (!config.trusted) throw Error("revoked");
    },
  });
  broker.extension = mcp;
  t.after(async () => {
    await mcp.close();
    db.close();
    rmSync(temp, { recursive: true, force: true });
  });
  const cmd = (line: string) => mcp.command(line, AbortSignal.timeout(10000));
  const inspect = (args: Record<string, unknown> = {}) =>
    mcp.call(
      {
        id: "check",
        name: "mcp_page__inspect",
        arguments: { width: 375, height: 720, ...args },
      },
      AbortSignal.timeout(45000),
    );
  const add = (browser: unknown) =>
    cmd("--project add page " + JSON.stringify({ browser }));
  return {
    root,
    home,
    db,
    id,
    config,
    mcp,
    broker,
    permits,
    cmd,
    inspect,
    add,
  };
}
test("G11 reject ambiguous origins and unapproved static paths before exposing tools", async (t) => {
  const f = workspace(t);
  for (const origin of [
    "http://localhost:81",
    "https://127.0.0.1:81",
    "http://127.0.0.1:81/",
    "http://me@127.0.0.1:81",
    "http://127.1:81",
    "http://127.0.0.1:81?secret=1",
    "http://127.0.0.1:0",
  ])
    await assert.rejects(f.add(origin), origin);
  for (const name of [
    "../private.html",
    "//other.example",
    "app%2fother.js",
    "/etc/test.js",
    ".env.js",
    "secrets.js",
    "sub/./file.js",
    "app.ts",
    "file.html#foo",
    "data:text/html",
    "index.html:stream.js",
  ]) {
    await assert.rejects(f.add({ files: ["index.html", name] }), name);
  }
  await f.add({ files: ["index.html", "app.js"] });
  assert.equal(f.mcp.tools.length, 0);
  await f.cmd("connect page");
  assert.equal(f.mcp.tools[0].name, "mcp_page__inspect");
  for (const bad of [
    { width: 1 },
    { height: 90000 },
    { path: "/user", cookies: {} },
    { filePath: "image.png" },
    { actions: [{ role: "button", index: 0, href: "/" }] },
  ])
    await assert.rejects(f.inspect(bad));
});
test("G11 static relay rejects ignored and hard-linked files, and does not inherit workspace from a parent", async (t) => {
  const f = workspace(t);
  writeFileSync(join(f.home, "private.html"), "PRIVATE");
  linkSync(join(f.home, "private.html"), join(f.root, "index.html"));
  await f.add({ files: ["index.html"] });
  await f.cmd("connect page");
  await assert.rejects(f.inspect(), /static|workspace|scope/i);
  writeFileSync(join(f.root, ".dovetailignore"), "blocked.html");
  writeFileSync(join(f.root, "blocked.html"), "PRIVATE");
  await f.cmd('--project edit page {"browser":{"files":["blocked.html"]}}');
  await f.cmd("connect page");
  await assert.rejects(
    f.inspect({ path: "/blocked.html" }),
    /static|workspace|scope/i,
  );
  const other = new Mcp(f.home, async () => true, {
    project: f.root,
    agent: "qa",
  });
  t.after(() => other.close());
  await assert.rejects(
    other.command("connect page", AbortSignal.timeout(3000)),
  );
});
test(
  "G11 model contract runs inspect -> read -> edit -> inspect -> suite using real isolated Chrome and Broker",
  chrome,
  async (t) => {
    const f = isolatedWorkspace(t);
    const html =
      '<!doctype html><meta charset="utf-8"><style>body{margin:0}main{width:850px}</style><main><input><button>Save</button></main><script src="/ui.js"></script>';
    writeFileSync(join(f.root, "index.html"), html);
    writeFileSync(
      join(f.root, "ui.js"),
      `
 const marker="DOM_ONLY_SAMPLE";
 document.querySelector("main").append(marker);
 if(document.cookie||sessionStorage.getItem("test"))throw Error("REUSED_PROFILE");
 document.cookie="k=COOKIE_ONLY_SAMPLE";
 sessionStorage.setItem("test",marker);
 document.querySelector("button").onclick = function(){
  if(document.querySelector("input").value==="trial")this.remove();
 };
 if(document.documentElement.scrollWidth>window.innerWidth){
  console.error("LOG_ONLY_SAMPLE");throw Error("ERROR_ONLY_SAMPLE");
 }`,
    );
    writeFileSync(
      join(f.root, "ui.test.cjs"),
      "const test=require('node:test');test('responsive width',()=>require('node:assert').ok(require('node:fs').readFileSync('index.html','utf8').includes('width:100%')));",
    );
    await f.add({ files: ["index.html", "ui.js"] });
    await f.cmd("connect page");
    const inspect = "mcp_page__inspect";
    const view = {
      width: 375,
      height: 720,
      actions: [
        { role: "textbox", index: 0, text: "trial" },
        { role: "button", index: 0 },
      ],
    };
    const seen: string[] = [];
    const errors: unknown[] = [];
    const wire: string[] = [];
    const host = await bind(
      t,
      createServer(async (req, res) => {
        try {
          assert.equal(req.url, "/chat/completions");
          let raw = "";
          for await (const chunk of req) raw += chunk;
          wire.push(raw);
          assert.doesNotMatch(
            raw,
            /DOM_ONLY_SAMPLE|LOG_ONLY_SAMPLE|ERROR_ONLY_SAMPLE|COOKIE_ONLY_SAMPLE|REUSED_PROFILE|iVBOR/,
          );
          const payload = JSON.parse(raw);
          const tools = payload.tools.map(
            (x: { function: { name: string } }) => x.function.name,
          );
          const n = seen.length;
          const last = payload.messages.findLast(
            (m: { role: string; tool_call_id?: string }) =>
              m.role === "tool" && m.tool_call_id === "id_" + (n - 1),
          );
          const call = (name: string, args: unknown) => {
            assert.ok(tools.includes(name));
            seen.push(name);
            return {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "id_" + n,
                  type: "function",
                  function: { name, arguments: JSON.stringify(args) },
                },
              ],
            };
          };
          const reply = () => {
            if (n === 0) return call(inspect, view);
            assert.equal(last.role, "tool");
            const result = JSON.parse(last.content);
            assert.equal(result.ok, true, result.content);
            if (n === 1 || n === 4) {
              const x = JSON.parse(result.content);
              assert.equal(x.width, 375);
              assert.equal(x.roles.buttons, 0);
              assert.equal(x.actions, 2);
              assert.equal(x.overflow, n === 1);
              assert.equal(x.pageErrors, n === 1 ? 1 : 0);
              assert.equal(x.consoleErrors > 0, n === 1);
              if (x.overflow) return call("read_file", { path: "index.html" });
              return call("test", {
                executable: "node",
                argv: ["--test", "ui.test.cjs"],
              });
            }
            if (n === 2) {
              const source = result.content.match(/width:\d+px/);
              assert.ok(source);
              return call("replace_text", {
                path: "index.html",
                old: source[0],
                new: "width:100%",
              });
            }
            if (n === 3) return call(inspect, view);
            assert.equal(n, 5);
            assert.match(result.content, /responsive width/);
            return {
              role: "assistant",
              content: "Verified responsive layout.",
            };
          };
          const message = reply();
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              choices: [
                {
                  message,
                  finish_reason:
                    "tool_calls" in message ? "tool_calls" : "stop",
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 10 },
            }),
          );
        } catch (e) {
          errors.push(e);
          res.writeHead(400).end();
        }
      }),
    );
    const result = await run({
      broker: f.broker,
      profileId: "loop",
      profile: {
        provider: "custom",
        protocol: "chat-completions",
        model: "loop",
        baseURL: host,
        capabilities: {
          tools: "yes",
          streaming: "no",
          contextTokens: 65536,
          maxOutputTokens: 4096,
        },
      },
      mode: "build",
      task: "Fix layout overflow and verify",
      machineContract: true,
      goal: {
        acceptanceChecks: [
          "contains:index.html=width:100%",
          "node --test ui.test.cjs",
        ],
      },
      signal: AbortSignal.timeout(115000),
      limits: { maxSteps: 8, maxActions: 9, timeoutMs: 110000 },
      send: "workspace",
      context: "",
      emit() {},
    });
    if (errors.length) throw errors[0];
    assert.equal(result.status, "completed", JSON.stringify(result));
    f.checkSandbox();
    assert.equal(wire.length, 6);
    assert.deepEqual(seen, [
      inspect,
      "read_file",
      "replace_text",
      inspect,
      "test",
    ]);
    assert.deepEqual(result.paths, ["index.html"]);
    assert.equal(
      readFileSync(join(f.root, "index.html"), "utf8"),
      html.replace("850px", "100%"),
    );
    assert.equal(f.db.unknown(f.id).length, 0);
    assert.doesNotMatch(
      JSON.stringify(f.db.events(f.id)),
      /DOM_ONLY_SAMPLE|LOG_ONLY_SAMPLE|ERROR_ONLY_SAMPLE|COOKIE_ONLY_SAMPLE|REUSED_PROFILE/,
    );
    assert.equal(
      f.permits.filter((p) => p.includes("MCP • external side effects")).length,
      2,
    );
  },
);

test(
  "F121–124 inspector uses only its own tabs, reloads pages by path and drops implicit popups",
  chrome,
  async (t) => {
    const f = workspace(t);
    writeFileSync(
      join(f.root, "index.html"),
      "<button onclick=\"window.open('/popup.html')\">PRIVATE</button>",
    );
    writeFileSync(
      join(f.root, "popup.html"),
      "<button>One</button><button>Two</button>",
    );
    writeFileSync(
      join(f.root, "second.html"),
      '<input type="checkbox" onclick="this.remove()">',
    );
    await f.add({ files: ["index.html", "second.html", "popup.html"] });
    await f.cmd("connect page");
    const text = await f.inspect({
      actions: [
        { role: "button", index: 0 },
        { op: "open", path: "/second.html" },
        { role: "checkbox", index: 0 },
        { op: "reload" },
        { op: "select", tab: 0 },
        { op: "open", path: "/popup.html" },
        { op: "close", tab: 2 },
        { op: "navigate", path: "/popup.html" },
        { op: "select", tab: 1 },
      ],
    });
    const r = JSON.parse(text);
    assert.doesNotMatch(text, /PRIVATE|popup\.html|second|dovetail.invalid/);
    assert.ok(
      r.events.some(
        (event: { resource?: string }) => event.resource === "popup",
      ),
    );
    assert.equal(r.roles.checkboxes, 1);
    assert.equal(r.roles.buttons, 0);
    assert.equal(r.blocked > 0, true);
    assert.deepEqual(r.tabs, [
      { index: 0, selected: false },
      { index: 1, selected: true },
    ]);
    assert.equal(r.requests, 5);
  },
);
test(
  "G11 loopback relay strips sensitive fields, rejects cross-origin requests, redirects, hidden paths, query and non-GET traffic",
  chrome,
  async (t) => {
    const f = workspace(t);
    let external = 0;
    const other = await bind(
      t,
      createServer((_req, res) => {
        external++;
        res.end("DO_NOT_RELEASE");
      }),
    );
    const received: Array<{
      path: string;
      method: string;
      cookie?: string;
      authorization?: string;
    }> = [];
    const app = await bind(
      t,
      createServer((req, res) => {
        received.push({
          path: req.url!,
          method: req.method!,
          cookie: req.headers.cookie,
          authorization: req.headers.authorization,
        });
        if (req.url === "/redirect")
          return res.writeHead(302, { location: other + "/redirected" }).end();
        if (req.url === "/missing")
          return res.writeHead(404).end("DO_NOT_RELEASE");
        if (req.url !== "/") return res.end();
        res.writeHead(200, {
          "content-type": "text/html",
          "set-cookie": "sample=DO_NOT_RELEASE",
        }).end(`
    <script>
    document.cookie="demo=DO_NOT_RELEASE";
    fetch("/ok",{headers:{"Authorization":"Bearer DO_NOT_RELEASE"}});
    fetch("/redirect").catch(()=>{});
    fetch("/missing");
    fetch("/.env").catch(()=>{});
    fetch("/%2eenv").catch(()=>{});
    fetch("/file?secret=DO_NOT_RELEASE").catch(()=>{});
    fetch("/send",{method:"POST",body:"DO_NOT_RELEASE"}).catch(()=>{});
    fetch("${other}/direct").catch(()=>{});
    console.error("DO_NOT_RELEASE");
    </script>`);
      }),
    );
    await f.add(app);
    await f.cmd("connect page");
    const text = await f.inspect();
    const r = JSON.parse(text);
    assert.doesNotMatch(text, /DO_NOT_RELEASE|\/redirect|query|https?:|\.env/);
    assert.equal(external, 0);
    assert.deepEqual(received.map((x) => x.path).sort(), [
      "/",
      "/missing",
      "/ok",
      "/redirect",
    ]);
    assert.ok(
      received.every(
        (x) => x.method === "GET" && !x.cookie && !x.authorization,
      ),
    );
    assert.equal(r.failed, 1);
    assert.ok(r.blocked >= 5);
    assert.ok(r.consoleErrors >= 1);
  },
);

test(
  "F124 invalid sequence is rejected before the first local GET can have effects",
  chrome,
  async (t) => {
    const f = workspace(t);
    let requests = 0;
    const host = await bind(
      t,
      createServer((_req, res) => {
        requests++;
        res.writeHead(200, { "content-type": "text/html" }).end("<input>");
      }),
    );
    await f.add(host);
    for (const actions of [
      [{ role: "textbox", index: 0 }],
      [{ role: "button", index: 0, text: "unsafe" }],
      [{ op: "close", tab: 0 }],
      [{ op: "select", tab: 1 }],
      [{ op: "open", path: "/.env" }],
      [{ op: "navigate", path: "//example.invalid" }],
      Array.from({ length: 4 }, () => ({ op: "open", path: "/" })),
    ]) {
      await f.cmd("connect page");
      await assert.rejects(f.inspect({ actions }));
      assert.equal(requests, 0);
    }
  },
);

test(
  "N10 two-file repair on a live loopback app, three viewports and an independent fresh restart",
  chrome,
  async (t) => {
    const f = isolatedWorkspace(t);
    const initial = {
      "index.html":
        '<!doctype html><link rel="stylesheet" href="/layout.css"><main><button id="submit">LOCAL_MARKER_ONLY</button></main><script src="/actions.js"></script>',
      "layout.css": "body{margin:0}main{width:850px}",
      "actions.js":
        'document.querySelector("#send").onclick=function(){this.remove()}',
    };
    for (const [name, source] of Object.entries(initial))
      writeFileSync(join(f.root, name), source);
    const check =
      "const test=require('node:test'),fs=require('node:fs'),assert=require('node:assert/strict');test('two contracts',()=>{assert.match(fs.readFileSync('actions.js','utf8'),/#submit/);assert.match(fs.readFileSync('layout.css','utf8'),/width:100%/)});";
    writeFileSync(join(f.root, "ui.test.cjs"), check);
    const app = () =>
      createServer((req, res) => {
        const file = req.url === "/" ? "index.html" : (req.url?.slice(1) ?? "");
        if (!Object.hasOwn(initial, file)) {
          res.writeHead(404).end();
          return;
        }
        res.setHeader(
          "Content-Type",
          file.endsWith(".js")
            ? "text/javascript"
            : file.endsWith(".css")
              ? "text/css"
              : "text/html",
        );
        res.end(readFileSync(join(f.root, file)));
      });
    const first = app();
    await f.add(await bind(t, first));
    await f.cmd("connect page");
    const widths = [375, 768, 1440];
    const inspect = "mcp_page__inspect";
    const view = (width: number) => ({
      width,
      height: 720,
      actions: [{ role: "button", index: 0 }],
    });
    const measures: number[] = [];
    function verify(text: string, width: number, fixed: boolean) {
      const r = JSON.parse(text);
      assert.equal(r.width, width);
      assert.equal(r.height, 720);
      assert.equal(r.overflow, !fixed && width < 850);
      assert.equal(r.roles.buttons, fixed ? 0 : 1);
      assert.equal(r.pageErrors, fixed ? 0 : 1);
      assert.equal(r.actions, 1);
      measures.push(r.width);
    }
    let phase = 0;
    let failure: unknown;
    const provider = await bind(
      t,
      createServer(async (req, res) => {
        try {
          let raw = "";
          for await (const part of req) raw += part;
          assert.doesNotMatch(raw, /LOCAL_MARKER_ONLY/);
          const messages = JSON.parse(raw).messages;
          const previous = messages.findLast(
            (m: { role: string; tool_call_id?: string }) =>
              m.role === "tool" && m.tool_call_id === "turn" + (phase - 1),
          );
          const last = phase ? JSON.parse(previous.content) : undefined;
          if (last) assert.ok(last.ok, last.content);
          const call = (name: string, args: unknown) => ({
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "turn" + phase,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          });
          function next() {
            if (phase === 0) return call(inspect, view(widths[0]));
            if (phase <= 3) {
              verify(last.content, widths[phase - 1], false);
              if (phase < 3) return call(inspect, view(widths[phase]));
              return call("read_file", { path: "layout.css" });
            }
            if (phase === 4) {
              const width = last.content.match(/width:[0-9]+px/);
              assert.ok(width);
              return call("replace_text", {
                path: "layout.css",
                old: width[0],
                new: "width:100%",
              });
            }
            if (phase === 5) return call("read_file", { path: "actions.js" });
            if (phase === 6) {
              assert.match(last.content, /#send/);
              return call("replace_text", {
                path: "actions.js",
                old: "#send",
                new: "#submit",
              });
            }
            if (phase === 7) return call(inspect, view(widths[0]));
            if (phase <= 10) {
              verify(last.content, widths[phase - 8], true);
              if (phase < 10) return call(inspect, view(widths[phase - 7]));
              return call("test", {
                executable: "node",
                argv: ["--test", "ui.test.cjs"],
              });
            }
            assert.equal(phase, 11);
            assert.match(last.content, /two contracts/);
            return {
              role: "assistant",
              content: "Verified responsive layout and submit behavior.",
            };
          }
          const message = next();
          phase++;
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
          failure = error;
          res.writeHead(400).end();
        }
      }),
    );
    const outcome = await run({
      broker: f.broker,
      profileId: "loop",
      profile: {
        provider: "custom",
        protocol: "chat-completions",
        model: "local",
        baseURL: provider,
        capabilities: {
          tools: "yes",
          streaming: "no",
          contextTokens: 65536,
          maxOutputTokens: 4096,
        },
      },
      mode: "build",
      task: "Repair layout and submit control and verify at three viewport widths",
      machineContract: true,
      goal: {
        acceptanceChecks: [
          "contains:layout.css=width:100%",
          "contains:actions.js=#submit",
          "node --test ui.test.cjs",
        ],
      },
      signal: AbortSignal.timeout(180000),
      limits: { maxSteps: 14, maxActions: 15, timeoutMs: 175000 },
      send: "workspace",
      context: "",
      emit() {},
    });
    if (failure) throw failure;
    assert.equal(outcome.status, "completed", outcome.next);
    assert.deepEqual(outcome.paths.sort(), ["actions.js", "layout.css"]);
    f.checkSandbox();
    assert.equal(phase, 12);
    assert.equal(
      readFileSync(join(f.root, "index.html"), "utf8"),
      initial["index.html"],
    );
    assert.equal(readFileSync(join(f.root, "ui.test.cjs"), "utf8"), check);
    await f.cmd("disconnect page");
    await new Promise<void>((resolve) => first.close(() => resolve()));
    const restarted = await bind(t, app());
    await f.cmd(
      "--project edit page " + JSON.stringify({ browser: restarted }),
    );
    await f.cmd("connect page");
    for (const width of widths)
      verify(await f.inspect(view(width)), width, true);
    assert.deepEqual(measures, [...widths, ...widths, ...widths]);
    assert.equal(f.db.outstanding().length, 0);
    assert.doesNotMatch(f.db.export(f.id), /LOCAL_MARKER_ONLY/);
  },
);
