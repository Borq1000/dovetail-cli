import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { Config } from "../src/config.js";
import { Mcp } from "../src/mcp/index.js";

const chrome = { skip: !process.env.DOVETAIL_CHROME_MCP };
const signal = () => AbortSignal.timeout(45000);
const measure = { id: "count", name: "mcp_page__measure", arguments: {} };

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((ok) => {
    resolve = ok;
  });
  return { promise, resolve };
}

async function fixture(t: TestContext, listener: RequestListener) {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "dt-profiles50-")),
  );
  const home = join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  const app = createServer(listener);
  const clients: Mcp[] = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    app.closeAllConnections();
    app.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await new Promise<void>((ok, fail) =>
    app.once("error", fail).listen(0, "127.0.0.1", ok),
  );
  const origin = "http://127.0.0.1:" + (app.address() as { port: number }).port;
  return async (name: string, tools?: string[]) => {
    const project = join(root, name);
    mkdirSync(project);
    const config = new Config(home, project);
    config.trust(true);
    const prompts: string[] = [];
    let answer = async (_question: string) => true;
    const mcp = new Mcp(
      home,
      async (q) => {
        prompts.push(q);
        return answer(q);
      },
      {
        project,
        tools,
        guard: () => assert.ok(config.trusted),
        trustVersion: () => config.trustVersion,
      },
    );
    clients.push(mcp);
    const cmd = (text: string) => mcp.command(text, signal());
    await cmd("--project add page " + JSON.stringify({ browser: origin }));
    return {
      home,
      project,
      origin,
      prompts,
      mcp,
      cmd,
      count: () => mcp.call(measure, signal()),
      respond(fn: typeof answer) {
        answer = fn;
      },
    };
  };
}

test("F132 direct profile requires the exact tool in the caller's scope before consent", async (t) => {
  const project = await fixture(t, (_, res) => res.end());
  for (const [i, tools] of [
    [],
    ["mcp_page__inspect"],
    ["mcp_other__measure"],
    ["measure"],
  ].entries()) {
    const cli = await project("restricted-" + i, tools);
    cli.respond(async () => false);
    await assert.rejects(cli.cmd("profile page"), /permission to measure/);
    assert.deepEqual(cli.prompts, []);
    assert.deepEqual(cli.mcp.tools, []);
  }
});

test(
  "F131 same-origin projects and repeated inspections start clean but keep state within an inspection",
  chrome,
  async (t) => {
    let visits = 0,
      checks = 0,
      forwarded = 0;
    const project = await fixture(t, (req, res) => {
      if (req.headers.cookie) forwarded++;
      res.setHeader("Content-Type", "text/html");
      if (req.url === "/") {
        visits++;
        res.setHeader("Set-Cookie", "server=ignored; Path=/; Max-Age=3600");
        return res.end(`<body><script>
        const fresh = !document.cookie && !localStorage.length && !sessionStorage.length;
        const value = fresh ? "fresh-${visits}" : "stale";
        localStorage.marker = sessionStorage.marker = value;
        document.cookie = "marker=" + value + "; Path=/; Max-Age=3600";
      </script>`);
      }
      if (req.url === "/verify") {
        checks++;
        return res.end(`<body><script>
        const expected = "fresh-${visits}";
        for (const ok of [localStorage.marker === expected,
          sessionStorage.marker === expected, document.cookie === "marker=" + expected])
          if (ok) document.body.append(document.createElement("button"));
      </script>`);
      }
      res.writeHead(404).end();
    });
    const a = await project("a"),
      b = await project("b");
    for (const cli of [a, b]) await cli.cmd("connect page");
    for (const cli of [a, b, a]) {
      const result = await cli.mcp.call(
        {
          id: "inspect",
          name: "mcp_page__inspect",
          arguments: {
            width: 375,
            height: 720,
            actions: [{ op: "navigate", path: "/verify" }],
          },
        },
        signal(),
      );
      assert.equal(JSON.parse(result).roles.buttons, 3);
    }
    assert.deepEqual(
      { visits, checks, forwarded },
      { visits: 3, checks: 3, forwarded: 0 },
    );
  },
);

for (const cause of ["expiry", "tool removal", "disconnect"])
  test(
    "F132 " +
      cause +
      " revokes a pending release and never reuses a late approval",
    chrome,
    async (t) => {
      const project = await fixture(t, (_, res) =>
        res
          .writeHead(200, {
            "Content-Type": "text/html",
          })
          .end("<button>dummy</button>"),
      );
      const tools = [measure.name];
      const cli = await project("review", tools);
      const entered = gate<void>();
      const reply = gate<boolean>();
      cli.respond(async (q) => {
        if (!q.includes("Release only")) return true;
        entered.resolve();
        return reply.promise;
      });
      await cli.cmd("profile page");
      const pending = assert.rejects(cli.count(), /cancelled|expired|revoked/);
      await Promise.race([entered.promise, pending]);
      assert.match(cli.prompts.at(-1)!, /Release only/);
      if (cause === "expiry") {
        // Simulate sleep on a system where the monotonic clock paused. Playwright
        // and Chrome continue to use real timers and real loopback connections.
        const now = Date.now();
        t.mock.method(Date, "now", () => now + 600_000);
        assert.deepEqual(cli.mcp.tools, []);
      } else if (cause === "tool removal") {
        // No list/status request between narrowing the scope and answering.
        tools.length = 0;
      } else await cli.cmd("disconnect page");
      reply.resolve(true);
      await pending;
      if (cause === "tool removal") tools.push(measure.name);
      assert.deepEqual(cli.mcp.tools, []);
      await assert.rejects(cli.count(), /unavailable/);
      assert.equal(
        JSON.parse(await cli.cmd("status page"))[0].status,
        "disconnected",
      );
    },
  );

