import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { Mcp } from "../src/mcp/index.js";
import { Config } from "../src/config.js";
import { Broker } from "../src/broker.js";
import { Store } from "../src/store/index.js";
import { run } from "../src/runner.js";

const chrome = { skip: !process.env.DOVETAIL_CHROME_MCP };
async function bind(
  t: TestContext,
  listener: RequestListener,
  connected?: () => void,
) {
  const server = createServer(listener);
  if (connected) server.on("connection", connected);
  await new Promise<void>((ok, fail) =>
    server.once("error", fail).listen(0, "127.0.0.1", ok),
  );
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return "http://127.0.0.1:" + (server.address() as { port: number }).port;
}

function fixture(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-profile-")));
  const home = join(base, "home"),
    project = join(base, "app");
  mkdirSync(home);
  mkdirSync(project);
  const config = new Config(home, project);
  config.trust(true);
  const prompts: string[] = [];
  let answer = async (_question: string) => false;
  const approve = async (question: string) => {
    prompts.push(question);
    return answer(question);
  };
  const scope = {
    project,
    guard() {
      if (!config.trusted) throw Error("revoked");
    },
    trustVersion: () => config.trustVersion,
  };
  const mcp = new Mcp(home, approve, { ...scope, reviewResults: true });
  t.after(async () => {
    await mcp.close();
    rmSync(base, { recursive: true, force: true });
  });
  const cmd = (text: string) => mcp.command(text, AbortSignal.timeout(45000));
  const measure = (args = {}, signal = AbortSignal.timeout(15000)) =>
    mcp.call({ id: "one", name: "mcp_page__measure", arguments: args }, signal);
  return {
    mcp,
    cmd,
    measure,
    approve,
    scope,
    config,
    prompts,
    home,
    respond(fn: typeof answer) {
      answer = fn;
    },
  };
}

async function until(predicate: () => boolean) {
  for (let i = 0; i < 200 && !predicate(); i++) await wait(50);
  assert.ok(predicate(), "Fixture did not reach expected state");
}

async function modelMeasurement(t: TestContext, f: ReturnType<typeof fixture>) {
  const db = new Store(f.scope.project, ":memory:");
  t.after(() => db.close());
  const { id } = db.create("browser", "build");
  const broker = new Broker(f.config, db, id, f.approve, "workspace");
  broker.extension = f.mcp;
  const wire: string[] = [];
  const host = await bind(t, async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    wire.push(raw);
    const message =
      wire.length === 1
        ? {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "count",
                type: "function",
                function: { name: "mcp_page__measure", arguments: "{}" },
              },
            ],
          }
        : { role: "assistant", content: "Measurement received." };
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          { message, finish_reason: wire.length === 1 ? "tool_calls" : "stop" },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 10 },
      }),
    );
  });
  const result = await run({
    broker,
    profileId: "browser",
    mode: "build",
    profile: {
      provider: "custom",
      protocol: "chat-completions",
      model: "fixture",
      baseURL: host,
      capabilities: {
        tools: "yes",
        streaming: "no",
        contextTokens: 65536,
        maxOutputTokens: 4096,
      },
    },
    task: "Count controls in the authorized test tab",
    signal: AbortSignal.timeout(30000),
    limits: { maxSteps: 3, maxActions: 2, timeoutMs: 25000 },
    send: "workspace",
    context: "",
    emit() {},
  });
  assert.equal(wire.length, 2, JSON.stringify(result));
  assert.match(wire[0], /mcp_page__measure/);
  assert.doesNotMatch(wire[0], /mcp_page__inspect/);
  assert.doesNotMatch(
    JSON.stringify([wire, db.events(id)]),
    /_PRIVATE|dashboard|127\.0\.0\.1:[0-9]+\/login/,
  );
  const reply = JSON.parse(wire[1]).messages.find(
    (m: { tool_call_id?: string }) => m.tool_call_id === "count",
  );
  const { ok, content } = JSON.parse(reply.content);
  assert.equal(ok, true);
  return content;
}

