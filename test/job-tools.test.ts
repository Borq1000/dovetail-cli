import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  realpathSync,
  mkdtempSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  existsSync,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Broker } from "../src/broker.js";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { parseSearch, searchRequest } from "../src/security/search.js";
function setup(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-job-")));
  const root = join(base, "repo"),
    home = join(base, "state");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const config = new Config(home, root);
  config.trust(true);
  const store = new Store(root, home);
  const { id } = store.create("fixture", "build");
  const b = new Broker(config, store, id, async () => true, "workspace");
  const old = process.env.DOVETAIL_SANDBOX_IMAGE;
  delete process.env.DOVETAIL_SANDBOX_IMAGE;
  t.after(async () => {
    if (old) process.env.DOVETAIL_SANDBOX_IMAGE = old;
    else delete process.env.DOVETAIL_SANDBOX_IMAGE;
    await b.jobs?.close();
    store.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 4 });
  });
  const run = (name: string, args: Record<string, unknown>) =>
    b.execute(
      { id: "test", name, arguments: args },
      "build",
      AbortSignal.timeout(90000),
    );
  return { b, run, root, config, store, id };
}
test("F176 headless cannot spawn jobs and missing Docker never falls back to host", async (t) => {
  const { b, root, run } = setup(t);
  const spec = {
    executable: process.execPath,
    argv: ["-e", "require('fs').writeFileSync('effect','bad')"],
  };
  assert((await run("start_process", spec)).denied);
  b.enableJobs();
  assert((await run("start_process", spec)).denied);
  assert(!existsSync(join(root, "effect")));
});
test(
  "F176/177 Docker job log, stop and revoke",
  { skip: !process.env.DOVETAIL_TEST_PYTHON_IMAGE },
  async (t) => {
    const { b, run, root, config, store, id } = setup(t);
    b.enableJobs();
    process.env.DOVETAIL_SANDBOX_IMAGE = process.env.DOVETAIL_TEST_PYTHON_IMAGE;
    writeFileSync(
      join(root, "worker.py"),
      'import time\nprint("API_KEY=private_marker",flush=True)\nprint("READY",flush=True)\ntime.sleep(60)\n',
    );
    const launch = async () =>
      JSON.parse(
        (
          await run("start_process", {
            executable: "python3",
            argv: ["worker.py"],
          })
        ).content,
      ).id;
    const job = await launch();
    let status = "";
    for (let i = 0; i < 300; i++) {
      status = (await run("process_status", { id: job })).content;
      if (status.includes("READY")) break;
      await delay(150);
    }
    assert.match(status, /READY/);
    assert.doesNotMatch(status, /private_marker/);
    assert.match((await run("stop_process", { id: job })).content, /cancelled/);
    const second = await launch();
    config.trust(false);
    assert((await run("process_status", { id: second })).denied);
    for (let i = 0; i < 100 && b.jobs!.active; i++) await delay(150);
    assert.equal(b.jobs!.active, 0);
    assert.equal(
      store.events(id).filter((e) => e.type === "job.finished").length,
      2,
    );
  },
);
test("F178 search uses approved HTTPS query endpoint, safe links and untrusted result handling", async (t) => {
  const url = searchRequest("https://search.example.org/search", "web + test");
  assert.equal(new URL(url).searchParams.get("q"), "web + test");
  for (const bad of [
    "http://search.test/search",
    "https://u:pass@example.com/search",
    "https://s.test/search?token=hidden",
  ])
    assert.throws(() => searchRequest(bad, "example"));
  const content = parseSearch(
    "Untrusted HTTP data\n" +
      JSON.stringify({
        results: [
          { url: "javascript:bad", title: "bad_scheme" },
          { url: "https://person:key@example.com", title: "userinfo" },
          {
            url: "https://example.com/ok",
            title: "Example",
            content: "API_KEY=hiddenmarker",
          },
        ],
      }),
  );
  assert.match(content, /Example/);
  assert.doesNotMatch(content, /bad_scheme|userinfo|hiddenmarker/);
  const { b, run } = setup(t);
  const old = process.env.DOVETAIL_SEARCH_URL;
  t.after(() => {
    if (old) process.env.DOVETAIL_SEARCH_URL = old;
    else delete process.env.DOVETAIL_SEARCH_URL;
  });
  process.env.DOVETAIL_SEARCH_URL = "https://search.example.org/search";
  let detail = "";
  b.approve = async (text) => {
    detail = text;
    return false;
  };
  assert((await run("web_search", { query: "q1" })).denied);
  assert.match(detail, /search\.example\.org\/search\?q=q1/);
});

