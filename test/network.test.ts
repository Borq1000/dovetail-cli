import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Broker, type Approval } from "../src/broker.js";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { denialKey } from "../src/security/denials.js";
import { routeToFixture } from "./network-transport.js";

const endpoint = "https://docs.example.test/search";
const page = {
  id: "get",
  name: "http_get",
  arguments: { url: "http://docs.example.test/docs?q=demo" },
};
const search = {
  id: "search",
  name: "web_search",
  arguments: { query: "test + 東京" },
};
const controller = () => AbortSignal.timeout(5000);

async function fixture(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-network-")));
  const old = process.env.DOVETAIL_SEARCH_URL;
  process.env.DOVETAIL_SEARCH_URL = endpoint;
  t.after(() => {
    if (old === undefined) delete process.env.DOVETAIL_SEARCH_URL;
    else process.env.DOVETAIL_SEARCH_URL = old;
  });
  const dir = (name: string) => {
    const path = join(base, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  };
  const prompts: string[] = [];
  const consent: Approval = async (msg, key, grant) => {
    assert.equal(key, undefined);
    assert.equal(grant, undefined);
    prompts.push(msg);
    return true;
  };
  const config = new Config(dir("state"), dir("root"));
  config.trust(true);
  const child = new Config(dir("private"), dir("worker"));
  config.bindChild(child);
  const store = new Store(config.root, config.home);
  const memory = new Store(child.root, ":memory:");
  const main = new Broker(
    config,
    store,
    store.create("fixture", "build").id,
    consent,
    "workspace",
  );
  const worker = new Broker(
    child,
    memory,
    memory.create("fixture", "build").id,
    async () => false,
    "ask",
  );
  const requests: unknown[] = [];
  const lifecycle = { received: () => {} };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push([
      req.method,
      req.headers.host,
      req.url,
      Buffer.concat(chunks).length,
      req.headers.authorization,
      req.headers.cookie,
    ]);
    lifecycle.received();
    if (req.url === "/redirect")
      return res.writeHead(302, { location: "http://outside.test/" }).end();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        results: [
          { title: "Fixture", url: "https://docs.example.test/reference" },
        ],
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const transport = routeToFixture(address.port);
  t.after(async () => {
    transport.restore();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    memory.close();
    store.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  return { main, worker, prompts, consent, transport, requests, lifecycle };
}

for (const permission of ["auto", "accept-edits"] as const) {
  const id = permission === "auto" ? "F045" : "F044";
  test(
    id +
      " parent GET requires fresh approval and stale worker routes stay closed",
    async (t) => {
      const { main, worker, prompts, consent, transport, requests } =
        await fixture(t);
      worker.network = { tools: [page.name], approve: consent, verify() {} };
      const stale = worker
        .registry("build", false)
        .find((r) => r.tool.name === page.name)!;
      main.permission = worker.permission = permission;
      await assert.rejects(
        stale.handle(page, controller(), () => {}),
        /registration changed/,
      );
      assert((await worker.execute(page, "build", controller())).denied);
      assert((await main.execute(page, "build", controller())).ok);
      assert.equal(prompts.length, 1);
      if (permission === "auto") assert.match(prompts[0], /Auto.*high.*query/);
      main.approve = async () => false;
      assert((await main.execute(page, "build", controller())).denied);
      main.approve = async () => {
        main.config.trust(false);
        main.config.trust(true);
        return true;
      };
      assert((await main.execute(page, "build", controller())).denied);
      assert.equal(transport.lookups.length, 1);
      assert.equal(requests.length, 1);
    },
  );
  test(
    id +
      " leaves a delegated extension inaccessible after narrowing the worker policy",
    async (t) => {
      const { worker, consent, prompts } = await fixture(t);
      const name = "mcp_test__probe";
      let calls = 0;
      worker.approveExtension = consent;
      worker.extension = {
        tools: [{ name, description: "probe", parameters: { type: "object" } }],
        async call() {
          calls++;
          return "result";
        },
      };
      const stale = worker
        .registry("build", false)
        .find((r) => r.tool.name === name)!;
      const call = { name, id: "probe", arguments: {} };
      worker.permission = permission;
      await assert.rejects(
        stale.handle(call, controller(), () => {}),
        /registration changed/,
      );
      assert((await worker.execute(call, "build", controller())).denied);
      assert(!worker.tools("build", false).some((t) => t.name === name));
      assert.equal(calls, 0);
      assert.deepEqual(prompts, []);
    },
  );
}

test("F059 primary and delegated network require exact one-shot consent and send only approved GET data", async (t) => {
  const { main, worker, prompts, consent, transport, requests } =
    await fixture(t);
  const names = () => worker.tools("build", false).map((t) => t.name);
  assert(!names().includes("web_search"));
  worker.approve = async () => true;
  assert((await worker.execute(search, "build", controller())).denied);
  worker.network = { tools: ["web_search"], approve: consent, verify() {} };
  assert(names().includes("web_search"));
  assert(!names().includes("http_get"));
  assert((await worker.execute(page, "build", controller())).denied);
  assert((await worker.execute(search, "plan", controller())).denied);
  assert.deepEqual(transport.lookups, []);
  for (const [broker, call] of [
    [main, page],
    [worker, search],
  ] as const) {
    const handle = broker
      .registry("build", false)
      .find((r) => r.tool.name === call.name)!.handle;
    const result = await handle(call, controller(), () => {});
    assert(result.ok);
    assert.match(result.content, /Fixture/);
    assert(prompts.at(-1)?.includes(transport.targets.at(-1)!));
    assert.match(prompts.at(-1)!, /HTTP GET/);
  }
  assert.equal(prompts.length, 2);
  assert.deepEqual(requests, [
    ["GET", "docs.example.test", "/docs?q=demo", 0, undefined, undefined],
    [
      "GET",
      "docs.example.test",
      "/search?q=test+%2B+%E6%9D%B1%E4%BA%AC&format=json",
      0,
      undefined,
      undefined,
    ],
  ]);
  assert.doesNotMatch(JSON.stringify(main.db.events(main.id)), /docs\?q=demo/);
  worker.network.approve = main.approve = async () => false;
  assert((await main.execute(page, "build", controller())).denied);
  assert((await worker.execute(search, "build", controller())).denied);
  assert.equal(transport.lookups.length, 2);
});

test("F059 redirects stop at the original recipient and private DNS never reaches transport", async (t) => {
  const { main, requests, transport } = await fixture(t);
  await assert.rejects(
    main.execute(
      { ...page, arguments: { url: "http://docs.example.test/redirect" } },
      "build",
      controller(),
    ),
    /302/,
  );
  assert.deepEqual(transport.lookups, ["docs.example.test"]);
  transport.address = "127.0.0.1";
  await assert.rejects(
    main.execute(search, "build", controller()),
    /prohibited/,
  );
  assert.equal(requests.length, 1);
  assert.equal(transport.targets.length, 1);
});

test("F059 guard rechecks endpoint, trust and parent rules before sending any HTTP bytes", async (t) => {
  const { main, worker, consent, transport, requests } = await fixture(t);
  worker.network = { tools: ["web_search"], approve: consent, verify() {} };
  transport.afterLookup = () => {
    process.env.DOVETAIL_SEARCH_URL = "https://changed.test/search";
  };
  await assert.rejects(
    worker.execute(search, "build", controller()),
    /changed|revoked/,
  );
  assert.equal(transport.targets.length, 0);
  process.env.DOVETAIL_SEARCH_URL = endpoint;
  transport.afterLookup = () => {};
  transport.beforeConnect = () => {
    main.config.denials.save(
      search.name,
      denialKey(search, main.config.root, "other"),
    );
  };
  await assert.rejects(
    worker.execute(search, "build", controller()),
    /Denied by project/,
  );
  assert((await worker.execute(search, "build", controller())).denied);
  transport.beforeConnect = () => {
    main.config.trust(false);
    main.config.trust(true);
  };
  await assert.rejects(
    main.execute(page, "build", controller()),
    /changed|revoked/,
  );
  assert.deepEqual(requests, []);
  assert.equal(transport.targets.length, 2);
  assert.equal(
    main.db.outstanding().length + worker.db.outstanding().length,
    0,
  );
});

test("F059 credential-bearing or disguised targets never reach the consent screen or resolver", async (t) => {
  const { main, prompts, transport } = await fixture(t);
  for (const url of [
    "https://user:pass@docs.example.test/",
    "http:docs.example.test",
    "http://docs.example.test/?token=canary",
    "http://docs.example.test/%0Aline",
    "https://127.0.0.1/private",
    "http://[::1]/private",
  ]) {
    await assert.rejects(
      main.execute({ ...page, arguments: { url } }, "build", controller()),
    );
  }
  assert.deepEqual(prompts, []);
  assert.deepEqual(transport.lookups, []);
});

test("F059 changing the delegated route or search endpoint invalidates registrations before consent", async (t) => {
  const { main, worker, consent, transport, prompts } = await fixture(t);
  worker.network = { tools: ["web_search"], approve: consent, verify() {} };
  const handle = (broker: Broker) =>
    broker.registry("build", false).find((r) => r.tool.name === search.name)!
      .handle;
  const parent = handle(main);
  const child = handle(worker);
  worker.network = { ...worker.network };
  await assert.rejects(
    child(search, controller(), () => {}),
    /registration changed/,
  );
  process.env.DOVETAIL_SEARCH_URL = "https://changed.test/search";
  await assert.rejects(
    parent(search, controller(), () => {}),
    /registration changed/,
  );
  assert.deepEqual(prompts, []);
  assert.deepEqual(transport.lookups, []);
});

test("F059 withdrawal after dispatch withholds the response and denies subsequent broker calls", async (t) => {
  const { main, worker, consent, transport, requests, lifecycle, prompts } =
    await fixture(t);
  worker.network = { tools: ["web_search"], approve: consent, verify() {} };
  lifecycle.received = () => main.config.trust(false);
  await assert.rejects(
    worker.execute(search, "build", controller()),
    /changed|revoked/,
  );
  const extension = {
    tools: [
      {
        name: "mcp_fixture__lookup",
        description: "fixture",
        parameters: { type: "object" },
      },
    ],
    async call(): Promise<string> {
      assert.fail("Unexpected MCP dispatch");
    },
  };
  for (const broker of [main, worker]) {
    broker.extension = extension;
    for (const call of [
      page,
      search,
      {
        id: "proc",
        name: "run_process",
        arguments: { executable: process.execPath, argv: ["--version"] },
      },
      { id: "mcp", name: extension.tools[0].name, arguments: search.arguments },
    ])
      assert((await broker.execute(call, "build", controller())).denied);
    assert.deepEqual(broker.db.outstanding(), []);
  }
  assert.equal(prompts.length, 1);
  assert.equal(transport.lookups.length, 1);
  assert.equal(requests.length, 1);
});