test("F132 only a direct trusted project and explicit one-shot consent can start a profile", async (t) => {
  const f = fixture(t);
  const app = '{"browser":"http://127.0.0.1:8123"}';
  await f.cmd("add global " + app);
  await f.cmd("--project add page " + app);
  await f.cmd('--project add files {"browser":{"files":["index.html"]}}');
  await f.cmd(
    '--project add limited {"browser":"http://127.0.0.1:8123","allowTools":["inspect"]}',
  );
  await f.cmd(
    '--project add reading {"browser":"http://127.0.0.1:8123","browserPermissions":[]}',
  );
  for (const id of [
    "global",
    "files",
    "limited",
    "reading",
    "page --cdp",
    "page /home",
  ]) {
    await assert.rejects(f.cmd("profile " + id));
  }
  for (const scope of [
    { ...f.scope, agent: "qa" },
    { project: f.scope.project },
  ]) {
    const denied = new Mcp(f.home, f.approve, scope);
    await assert.rejects(
      denied.command("profile page", AbortSignal.timeout(1000)),
    );
  }
  assert.equal(f.prompts.length, 0);
  await assert.rejects(f.cmd("profile page"), /denied/);
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0], /127\.0\.0\.1:8123/);
  assert.match(f.prompts[0], /10 minutes/);
  assert.deepEqual(f.mcp.tools, []);
  await assert.rejects(f.measure(), /unavailable/);
});

test("F132 revocation while consent is pending cannot publish a stale profile or disconnect a new inspector", async (t) => {
  const f = fixture(t);
  await f.cmd('--project add page {"browser":"http://127.0.0.1:8123"}');
  let answer!: (yes: boolean) => void;
  f.respond(
    () =>
      new Promise<boolean>((resolve) => {
        answer = resolve;
      }),
  );
  const cancelled = assert.rejects(f.cmd("profile page"));
  await until(() => f.prompts.length === 1);
  assert.equal(f.mcp.tools.length, 0);
  await f.cmd("disconnect page");
  f.respond(async () => true);
  await f.cmd("connect page");
  answer(true);
  await cancelled;
  assert.equal(f.prompts.length, 3);
  assert.deepEqual(
    f.mcp.tools.map((t) => t.name),
    ["mcp_page__inspect"],
  );
});

test(
  "G11 inspector honors operator refusal before releasing measurements",
  chrome,
  async (t) => {
    const f = fixture(t);
    const app = await bind(t, (_req, res) =>
      res
        .writeHead(200, { "content-type": "text/html" })
        .end("<button>PRIVATE</button>"),
    );
    await f.cmd("--project add page " + JSON.stringify({ browser: app }));
    f.respond(async (q) => !q.includes("Release untrusted"));
    await f.cmd("connect page");
    const response = await f.mcp.call(
      {
        id: "inspect",
        name: "mcp_page__inspect",
        arguments: { width: 375, height: 720 },
      },
      AbortSignal.timeout(45000),
    );
    assert.match(response, /withheld/);
    assert.doesNotMatch(response, /buttons|PRIVATE/);
    assert.match(f.prompts.at(-1)!, /"buttons":1/);
    assert.doesNotMatch(f.prompts.at(-1)!, /PRIVATE/);
  },
);

test("G11 inspector approvals are bound to one connection and trust generation", async (t) => {
  const f = fixture(t);
  await f.cmd('--project add page {"browser":"http://127.0.0.1:8123"}');
  for (const revoke of [
    () => f.cmd("disconnect page"),
    () => f.mcp.close(),
    () => {
      f.config.trust(false);
      f.config.trust(true);
    },
  ]) {
    f.respond(async (q) => {
      if (q.startsWith("Expose")) await revoke();
      return true;
    });
    await assert.rejects(f.cmd("connect page"));
    assert.deepEqual(f.mcp.tools, []);
  }
  f.respond(async () => true);
  await f.cmd("connect page");
  assert.equal(f.mcp.tools.length, 1);
  f.config.trust(false);
  f.config.trust(true);
  assert.deepEqual(f.mcp.tools, []);
  assert.equal(
    JSON.parse(await f.cmd("status page"))[0].status,
    "disconnected",
  );
});

test("F132 abort cancels pending opening consent even without an operator reply", async (t) => {
  const f = fixture(t);
  await f.cmd('--project add page {"browser":"http://127.0.0.1:8123"}');
  const stop = new AbortController();
  f.respond(async () => {
    stop.abort();
    return new Promise<boolean>(() => {});
  });
  const pending = f.mcp.command("profile page", stop.signal);
  await assert.rejects(pending, /cancelled/);
  assert.deepEqual(f.mcp.tools, []);
  assert.equal(
    JSON.parse(await f.cmd("status page"))[0].status,
    "disconnected",
  );
});

