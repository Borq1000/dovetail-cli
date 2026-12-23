import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { Mcp } from "../src/mcp/index.js";
import { McpNotDispatched } from "../src/mcp/errors.js";
import { launchIsolatedChrome } from "../src/mcp/browser.js";
import { interact } from "../src/mcp/browser-control.js";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { Broker } from "../src/broker.js";
import { attachServers } from "../src/runtime/worker-mcp.js";

const chrome = { skip: !process.env.DOVETAIL_CHROME_MCP };
const signal = () => AbortSignal.timeout(45000);
const viewport = { width: 375, height: 720 };
const text = "synthetic-trial";
const fill = { role: "textbox", index: 0, field: "draft", text };
const plan = {
  ...viewport,
  actions: [{ op: "open", path: "/other" }, { op: "select", tab: 0 }, fill],
};

async function fixture(t: TestContext) {
  const home = realpathSync.native(
    mkdtempSync(join(tmpdir(), "browser-scope-")),
  );
  const mcp = new Mcp(home, async () => true);
  const hits: string[] = [];
  let html = "<input id=draft>";
  const server = createServer((req, res) => {
    hits.push(req.url!);
    res.writeHead(200, { "content-type": "text/html" }).end(html);
  });
  await new Promise<void>((ok, fail) =>
    server.once("error", fail).listen(0, "127.0.0.1", ok),
  );
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await mcp.close();
    rmSync(home, { recursive: true, force: true });
  });
  const browser =
    "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const cmd = (value: string) => mcp.command(value, signal());
  const configure = async (options: object = {}) => {
    await cmd("add page " + JSON.stringify({ browser, ...options }));
    await cmd("connect page");
  };
  const inspect = (args: object) =>
    mcp.call(
      { id: "check", name: "mcp_page__inspect", arguments: { ...args } },
      signal(),
    );
  return {
    home,
    mcp,
    hits,
    browser,
    cmd,
    configure,
    inspect,
    content(value: string) {
      html = value;
    },
  };
}

test("F060 browser argument rules are exhaustive and reject a changed plan before any GET", async (t) => {
  const f = await fixture(t);
  await f.configure({
    allowArguments: { inspect: [plan] },
    browserPermissions: ["input"],
  });
  assert.equal(f.mcp.tools.length, 1);
  assert(!JSON.stringify(f.mcp.tools).includes(text));
  for (const actions of [
    [{ op: "open", path: "/other" }, fill],
    [...plan.actions.slice(0, 2), { ...fill, index: 1 }],
    [...plan.actions.slice(0, 2), { ...fill, field: "another" }],
    [...plan.actions, { role: "button", field: "send", index: 0 }],
  ])
    await assert.rejects(f.inspect({ ...viewport, actions }), McpNotDispatched);
  assert.deepEqual(f.hits, []);
  for (const action of [
    { role: "textbox", index: 0, text },
    { ...fill, field: "draft, #other" },
    { role: "button", index: 0, field: "send" },
  ]) {
    const request = { ...viewport, actions: [action] };
    await f.cmd(
      "edit page " +
        JSON.stringify({
          browser: f.browser,
          browserPermissions: ["input"],
          allowArguments: { inspect: [request] },
        }),
    );
    await f.cmd("connect page");
    await assert.rejects(f.inspect(request), /Invalid MCP arguments/);
  }
  for (const allowArguments of [{}, { inspect: [] }]) {
    await f.cmd(
      "edit page " + JSON.stringify({ browser: f.browser, allowArguments }),
    );
    assert.equal(await f.cmd("connect page"), "");
    await assert.rejects(f.inspect(plan), /unavailable/);
  }
  assert.deepEqual(f.hits, []);
});

test("F060 a plan-limited inspector cannot be switched to an interactive test profile", async (t) => {
  const f = await fixture(t);
  let approvals = 0;
  const project = new Mcp(
    f.home,
    async () => {
      approvals++;
      return false;
    },
    {
      project: f.home,
      guard: () => {},
      trustVersion: () => "current",
    },
  );
  t.after(() => project.close());
  await project.command(
    "--project add named " +
      JSON.stringify({
        browser: f.browser,
        allowArguments: { inspect: [plan] },
      }),
    signal(),
  );
  await assert.rejects(
    project.command("profile named", signal()),
    /permission to measure/,
  );
  assert.equal(approvals, 0);
  assert.deepEqual(f.hits, []);
});

