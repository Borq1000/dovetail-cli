import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mcp } from "../src/mcp/index.js";
import { launchIsolatedChrome } from "../src/mcp/browser.js";
import { BrowserDiagnostics } from "../src/mcp/browser-diagnostics.js";

const chrome = { skip: !process.env.DOVETAIL_CHROME_MCP };
async function listen(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((ok, fail) =>
    server.once("error", fail).listen(0, "127.0.0.1", ok),
  );
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return "http://127.0.0.1:" + (server.address() as { port: number }).port;
}

function inspector(t: TestContext, browser: string, approve = true) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "diagnostics-")));
  const mcp = new Mcp(home, async () => approve);
  t.after(async () => {
    await mcp.close();
    rmSync(home, { recursive: true, force: true });
  });
  const cmd = (text: string) => mcp.command(text, AbortSignal.timeout(10000));
  const configure = async (browserPermissions?: unknown, edit = false) => {
    await cmd(
      (edit ? "edit" : "add") +
        " app " +
        JSON.stringify({ browser, browserPermissions }),
    );
    await cmd("connect app");
  };
  const inspect = (args = {}) =>
    mcp.call(
      {
        id: "check",
        name: "mcp_app__inspect",
        arguments: { width: 375, height: 720, ...args },
      },
      AbortSignal.timeout(45000),
    );
  return { home, cmd, configure, inspect };
}

test("F128 diagnostics retain totals and mark omitted events under load", () => {
  const diagnostics = new BrowserDiagnostics();
  for (let n = 0; n < 1000; n++)
    diagnostics.record(undefined, { kind: "network", resource: "UNTRUSTED" });
  const result = diagnostics.report();
  assert.equal(result.events.length, 64);
  assert.equal(result.omittedEvents, 936);
  assert.equal(result.failed, 1000);
  assert.doesNotMatch(JSON.stringify(result), /UNTRUSTED/);
});

test(
  "F122 F128 relay and JS events agree with the loopback server across navigation and reload",
  chrome,
  async (t) => {
    let external = 0;
    const other = await listen(t, (_req, res) => {
      external++;
      res.end();
    });
    let revision = 0;
    const log: { step: number; path: string; status: number | null }[] = [];
    const origin = await listen(t, (req, res) => {
      assert.equal(req.method, "GET");
      assert.equal(req.headers.cookie, undefined);
      assert.equal(req.headers.authorization, undefined);
      const path = req.url!;
      if (path === "/PRIVATE-app") revision++;
      const status =
        path === "/PRIVATE-fault.js"
          ? null
          : path === "/PRIVATE-away.js"
            ? 302
            : path === "/PRIVATE-absent.js"
              ? 404
              : 200;
      log.push({ step: revision, path, status });
      if (status === null) return req.socket.destroy();
      if (status === 302)
        return res.writeHead(302, { location: other + "/PRIVATE" }).end();
      if (path.endsWith(".js")) {
        res.writeHead(status, { "content-type": "application/javascript" });
        return res.end("/* PRIVATE response */");
      }
      if (path === "/") {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end("<input>");
      }
      res.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": "x=PRIVATE",
      });
      // Blocking script loads complete before the next navigation starts.
      res.end(`<!doctype html><button>PRIVATE</button>${revision === 2 ? "<button>PRIVATE</button>" : ""}
      <script>document.cookie="x=PRIVATE";
        console.warn("PRIVATE"); console.error(document.cookie, "PRIVATE");
        if (document.querySelectorAll("button").length === 1) throw new TypeError("PRIVATE");
        throw new RangeError("PRIVATE")</script>
      <script>throw Object.assign(new Error("PRIVATE"), {name:"PRIVATE"})</script>
      <script src="/PRIVATE-ok.js"></script>
      <script src="/PRIVATE-fault.js"></script>
      <script src="/PRIVATE-away.js"></script>
      <script src="/PRIVATE-absent.js"></script>
      <script src="/PRIVATE-token.js?secret=PRIVATE"></script>`);
    });
    const f = inspector(t, origin);
    await f.configure();
    const text = await f.inspect({
      actions: [{ op: "navigate", path: "/PRIVATE-app" }, { op: "reload" }],
    });
    assert.doesNotMatch(
      text,
      /PRIVATE|https?:|dovetail\.invalid|secret|cookie|\.js/i,
    );
    const result = JSON.parse(text);
    assert.equal(result.roles.buttons, 2);
    assert.equal(result.roles.textboxes, 0);
    assert.equal(external, 0);
    assert.equal(result.requests, log.length);
    assert.equal(result.failed, 4);
    assert.equal(result.blocked, 4);
    assert.equal(result.pageErrors, 4);
    assert.equal(result.omittedEvents, 0);
    type Event = {
      tab: number;
      step: number;
      kind: string;
      resource?: string;
      status?: number;
      level?: string;
      reason?: string;
      error?: string;
    };
    const events: Event[] = result.events;
    assert.ok(events.every((e) => e.tab === 0));
    assert.equal(
      result.consoleErrors,
      events.filter((e) => e.level === "error").length,
    );
    for (const step of [0, 1, 2]) {
      const local = log.filter((entry) => entry.step === step);
      assert.deepEqual(
        local.map((entry) => entry.path).sort(),
        step
          ? [
              "/PRIVATE-absent.js",
              "/PRIVATE-app",
              "/PRIVATE-away.js",
              "/PRIVATE-fault.js",
              "/PRIVATE-ok.js",
            ]
          : ["/"],
      );
      const observed = events.filter((e) => e.step === step);
      assert.deepEqual(
        observed
          .filter((e) => e.kind === "http")
          .map((e) => [e.resource, e.status])
          .sort(),
        local
          .filter((entry) => entry.status && entry.status !== 302)
          .map((entry) => [
            entry.path.endsWith(".js") ? "script" : "document",
            entry.status,
          ])
          .sort(),
      );
      if (!step) continue;
      assert.deepEqual(
        observed.filter((e) => e.kind === "network").map((e) => e.resource),
        ["script"],
      );
      assert.deepEqual(
        observed
          .filter((e) => e.kind === "blocked")
          .map((e) => e.reason)
          .sort(),
        ["policy", "redirect"],
      );
      assert.deepEqual(
        observed.filter((e) => e.kind === "exception").map((e) => e.error),
        [step === 1 ? "TypeError" : "RangeError", "Other"],
      );
      assert.equal(observed.filter((e) => e.level === "warning").length, 1);
      assert.ok(observed.some((e) => e.level === "error"));
    }
  },
);