test(
  "F132 abort during pending release disconnects the test tab without awaiting a stale answer",
  { ...chrome, timeout: 60000 },
  async (t) => {
    const f = fixture(t);
    const stop = new AbortController();
    let disconnected = false;
    const app = await bind(t, (req, res) => {
      if (req.url !== "/") return res.writeHead(404).end();
      req.socket.once("close", () => {
        disconnected = true;
      });
      res
        .writeHead(200, { "content-type": "text/html" })
        .end("<button>PRIVATE</button>");
    });
    await f.cmd("--project add page " + JSON.stringify({ browser: app }));
    let release!: () => void;
    const entered = new Promise<void>((ok) => {
      release = ok;
    });
    f.respond(async (question) => {
      if (!question.includes("Release only")) return true;
      release();
      return new Promise<boolean>(() => {});
    });
    await f.cmd("profile page");
    const pending = f.measure({}, stop.signal);
    await Promise.race([entered, pending]);
    stop.abort();
    assert.deepEqual(f.mcp.tools, []);
    await assert.rejects(pending, /cancelled/);
    await until(() => disconnected);
    assert.equal(
      JSON.parse(await f.cmd("status page"))[0].status,
      "disconnected",
    );
  },
);

test(
  "F132 an already cancelled measurement revokes the active profile before any new prompt",
  chrome,
  async (t) => {
    const f = fixture(t);
    const app = await bind(t, (_req, res) =>
      res
        .writeHead(200, { "content-type": "text/html" })
        .end("<button>PRIVATE</button>"),
    );
    await f.cmd("--project add page " + JSON.stringify({ browser: app }));
    f.respond(async () => true);
    await f.cmd("profile page");
    await assert.rejects(f.measure({}, AbortSignal.abort()));
    assert.equal(f.prompts.length, 1);
    assert.deepEqual(f.mcp.tools, []);
  },
);

test(
  "F132 same-origin navigation invalidates the operator's pending release",
  chrome,
  async (t) => {
    const f = fixture(t);
    let navigate = false,
      arrived = false;
    const app = await bind(t, (req, res) => {
      res.setHeader("content-type", "text/html");
      if (req.url === "/")
        return res.end(`<button>PRIVATE</button>
      <script>
        async function poll() {
          if (await (await fetch("/go")).text() === "yes") location.replace("/second");
          else setTimeout(poll, 50);
        }
        poll();
      </script>`);
      if (req.url === "/go") return res.end(navigate ? "yes" : "no");
      if (req.url === "/second")
        return res.end('<script>fetch("/ready")</script>');
      if (req.url === "/ready") arrived = true;
      res.end();
    });
    await f.cmd("--project add page " + JSON.stringify({ browser: app }));
    f.respond(async (q) => {
      if (q.includes("Release only")) {
        navigate = true;
        await until(() => arrived);
      }
      return true;
    });
    await f.cmd("profile page");
    await assert.rejects(f.measure(), /tab changed/);
    assert.ok(arrived);
    assert.deepEqual(f.mcp.tools, []);
  },
);