test(
  "F060 fail if a page replaces the entered value instead of reporting a successful action",
  chrome,
  async (t) => {
    const f = await fixture(t);
    f.content('<input id="draft" oninput="this.value=\'REWRITTEN\'">');
    await f.configure();
    await assert.rejects(
      f.inspect({
        ...viewport,
        actions: [{ role: "textbox", index: 0, text }],
      }),
      /interaction/,
    );
    assert.deepEqual(f.hits, ["/"]);
  },
);

test(
  "F060 an app cannot redirect the approved fill to a different route with the same control id",
  chrome,
  async (t) => {
    const f = await fixture(t);
    const request = { ...viewport, actions: [fill] };
    f.content(`<input id=draft oninput="fetch('/unapproved')">
      <script>history.replaceState({}, "", "/other")</script>`);
    await f.configure({ allowArguments: { inspect: [request] } });
    await assert.rejects(f.inspect(request), /local app load/);
    assert.deepEqual(f.hits, ["/"]);
  },
);

test(
  "F060 two delegated roles get separate plans, tabs and disposable profiles",
  chrome,
  async (t) => {
    const f = await fixture(t);
    const other = await fixture(t);
    const click = { role: "button", field: "preview", index: 0 };
    const readPlan = { ...viewport, actions: [click] };
    const register = async (id: string, name: string, inspect: object) =>
      f.cmd(
        "add " +
          id +
          " " +
          JSON.stringify({
            browser: f.browser,
            agents: [name],
            browserPermissions: ["input", "click", "scripts"],
            allowArguments: { inspect: [inspect] },
          }),
      );
    await register("write", "writer", plan);
    await register("preview", "reader", readPlan);
    await assert.rejects(f.cmd("connect write"), /unavailable to this agent/);

    f.content(`<!doctype html>
    <input id=draft><input id=private>
    <button id=preview type=button>Preview</button>
    <form action="/submit"><button id=send>Send</button></form>
    <script>
      const field=document.querySelector("#draft");
      if(location.pathname==="/"){
        if(localStorage.getItem("profile"))fetch("/profile-reused");
        localStorage.setItem("profile","writer");
      } else {
        addEventListener("storage", () => location.assign("/unplanned"));
      }
      field.oninput=()=>{
        localStorage.setItem("edited","yes");
        fetch(location.pathname==="/" && field.value==="${text}" &&
          !document.querySelector("#private").value ? "/verified" : "/wrong");
      };
      document.querySelector("#private").oninput=()=>fetch("/wrong");
      document.querySelector("#preview").onclick=()=>fetch("/previewed");
      document.querySelector("#send").onclick=()=>fetch("/submitted");
      fetch("${other.browser}/outside").catch(()=>{});
    </script>`);

    const config = new Config(f.home, f.home);
    config.trust(true);
    const broker = (name: string) => {
      const db = new Store(f.home, ":memory:");
      t.after(() => db.close());
      return new Broker(
        config,
        db,
        db.create(name).id,
        async () => false,
        "workspace",
      );
    };
    const lead = broker("lead");
    const delegate = async (name: string, id: string) => {
      const child = broker(name);
      const tool = "mcp_" + id + "__inspect";
      const close = await attachServers(
        lead,
        child,
        {
          name,
          role: name,
          description: name,
          instructions: "test",
          mode: "build",
          mcp: [id],
          tools: [tool],
        },
        name + "-1",
        signal(),
        async () => true,
        () => {},
      );
      t.after(close);
      assert.deepEqual(
        child.extension!.tools.map((t) => t.name),
        [tool],
      );
      return {
        child,
        inspect: (args: object) =>
          child.execute(
            { id: "verify", name: tool, arguments: { ...args } },
            "build",
            signal(),
          ),
      };
    };
    await assert.rejects(
      delegate("reader", "write"),
      /unavailable to this agent/,
    );
    const writer = await delegate("writer", "write");
    const reader = await delegate("reader", "preview");
    await assert.rejects(reader.inspect(plan), McpNotDispatched);
    await assert.rejects(writer.inspect(readPlan), McpNotDispatched);
    await assert.rejects(
      writer.inspect({
        ...plan,
        actions: [...plan.actions, { role: "button", index: 1, field: "send" }],
      }),
      McpNotDispatched,
    );
    assert.deepEqual(f.hits, []);
    const write = await writer.inspect(plan);
    assert(write.ok);
    assert.doesNotMatch(
      write.content,
      /synthetic-trial|private|draft|127\.0\.0\.1/,
    );
    const report = JSON.parse(write.content);
    assert.deepEqual(report.tabs, [
      { index: 0, selected: true },
      { index: 1, selected: false },
    ]);
    assert(
      report.events.some(
        (event: Record<string, unknown>) =>
          event.kind === "blocked" &&
          event.reason === "policy" &&
          event.tab === 1 &&
          event.resource === "document",
      ),
    );
    assert.deepEqual(f.hits, ["/", "/other", "/verified"]);
    const read = await reader.inspect(readPlan);
    assert(read.ok);
    assert.deepEqual(f.hits, ["/", "/other", "/verified", "/", "/previewed"]);
    assert.deepEqual(other.hits, []);
    await f.cmd("disable write");
    await f.cmd("enable write");
    assert.deepEqual(writer.child.extension!.tools, []);
    await assert.rejects(
      writer.child.extension!.call(
        { id: "again", name: "mcp_write__inspect", arguments: plan },
        signal(),
      ),
      /outside delegated scope/,
    );
    assert.equal(reader.child.extension!.tools.length, 1);
    assert.equal(f.hits.length, 5);
    for (const broker of [lead, writer.child, reader.child])
      assert.deepEqual(broker.db.unknown(broker.id), []);
  },
);

