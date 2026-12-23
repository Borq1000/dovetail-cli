import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  rmSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { Config } from "../src/config.js";
import { Store } from "../src/store/index.js";
import { httpStats } from "../src/store/attempts.js";
import { Broker } from "../src/broker.js";
import { askImage, imageCommand } from "../src/providers/vision.js";
import { Picture } from "../src/providers/png.js";
import type { Profile } from "../src/providers/types.js";
function chunk(name: string, data = Buffer.alloc(0)) {
  const b = Buffer.alloc(data.length + 12);
  b.writeUInt32BE(data.length);
  b.write(name, 4);
  data.copy(b, 8);
  b.writeUInt32BE(crc32(b.subarray(4, -4)), b.length - 4);
  return b;
}
function png(width = 2, row = [0, 255, 1, 2, 255, 111, 12, 10, 0]) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("tEXt", Buffer.from("Cookie\0private-marker")),
    chunk("IDAT", deflateSync(Buffer.from(row))),
    chunk("IEND"),
  ]);
}
const image = { mimeType: "image/png", data: png().toString("base64") };
const signal = new AbortController().signal;
test("F185 PNG removes text and invisible pixels, rejects corruption and excessive expansion", () => {
  const value = Picture.decode(image);
  assert(!JSON.stringify(value).includes(value.base64()));
  const clean = Buffer.from(value.base64(), "base64");
  assert(!clean.includes("private-marker"));
  assert.deepEqual(
    [...inflateSync(clean.subarray(41, 41 + clean.readUInt32BE(33)))],
    [0, 255, 1, 2, 255, 255, 255],
  );
  const invalid = png();
  invalid[19] ^= 1;
  for (const b of [
    invalid,
    png(0),
    png(5000),
    png(2, [8]),
    png(1, Array(500).fill(0)),
    Buffer.concat([png(), Buffer.alloc(1)]),
    png().subarray(0, -1),
    Buffer.alloc(2097153),
  ]) {
    assert.throws(() =>
      Picture.decode({ ...image, data: b.toString("base64") }),
    );
  }
  assert.throws(() => Picture.decode({ ...image, data: image.data + " " }));
  assert.throws(() => Picture.decode({ ...image, mimeType: "image/jpeg" }));
});
async function fixture(t: TestContext, protocol = "responses") {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-img-"))),
    root = join(tmp, "root"),
    home = join(tmp, "home");
  mkdirSync(root);
  const requests: { body: any; size: number; url: string }[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    requests.push({ body, size: Buffer.byteLength(text), url: req.url! });
    res.setHeader("Content-Type", "application/json");
    const content = "red and white",
      usage = { input_tokens: 17, output_tokens: 3 };
    if (body.model === "limited") {
      res.writeHead(429, { "retry-after": "0" });
      res.end();
      return;
    }
    if (body.model === "unmetered") {
      res.end(
        JSON.stringify({
          status: "completed",
          output: [{ type: "message", content: [{ text: "ok" }] }],
        }),
      );
      return;
    }
    if (body.model === "denied") {
      res.writeHead(403);
      res.end("no");
      return;
    }
    if (body.model === "broken") {
      res.end("{}");
      return;
    }
    const message = { role: "assistant", content };
    res.end(
      JSON.stringify(
        protocol === "responses"
          ? {
              status: "completed",
              output: [
                {
                  type: "message",
                  content: [{ type: "output_text", text: content }],
                },
              ],
              usage,
            }
          : protocol === "ollama"
            ? { done: true, message, prompt_eval_count: 17, eval_count: 3 }
            : { choices: [{ message, finish_reason: "stop" }], usage },
      ),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const db = new Store(root, home),
    c = new Config(home, root);
  c.trust(true);
  const p: Profile = {
    protocol,
    model: "test-vision",
    provider: "custom",
    baseURL: "http://127.0.0.1:" + (server.address() as { port: number }).port,
    capabilities: { images: "yes", contextTokens: 32768 },
    tariff: { currency: "USD", input: 1, output: 2 },
  };
  c.save("test", p);
  const s = db.create("test", "plan"),
    approvals: string[] = [];
  const b = new Broker(
    c,
    db,
    s.id,
    async (text) => {
      approvals.push(text);
      return true;
    },
    "ask",
  );
  t.after(() => {
    server.closeAllConnections();
    server.close();
    db.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    root,
    home,
    db,
    c,
    b,
    s,
    p,
    requests,
    approvals,
    ask: (question = "which colors?") =>
      askImage(c, b, s, image, question, signal),
  };
}
for (const protocol of ["responses", "chat-completions", "ollama"])
  test(
    "F094 visual contract, approval, billing and privacy " + protocol,
    async (t) => {
      const { ask, approvals, requests, db, s, p, home } = await fixture(
        t,
        protocol,
      );
      assert.equal(await ask(), "red and white");
      assert.equal(requests.length, 1);
      assert.equal(approvals.length, 1);
      const { body, url, size } = requests[0];
      assert.equal(
        url,
        protocol === "responses"
          ? "/responses"
          : protocol === "ollama"
            ? "/api/chat"
            : "/chat/completions",
      );
      assert(!body.tools);
      const messages = body.input ?? body.messages;
      assert.equal(messages.length, 1);
      const m = messages[0];
      const data = Picture.decode(image).base64();
      if (protocol === "ollama")
        assert.deepEqual(m, {
          role: "user",
          content: "which colors?",
          images: [data],
        });
      else {
        assert.deepEqual(m.content[0], {
          type: protocol === "responses" ? "input_text" : "text",
          text: "which colors?",
        });
        const uri = "data:image/png;base64," + data;
        assert.deepEqual(
          m.content[1],
          protocol === "responses"
            ? { type: "input_image", image_url: uri }
            : { type: "image_url", image_url: { url: uri } },
        );
      }
      for (const v of [
        p.baseURL,
        p.model,
        String(size),
        "2x1",
        "which colors?",
      ])
        assert(approvals[0].includes(v), v);
      const [charge] = db.charges(s.id);
      assert.equal(charge.actual.input, 17);
      assert.equal(Reflect.get(charge, "cost"), 23);
      assert.equal(charge.meta.role, "vision");
      assert.equal(charge.estimate.input + charge.estimate.output, 32768);
      for (const log of [
        db.export(s.id),
        JSON.stringify(charge),
        approvals.join(""),
        ...readdirSync(home, { withFileTypes: true })
          .filter((x) => x.isFile())
          .map((x) => readFileSync(join(home, x.name)).toString()),
      ])
        for (const secret of ["private-marker", image.data, data])
          assert(!log.includes(secret));
    },
  );
test("F094 denied egress, revoked trust generation, profile change, unsupported image, zero budget and custom policy block HTTP", async (t) => {
  const { b, c, s, p, ask, requests, db } = await fixture(t);
  b.approve = async () => false;
  await assert.rejects(ask(), /declined/i);
  b.approve = async () => {
    c.trust(false);
    c.trust(true);
    return true;
  };
  await assert.rejects(ask(), /changed|revoked/i);
  b.approve = async () => {
    c.save("test", { ...p, model: "another" });
    return true;
  };
  await assert.rejects(ask(), /changed/i);
  b.approve = async () => true;
  for (const images of ["no", "unknown"] as const) {
    c.save("test", { ...p, capabilities: { images } });
    await assert.rejects(ask(), /unsupported/i);
  }
  c.save("test", p);
  await assert.rejects(
    askImage(c, b, s, image, "colors", signal, { currency: "USD", maxCost: 0 }),
    /budget/i,
  );
  b.permission = "custom";
  await assert.rejects(ask(), /policy/i);
  assert.equal(requests.length, 0);
  assert.equal(db.charges(s.id).length, 0);
});
test("F094 a trust rotation during the dispatch check blocks image transmission", async (t) => {
  const { c, s, ask, db, requests } = await fixture(t);
  const dispatch = db.assertDispatch.bind(db);
  db.assertDispatch = (session, key) => {
    dispatch(session, key);
    c.trust(false);
    c.trust(true);
  };
  await assert.rejects(ask(), /permission changed/i);
  assert.equal(requests.length, 0);
  assert.equal(db.usage(s.id).pending, 0);
  assert.equal(db.usage(s.id).byCurrency.USD.spentMicros, 0);
});
test("F094 provider refusal releases reservation, malformed reply leaves hold", async (t) => {
  const { c, s, p, ask, db } = await fixture(t);
  c.save("test", { ...p, model: "denied" });
  await assert.rejects(ask(), /403/);
  c.save("test", { ...p, model: "broken" });
  await assert.rejects(ask());
  const [a, b] = db.charges(s.id);
  assert.equal(Reflect.get(a, "cost"), 0);
  assert.equal(b.finished, null);
});
test("F126 explicit exported screenshot ID, locked paths, change during confirmation", async (t) => {
  const { c, b, s, home, root, requests } = await fixture(t);
  const id = "a6fe525a-101d-4c9f-bfeb-03169c70fe76";
  writeFileSync(join(home, "browser-" + id + ".png"), png());
  const run = (source: string) =>
    imageCommand(c, b, s, source + " colors?", signal);
  assert.equal(await run("screenshot:" + id), "red and white");
  for (const bad of [
    "../out.png",
    ".env.png",
    "screenshot:../out",
    "https://example.com/image.png",
  ])
    await assert.rejects(run(bad));
  const f = join(root, "Example image.png");
  writeFileSync(f, png());
  assert.equal(await run('"Example image.png"'), "red and white");
  b.approve = async () => {
    writeFileSync(f, png(1));
    return true;
  };
  await assert.rejects(run('"Example image.png"'), /changed/i);
  assert.equal(requests.length, 2);
});

test(
  "F126 live isolated Chrome output reaches loopback visual input after a layout correction",
  { skip: !process.env.DOVETAIL_CHROME_MCP },
  async (t) => {
    const { c, b, s, home, requests } = await fixture(t);
    let fixed = false;
    const app = createServer((req, res) => {
      assert.equal(req.headers.cookie, undefined);
      res.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": "DO_NOT_RELAY=PRIVATE; HttpOnly",
      });
      res.end(
        "<!doctype html><style>body{margin:0}main{background:" +
          (fixed ? "#00ff00" : "#ff0000") +
          ";height:120px;width:" +
          (fixed ? "100%" : "850px") +
          '}</style><main></main><input value="private-marker">',
      );
    });
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    t.after(() => {
      app.closeAllConnections();
      app.close();
    });
    const { BrowserProbe } = await import("../src/mcp/browser.js");
    const probe = new BrowserProbe(
      "http://127.0.0.1:" + (app.address() as { port: number }).port,
      () => {
        assert(c.trusted);
      },
    );
    t.after(() => probe.close());
    for (const corrected of [false, true]) {
      fixed = corrected;
      const raw = await probe.inspect(
        { width: 375, height: 720, screenshot: true },
        AbortSignal.timeout(30000),
      );
      const result = JSON.parse(raw);
      assert.equal(result.overflow, !fixed);
      assert.doesNotMatch(raw, /private-marker|PRIVATE|iVBOR/);
      probe.export(home, result.screenshotId);
      await imageCommand(
        c,
        b,
        s,
        "screenshot:" + result.screenshotId + " layout?",
        signal,
      );
      const sent = JSON.stringify(requests.at(-1)?.body);
      assert.doesNotMatch(sent, /private-marker|PRIVATE/);
      const uri = requests.at(-1)?.body.input[0].content[1].image_url;
      const bytes = Buffer.from(uri.split(",")[1], "base64");
      const frame = inflateSync(
        bytes.subarray(41, 41 + bytes.readUInt32BE(33)),
      );
      assert.deepEqual(
        [...frame.subarray(1, 4)],
        fixed ? [0, 255, 0] : [255, 0, 0],
      );
    }
    assert.equal(requests.length, 2);
  },
);

test("F094 no repeated upload after 429 and no invented usage on missing receipt", async (t) => {
  const { ask, requests, s, db, p, c } = await fixture(t);
  c.save("test", { ...p, model: "limited" });
  await assert.rejects(ask(), /429/);
  assert.equal(requests.length, 1);
  c.save("test", { ...p, model: "unmetered" });
  assert.match(await ask(), /Usage unknown/);
  assert.equal(requests.length, 2);
  const [first, second] = db.charges(s.id);
  assert.deepEqual(first.actual, { input: 0, output: 0 });
  assert.equal(second.finished, null);
  assert.equal(second.actual, null);
});
test("F094 cancellation at final image dispatch leaves no upload or pending charge", async (t) => {
  const { c, b, s, db, requests } = await fixture(t);
  const ac = new AbortController();
  const check = db.assertDispatch.bind(db);
  t.mock.method(db, "assertDispatch", (id: string, key: string) => {
    check(id, key);
    ac.abort();
  });
  await assert.rejects(
    askImage(c, b, s, image, "colors?", ac.signal),
    /cancelled/i,
  );
  assert.equal(requests.length, 0);
  assert.equal(httpStats(db, s.id).withheld, 1);
  assert.equal(db.usage(s.id).pending, 0);
  assert.equal(db.usage(s.id).httpAttempts, 0);
});
test("F094 cancelling an image after HTTP acceptance retains one uncertain charge", async (t) => {
  const { c, b, s, db, requests } = await fixture(t);
  const ac = new AbortController();
  const record = db.recordHttp.bind(db);
  t.mock.method(db, "recordHttp", (...args: Parameters<typeof record>) => {
    record(...args);
    if (args[1].result === "headers") ac.abort();
  });
  await assert.rejects(
    askImage(c, b, s, image, "colors?", ac.signal),
    /cancelled/i,
  );
  assert.equal(requests.length, 1);
  assert.equal(httpStats(db, s.id).latest[0].state, "incomplete");
  assert.equal(db.usage(s.id).pending, 1);
  assert.equal(db.usage(s.id).httpAttempts, 1);
});
test("F094 visual reservation enforces request ceiling, input controls, cancellation and credential changes", async (t) => {
  const { ask, requests, s, p, c, b } = await fixture(t);
  const strict = { currency: "USD", maxCost: 1, strict: true };
  await assert.rejects(
    askImage(c, b, s, image, "colors?", signal, strict),
    /ceiling/,
  );
  await assert.rejects(ask("token=private-marker"), /Unsafe/);
  const ac = new AbortController();
  b.approve = async () => {
    ac.abort();
    return true;
  };
  await assert.rejects(
    askImage(c, b, s, image, "colors?", ac.signal),
    /abort/i,
  );
  c.save("test", {
    ...p,
    capabilities: { images: "yes", contextTokens: 1024 },
  });
  await assert.rejects(ask("a".repeat(1024)), /window/);
  const ref = "DOVETAIL_VISION_TEST_ONLY";
  process.env[ref] = "fixture-credential";
  t.after(() => {
    delete process.env[ref];
  });
  c.save("test", { ...p, apiKeyEnv: ref });
  b.approve = async () => {
    process.env[ref] = "changed";
    return true;
  };
  await assert.rejects(ask(), /changed/);
  assert.equal(requests.length, 0);
});

test("I05 G08 concurrent /image calls share the parent completion reserve and a live worker hold", async (t) => {
  const { root, db, s, p, c, b, requests } = await fixture(t);
  const scope = { baseURL: p.baseURL, model: p.model, protocol: p.protocol };
  const tariff = {
    ...p.tariff!,
    source: "fixture",
    version: "1",
    ceiling: {
      ...scope,
      expiresAt: "2099-01-01T00:00:00Z",
      maxRequestMicros: 40000,
    },
  };
  c.save("test", { ...p, tariff });
  db.append(s.id, "budget", { currency: "USD", maxCost: 0.16, strict: true });
  const key = db.reserve(
    s.id,
    "test",
    { input: 100, output: 20 },
    tariff,
    undefined,
    scope,
    { completion: { key: "team", start: true } },
  );
  const worker = db.reserve(
    s.id,
    "test",
    { input: 100, output: 20 },
    tariff,
    undefined,
    { ...scope, agentId: "worker" },
  );
  writeFileSync(join(root, "review.png"), png());
  const ask = () => imageCommand(c, b, s, "review.png colors?", signal);
  const results = await Promise.allSettled([ask(), ask()]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.match(
    String(
      (results.find((r) => r.status === "rejected") as PromiseRejectedResult)
        .reason,
    ),
    /exhausted/,
  );
  assert.equal(requests.length, 1);
  assert.equal(db.usage(s.id).byCurrency.USD.spentMicros, 23);
  assert.equal(db.budgetStatus(s.id)?.remainingMicros, 39977);
  assert.equal(db.budgetStatus(s.id)?.completionMicros, 80000);
  db.markChargeUnknown(s.id, worker);
  await assert.rejects(ask(), /exhausted/);
  db.releaseCompletion(s.id, key);
  assert.equal(await ask(), "red and white");
  assert.equal(requests.length, 2);
});