test(
  "F179 approved public HTTP fetch",
  { skip: process.env.DOVETAIL_TEST_PUBLIC_HTTP !== "yes" },
  async (t) => {
    const { run } = setup(t);
    const page = await run("http_get", { url: "https://example.com/" });
    assert(page.ok);
    assert.match(page.content, /Example Domain/);
  },
);
test(
  "F178 configured SearXNG user endpoint",
  { skip: process.env.DOVETAIL_TEST_PUBLIC_SEARCH !== "yes" },
  async (t) => {
    const { run } = setup(t);
    const result = await run("web_search", {
      query: "TypeScript documentation",
    });
    assert(result.ok);
    const { links } = JSON.parse(result.content);
    assert(
      links.length > 0 &&
        links.every((link: { url: string }) => /^https?:/.test(link.url)),
    );
  },
);

test(
  "F177 ordinary nonzero process exit leaves no orphaned Docker claim",
  { skip: !process.env.DOVETAIL_TEST_PYTHON_IMAGE },
  async (t) => {
    const { b, run } = setup(t);
    b.enableJobs();
    process.env.DOVETAIL_SANDBOX_IMAGE = process.env.DOVETAIL_TEST_PYTHON_IMAGE;
    const r = await run("start_process", {
      executable: "python3",
      argv: ["-c", "raise SystemExit(17)"],
    });
    assert(r.ok, r.content);
    const { id } = JSON.parse(r.content);
    for (let i = 0; i < 450 && b.jobs!.active; i++) await delay(100);
    assert.equal(b.jobs!.log(id).code, 17);
    assert.deepEqual(await b.jobs!.lost(AbortSignal.timeout(10000)), []);
  },
);

test(
  "F175 explicit isolated PTY accepts user input and rejects model attachment",
  { skip: !process.env.DOVETAIL_TEST_PYTHON_IMAGE },
  async (t) => {
    const { b, run, root } = setup(t);
    b.enableJobs();
    process.env.DOVETAIL_SANDBOX_IMAGE = process.env.DOVETAIL_TEST_PYTHON_IMAGE;
    writeFileSync(
      join(root, "tty.py"),
      'import sys\nassert sys.stdin.isatty() and sys.stdout.isatty()\nprint("READY",flush=True)\nv=input()\nprint("ECHO_"+v,flush=True)\n',
    );
    assert(
      !b.registry("build", false).some((r) => r.tool.name === "start_pty"),
    );
    const out = await run("start_pty", {
      executable: "python3",
      argv: ["tty.py"],
    });
    const { id } = JSON.parse(out.content);
    for (
      let i = 0;
      i < 450 && b.jobs!.active && !b.jobs!.log(id).stdout?.includes("READY");
      i++
    )
      await delay(100);
    assert.match(b.jobs!.log(id).stdout!, /READY/);
    await assert.rejects(run("process_status", { id }), /Private/);
    await assert.rejects(run("stop_process", { id }), /Private/);
    b.jobs!.input(id, "HELLO");
    for (let i = 0; i < 100 && b.jobs!.active; i++) await delay(100);
    assert.match(b.jobs!.log(id).stdout!, /ECHO_HELLO/);
    assert.equal(b.jobs!.log(id).code, 0);
  },
);