test(
  "F060 the live DOM stays unchanged for a mismatched field, a form submitter or revocation at dispatch",
  chrome,
  async (t) => {
    const f = await fixture(t);
    await f.configure({ allowArguments: { inspect: [plan] } });
    const admin = new Mcp(f.home, async () => true);
    t.after(() => admin.close());
    const browser = await launchIsolatedChrome(() => {});
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`<form onsubmit="return false">
      <input id="different"><input id="draft">
      <button id="send" onclick="this.remove()">Send</button>
    </form>`);
    const type = { ...fill, role: "textbox" as const };
    await assert.rejects(
      interact(page, type, () => {}),
      /Unexpected browser control/,
    );
    await assert.rejects(
      interact(page, { role: "button", index: 0, field: "send" }, () => {}),
      /Unsupported form control/,
    );
    await page
      .locator("#draft")
      .evaluate((node) => node.setAttribute("disabled", ""));
    const grant = f.mcp.tools[0];
    assert(grant);
    const pending = assert.rejects(
      interact(page, { ...type, index: 1 }, () => {
        if (!f.mcp.tools.includes(grant)) throw Error("grant revoked");
      }),
      /grant revoked/,
    );
    await admin.command("disable page", signal());
    await admin.command("enable page", signal());
    await page
      .locator("#draft")
      .evaluate((node) => node.removeAttribute("disabled"));
    await pending;
    assert.equal(await page.locator("#different").inputValue(), "");
    assert.equal(await page.locator("#draft").inputValue(), "");
    assert.equal(await page.locator("#send").count(), 1);
    await interact(page, { ...type, index: 1 }, () => {});
    assert.equal(await page.locator("#draft").inputValue(), text);
    assert.equal(await page.locator("#different").inputValue(), "");
    await page.setContent('<input id="draft"><input id="draft">');
    await assert.rejects(
      interact(page, type, () => {}),
      /Unexpected browser control/,
    );
    assert.deepEqual(
      await page
        .locator("input")
        .evaluateAll((nodes) =>
          nodes.map((node) => (node as HTMLInputElement).value),
        ),
      ["", ""],
    );
  },
);