test(
  "F120 denial prevents inspection and the isolated Chrome target agrees in Playwright and DevTools",
  chrome,
  async (t) => {
    let hits = 0;
    const origin = await listen(t, (_req, res) => {
      hits++;
      res.end();
    });
    const f = inspector(t, origin, false);
    await assert.rejects(f.configure(), /permission denied/);
    await assert.rejects(f.inspect(), /unavailable/);
    assert.equal(hits, 0);
    await assert.rejects(
      launchIsolatedChrome(() => {
        throw Error("isolation denied");
      }),
      /isolation denied/,
    );
    const browser = await launchIsolatedChrome(() => {});
    t.after(() => browser.close());
    const context = await browser.newContext({
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    const page = await context.newPage();
    const url = "https://dovetail.invalid/control";
    await context.route("**/*", (route) =>
      route.request().url() === url
        ? route.fulfill({
            contentType: "text/html",
            body: "<button id=control>Local</button>",
          })
        : route.abort(),
    );
    await page.goto(url);
    const devtools = await context.newCDPSession(page);
    const { frameTree } = await devtools.send("Page.getFrameTree");
    const { root } = await devtools.send("DOM.getDocument");
    const { nodeIds } = await devtools.send("DOM.querySelectorAll", {
      nodeId: root.nodeId,
      selector: "button#control",
    });
    assert.equal(page.url(), url);
    assert.equal(frameTree.frame.url, page.url());
    assert.equal(nodeIds.length, 1);
    assert.equal(nodeIds.length, await page.locator("button#control").count());
  },
);

test(
  "F124 read-only grants preflight forbidden actions and disable page scripts",
  chrome,
  async (t) => {
    const hits: string[] = [];
    const origin = await listen(t, (req, res) => {
      hits.push(req.url!);
      if (req.url === "/form")
        return res.writeHead(200, { "content-type": "text/html" }).end(`
          <form method="post" target="_blank" action="/submit"><input><button>Send</button></form>
          <script>window.onload = () => document.querySelector("form").requestSubmit()</script>`);
      res.writeHead(200, { "content-type": "text/html" }).end(`
      <button onclick="this.remove()">Local action</button>
      <input><script>document.querySelector("input").remove();fetch("/executed")</script>`);
    });
    const f = inspector(t, origin);
    for (const invalid of [
      "input",
      ["submit"],
      ["evaluate"],
      ["export"],
      ["click", "click"],
    ])
      await assert.rejects(f.configure(invalid));
    await f.configure([]);
    const files = readdirSync(f.home);
    const input = { actions: [{ role: "textbox", index: 0, text: "sample" }] };
    const click = { actions: [{ role: "button", index: 0 }] };
    for (const plan of [
      input,
      click,
      { actions: [{ op: "submit" }] },
      { actions: [{ op: "evaluate", script: "fetch('/run')" }] },
      { screenshot: true },
    ])
      await assert.rejects(f.inspect(plan), /Invalid MCP arguments/);
    await assert.rejects(f.cmd("screenshot app invalid"), /disabled/);
    assert.deepEqual(readdirSync(f.home), files);
    assert.deepEqual(hits, []);
    const read = JSON.parse(await f.inspect());
    assert.equal(read.roles.textboxes, 1);
    assert.deepEqual(hits, ["/"]);
    await f.configure(["input", "capture"], true);
    await assert.rejects(f.inspect(click), /Invalid MCP arguments/);
    const captured = JSON.parse(
      await f.inspect({ ...input, screenshot: true }),
    );
    assert.ok(captured.screenshotId);
    await assert.rejects(
      f.cmd("screenshot app " + captured.screenshotId),
      /disabled/,
    );
    assert.ok(!readdirSync(f.home).some((p) => p.endsWith(".png")));
    await f.configure(["scripts", "click"], true);
    await assert.rejects(f.inspect(input), /Invalid MCP arguments/);
    const scripted = JSON.parse(await f.inspect(click));
    assert.equal(scripted.roles.textboxes, 0);
    assert.equal(scripted.roles.buttons, 0);
    const form = JSON.parse(await f.inspect({ path: "/form" }));
    assert.ok(form.consoleErrors > 0);
    assert.deepEqual(hits, ["/", "/", "/", "/executed", "/form"]);
  },
);