test(
  "F131 F132 a synthetic login is private to one approved tab and ends on disconnect or process restart",
  chrome,
  async (t) => {
    const arrivals: boolean[] = [];
    let sessions = 0,
      signed = 0;
    const project = await fixture(t, (req, res) => {
      res.setHeader("Content-Type", "text/html");
      if (req.url === "/") {
        arrivals.push(Boolean(req.headers.cookie));
        // Only the first window signs in. Both others display a textbox
        // exclusively when all web storage is clean on the same origin.
        return res.end(`<body><script>
        if (!document.cookie && !localStorage.length && !sessionStorage.length) {
          if (${arrivals.length === 1}) {
            const form = document.createElement("form");
            form.method = "post";
            form.action = "/session";
            form.innerHTML = "<button>Test</button>";
            form.onsubmit = () => {
              localStorage.fixture = sessionStorage.fixture = "STORAGE_PRIVATE";
              document.cookie = "test=COOKIE_PRIVATE; Path=/; Max-Age=3600";
            };
            document.body.append(form);
            form.querySelector("button").click();
          } else document.body.append(document.createElement("input"));
        }
      </script>`);
      }
      if (req.url === "/session" && req.method === "POST") {
        sessions++;
        res.setHeader(
          "Set-Cookie",
          "dummy=HTTP_PRIVATE; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600",
        );
        return res.end(`<body><script>
        if (document.cookie === "test=COOKIE_PRIVATE" &&
            localStorage.fixture === "STORAGE_PRIVATE" &&
            sessionStorage.fixture === "STORAGE_PRIVATE") {
          document.body.innerHTML = "<button>DOM_PRIVATE</button>";
          fetch("/signed");
        }
      </script>`);
      }
      if (
        req.url === "/signed" &&
        req.headers.cookie?.includes("dummy=HTTP_PRIVATE")
      ) {
        signed++;
        return res.end("ok");
      }
      res.writeHead(404).end();
    });
    const a = await project("a", [measure.name]),
      b = await project("b", [measure.name]);
    const first = await a.cmd("profile page");
    const tab = JSON.parse(await a.cmd("status page"))[0].profile;
    assert.ok(tab && first.includes(tab));
    assert.ok(
      a.prompts[0].includes(a.project) &&
        a.prompts[0].includes(a.origin) &&
        a.prompts[0].includes(tab),
    );
    for (let i = 0; i < 200 && !signed; i++) await wait(50);
    assert.equal(signed, 1);
    const signedIn = JSON.stringify({
      buttons: 1,
      textboxes: 0,
      checkboxes: 0,
    });
    const clean = JSON.stringify({ buttons: 0, textboxes: 1, checkboxes: 0 });
    assert.equal(await a.count(), signedIn);
    await b.cmd("profile page");
    assert.equal(await b.count(), clean);
    assert.equal(await a.count(), signedIn);
    assert.equal(a.prompts.length, 5);
    for (let i = 1; i < 5; i += 2) {
      const target = "Test tab " + tab + " at " + a.origin;
      assert.ok(a.prompts[i].startsWith(target + ". Count"));
      assert.ok(a.prompts[i + 1].startsWith(target + ". Release"));
      assert.ok(a.prompts[i + 1].endsWith("\n" + signedIn));
    }
    assert.doesNotMatch(
      JSON.stringify([a.prompts, b.prompts, first]),
      /_PRIVATE/,
    );
    await a.cmd("disconnect page");
    await assert.rejects(a.count(), /unavailable/);
    assert.equal(await b.count(), clean);
    await a.mcp.close();
    await b.mcp.close();

    // Use fresh Node and Chrome processes with the *same* home, registration
    // and trust record. Declining a fresh opening must make no HTTP request.
    const configModule = new URL("../src/config.js", import.meta.url);
    const mcpModule = new URL("../src/mcp/index.js", import.meta.url);
    const worker = `
    import assert from "node:assert/strict";
    import { Config } from ${JSON.stringify(configModule.href)};
    import { Mcp } from ${JSON.stringify(mcpModule.href)};
    const [home, project] = process.argv.slice(1);
    const config = new Config(home, project);
    const prompts = [];
    const mcp = new Mcp(home, async q => prompts.push(q) > 1, {
      project, guard: () => assert.ok(config.trusted),
      trustVersion: () => config.trustVersion,
    });
    const signal = AbortSignal.timeout(45000);
    const count = () => mcp.call(${JSON.stringify(measure)}, signal);
    try {
      await assert.rejects(count(), /unavailable/);
      await assert.rejects(mcp.command("profile page", signal), /denied/);
      await assert.rejects(count(), /unavailable/);
      await mcp.command("profile page", signal);
      console.log(await count());
      assert.equal(prompts.length, 4);
    } finally { await mcp.close(); }
  `;
    const child = await promisify(execFile)(
      process.execPath,
      ["--input-type=module", "-e", worker, a.home, a.project],
      { windowsHide: true, timeout: 60000 },
    );
    assert.equal(child.stdout.trim(), clean);
    assert.deepEqual(arrivals, [false, false, false]);
    assert.deepEqual({ sessions, signed }, { sessions: 1, signed: 1 });
  },
);