test(
  "F132 isolated Chrome retains a synthetic signed-in tab across approved measurements without exposing credentials or other ports",
  chrome,
  async (t) => {
    const f = fixture(t);
    let external = 0,
      authenticated = 0,
      visits = 0;
    const outside = await bind(
      t,
      (_req, res) => res.end(),
      () => {
        external++;
      },
    );
    let change = false,
      updated = false,
      redirects = 0,
      polls = 0,
      unexpected = 0;
    const app = await bind(t, (req, res) => {
      res.setHeader("content-type", "text/html");
      if (req.url === "/") {
        visits++;
        assert.equal(req.headers.cookie, undefined);
        // Only the fixture performs the synthetic sign-in, never the tool.
        return res.end(`<form method="post" action="/login"><button>Test</button></form>
        <script>document.querySelector("button").click()</script>`);
      }
      if (req.url === "/login" && req.method === "POST") {
        res.setHeader(
          "set-cookie",
          "account=COOKIE_PRIVATE; HttpOnly; SameSite=Strict; Path=/",
        );
        return res.end(
          `<script>location.replace('/dashboard?test=URL_PRIVATE')</script>`,
        );
      }
      if (req.url === "/redirect") {
        redirects++;
        return res.writeHead(302, { location: outside + "/redirected" }).end();
      }
      if (req.url === "/forbidden") unexpected++;
      if (req.headers.cookie !== "account=COOKIE_PRIVATE")
        return res.writeHead(403).end();
      if (req.url === "/next") {
        polls++;
        return res.end(change ? "yes" : "no");
      }
      if (req.url === "/updated") {
        updated = true;
        return res.end();
      }
      if (!req.url?.startsWith("/dashboard")) return res.end();
      authenticated++;
      res.end(`<button onclick="this.remove()">DOM_PRIVATE</button><input value="INPUT_PRIVATE"><input type="checkbox">
      <script>
        document.title = "TITLE_PRIVATE"; console.error("LOG_PRIVATE");
        fetch("${outside}/direct").catch(()=>{});
        fetch("/redirect").catch(()=>{});
        fetch("/forbidden", {method:"DELETE"}).catch(()=>{});
        new WebSocket("${outside.replace("http:", "ws:")}/sock");
        async function poll() {
          if (await (await fetch("/next")).text() === "yes") {
            document.querySelector("button").click();
            await fetch("/updated");
          }
          else setTimeout(poll, 100);
        }
        poll();
      </script>`);
    });
    await f.cmd("--project add page " + JSON.stringify({ browser: app }));
    f.respond(async () => true);
    const opened = await f.cmd("profile page");
    assert.match(opened, /mcp_page__measure/);
    assert.deepEqual(
      f.mcp.tools.map((t) => t.name),
      ["mcp_page__measure"],
    );
    for (const args of [
      { screenshot: true },
      { path: "/login" },
      { actions: [] },
      { cookies: {} },
      { evaluate: "1" },
    ])
      await assert.rejects(f.measure(args));
    await assert.rejects(f.cmd("screenshot page guess"));
    await assert.rejects(
      f.mcp.call(
        {
          id: "old",
          name: "mcp_page__inspect",
          arguments: { width: 375, height: 720 },
        },
        AbortSignal.timeout(3000),
      ),
    );
    await until(() => polls > 0 && redirects > 0);
    assert.equal(authenticated, 1);
    const first = await modelMeasurement(t, f);
    assert.deepEqual(JSON.parse(first), {
      buttons: 1,
      textboxes: 1,
      checkboxes: 1,
    });
    change = true;
    await until(() => updated);
    const second = await f.measure();
    assert.deepEqual(JSON.parse(second), {
      buttons: 0,
      textboxes: 1,
      checkboxes: 1,
    });
    assert.equal(f.prompts.filter((q) => q.startsWith("Test tab ")).length, 4);
    assert.ok(f.prompts.some((q) => q.includes("MCP • external side effects")));
    const status = await f.cmd("status page");
    assert.match(status, /profile/);
    assert.doesNotMatch(
      JSON.stringify([opened, status, f.mcp.tools, first, second, f.prompts]),
      /_PRIVATE|dashboard|login\?/,
    );
    assert.equal(external, 0);
    assert.equal(unexpected, 0);
    assert.equal(visits, 1);
    await f.cmd("disconnect page");
    await assert.rejects(f.measure(), /unavailable/);
    await f.cmd("profile page");
    assert.equal(visits, 2);
    await f.cmd("disconnect page");
    for (const entry of readdirSync(f.home, {
      recursive: true,
      withFileTypes: true,
    }))
      if (entry.isFile())
        assert.doesNotMatch(
          readFileSync(join(entry.parentPath, entry.name), "utf8"),
          /_PRIVATE/,
        );
  },
);

test(
  "F132 denial and cancellation at release both close the tab without disclosing results",
  chrome,
  async (t) => {
    const f = fixture(t);
    let requests = 0;
    const app = await bind(t, (req, res) => {
      if (req.url !== "/") return res.writeHead(404).end();
      requests++;
      res
        .writeHead(200, { "content-type": "text/html" })
        .end("<button>DOM_PRIVATE</button>".repeat(150));
    });
    await f.cmd("--project add page " + JSON.stringify({ browser: app }));
    for (const cancel of [false, true]) {
      const stop = new AbortController();
      let review = "";
      f.respond(async (question) => {
        if (!question.includes("Release only")) return true;
        review = question;
        if (cancel) stop.abort();
        return cancel;
      });
      await f.cmd("profile page");
      await assert.rejects(
        f.measure({}, stop.signal),
        cancel ? /cancelled/ : /withheld/,
      );
      assert.match(review, /"buttons":100/);
      assert.doesNotMatch(review, /PRIVATE/);
      assert.deepEqual(f.mcp.tools, []);
    }
    assert.equal(requests, 2);
  },
);

test(
  "F132 guarded Chrome discards a pending result on trust rotation and blocks subsequent use",
  chrome,
  async (t) => {
    const f = fixture(t);
    const app = await bind(t, (_req, res) =>
      res
        .writeHead(200, { "content-type": "text/html" })
        .end("<button>DOM_PRIVATE</button>"),
    );
    await f.cmd("--project add page " + JSON.stringify({ browser: app }));
    f.respond(async () => {
      if (f.prompts.length === 3) {
        f.config.trust(false);
        f.config.trust(true);
      }
      return true;
    });
    await f.cmd("profile page");
    await assert.rejects(f.measure());
    assert.equal(f.prompts.length, 3);
    assert.deepEqual(f.mcp.tools, []);
    await assert.rejects(f.measure(), /unavailable/);
  },
);
