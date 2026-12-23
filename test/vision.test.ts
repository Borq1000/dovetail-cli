import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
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
import { invalidateCatalog } from "../src/providers/capabilities.js";
import { createAdapter } from "../src/providers/index.js";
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
async function fixture(
  t: TestContext,
  protocol = "responses",
  inspect?: (body: any) => string,
) {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-img-"))),
    root = join(tmp, "root"),
    home = join(tmp, "home");
  mkdirSync(root);
  const requests: { body: any; size: number; url: string }[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    if (req.method === "GET" && req.url === "/models") {
      assert.equal(text, "");
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          data: [
            { id: "vendor/Visual-4:5b", capabilities: { vision: true } },
            { id: "vendor/visual-4:5b", capabilities: { vision: false } },
            { id: "vendor/Visual-4:1b" },
          ],
        }),
      );
      return;
    }
    const body = JSON.parse(text);
    requests.push({ body, size: Buffer.byteLength(text), url: req.url! });
    res.setHeader("Content-Type", "application/json");
    const content = inspect?.(body) ?? "red and white",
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

// Two frames differ inside the visible marker, under a mask, at zero
// opacity and outside the selected area. Only the marker may reach the peer.
const capture = "85ca21c5-a12d-4019-a232-03e040a4a41d";
const compare =
  '--compare --crop 4,3,32,18 --mask 5,4,4,2 "before UI.png" screenshot:' +
  capture;
function pixel(x: number, y: number, fixed: boolean) {
  const hidden =
    x < 4 ||
    x >= 36 ||
    y < 3 ||
    y >= 21 ||
    (x >= 5 && x < 9 && y >= 4 && y < 6);
  if (hidden) return fixed ? [98, 97, 96, 255] : [1, 2, 3, 255];
  if (x === 14 && y === 11) return fixed ? [64, 65, 66, 0] : [1, 2, 3, 0];
  if (x >= 11 && x < 14 && y >= 7 && y < 9)
    return fixed ? [11, 180, 51, 255] : [16, 3, 200, 255];
  return [
    (x * 7 + y * 13) % 256,
    (x * 89 + y * y) % 256,
    (x * x + y * 19) % 256,
    255,
  ];
}
function scene(fixed: boolean) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(40);
  header.writeUInt32BE(24, 4);
  header[8] = 8;
  header[9] = 6;
  const data = Buffer.alloc(24 * 161);
  let prev = Buffer.alloc(160);
  for (let y = 0; y < 24; y++) {
    const row = Buffer.from(
      Array.from({ length: 40 }, (_, x) => pixel(x, y, fixed)).flat(),
    );
    // Alternate Sub and Up predictors so cropping before reconstruction fails.
    data[161 * y] = y % 2 ? 2 : 1;
    for (let i = 0; i < 160; i++)
      data[161 * y + i + 1] = row[i] - (y % 2 ? prev[i] : (row[i - 4] ?? 0));
    prev = row;
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("tEXt", Buffer.from("comment\0secret-annotation")),
    chunk("IDAT", deflateSync(data)),
    chunk("IEND"),
  ]);
}
function placeScenes(root: string, home: string) {
  const before = join(root, "before UI.png");
  const after = join(home, "browser-" + capture + ".png");
  writeFileSync(before, scene(false));
  writeFileSync(after, scene(true));
  return { before, after };
}
function decodeWire(body: any) {
  const message = (body.input ?? body.messages)[0];
  const payloads: string[] =
    message.images ??
    message.content
      .slice(1)
      .map((part: any) => (part.image_url.url ?? part.image_url).split(",")[1]);
  return payloads.map((data) => {
    const bytes = Buffer.from(data, "base64");
    const rows = inflateSync(bytes.subarray(41, 41 + bytes.readUInt32BE(33)));
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    return {
      data,
      bytes,
      rows,
      width,
      height,
      rgb(x: number, y: number) {
        const start = y * (width * 3 + 1) + x * 3 + 1;
        return rows.subarray(start, start + 3).toString("hex");
      },
    };
  });
}
for (const protocol of ["responses", "chat-completions", "ollama"])
  test(
    "F094 F126 F185 F297 ordered cropped pair with a pixel-derived reply and one receipt " +
      protocol,
    async (t) => {
      const { c, b, s, db, p, root, home, approvals, requests } = await fixture(
        t,
        protocol,
        (body) =>
          decodeWire(body)
            .map((frame) => frame.rgb(7, 4))
            .join(" -> "),
      );
      placeScenes(root, home);
      // Either encoded image alone exceeds the text budget.
      c.save("test", {
        ...p,
        capabilities: { images: "yes", contextTokens: 2200 },
      });
      const inspect = await imageCommand(
        c,
        b,
        s,
        "--inspect " + compare,
        signal,
      );
      const preview = JSON.parse(inspect);
      assert.deepEqual(preview.difference, {
        changedPixels: 6,
        boundsInSelection: { x: 7, y: 4, width: 3, height: 2 },
      });
      assert.equal(preview.images.length, 2);
      for (const image of preview.images) {
        assert.equal(image.original, "40x24");
        assert.equal(image.dimensions, "32x18");
        assert.ok(image.thumbnail.length > 1 && image.thumbnail.length <= 8);
        assert.equal(image.thumbnail[0].length, 16);
      }
      assert.equal(approvals.length, 0);
      assert.equal(requests.length, 0);
      assert.deepEqual(db.charges(s.id), []);
      const question = "Which marker changed?";
      assert.equal(
        await imageCommand(c, b, s, compare + " " + question, signal),
        "1003c8 -> 0bb433",
      );
      assert.equal(approvals.length, 1);
      assert.ok(approvals[0].includes(inspect));
      assert.ok(
        approvals[0].includes(p.baseURL) && approvals[0].includes(p.model),
      );
      assert.equal(requests.length, 1);
      const { body, size } = requests[0];
      const messages = body.input ?? body.messages;
      assert.equal(messages.length, 1);
      const message = messages[0];
      assert.equal(
        protocol === "ollama" ? message.content : message.content[0].text,
        question,
      );
      if (protocol !== "ollama") {
        const kind = protocol === "responses" ? "input_image" : "image_url";
        assert.deepEqual(
          message.content.slice(1).map((part: any) => part.type),
          [kind, kind],
        );
      }
      assert.doesNotMatch(
        JSON.stringify(body),
        /before UI|screenshot:|sha256|changedPixels|thumbnail|tools/,
      );
      const frames = decodeWire(body);
      assert.equal(frames.length, 2);
      const [charge] = db.charges(s.id);
      assert.equal(db.charges(s.id).length, 1);
      assert.deepEqual(charge.actual, { input: 17, output: 3 });
      assert.equal(Reflect.get(charge, "cost"), 23);
      assert.equal(charge.estimate.input + charge.estimate.output, 2200);
      assert.equal(charge.meta.requestBytes, size);
      assert.equal(
        charge.meta.imageBytes,
        frames[0].bytes.length + frames[1].bytes.length,
      );
      assert.equal(db.usage(s.id).httpAttempts, 1);
      const logs = db.export(s.id) + JSON.stringify(charge);
      assert.doesNotMatch(
        logs,
        /Which marker|1003c8|before UI|screenshot:|secret-annotation|thumbnail/,
      );
      for (const [i, frame] of frames.entries()) {
        assert.equal(
          createHash("sha256").update(frame.bytes).digest("hex"),
          preview.images[i].sha256,
        );
        assert.ok(frame.data.length > charge.estimate.input);
        assert.ok(!frame.bytes.includes("secret-annotation"));
        assert.ok(
          !approvals[0].includes(frame.data) && !logs.includes(frame.data),
        );
        assert.equal(frame.width, 32);
        assert.equal(frame.height, 18);
        assert.equal(frame.rows.length, 18 * 97);
        for (let y = 0; y < 18; y++) {
          assert.equal(frame.rows[y * 97], 0);
          for (let x = 0; x < 32; x++) {
            const expected =
              x >= 1 && x < 5 && y >= 1 && y < 3
                ? "000000"
                : x === 10 && y === 8
                  ? "ffffff"
                  : Buffer.from(
                      pixel(x + 4, y + 3, i === 1).slice(0, 3),
                    ).toString("hex");
            assert.equal(frame.rgb(x, y), expected);
          }
        }
      }
    },
  );

test("F094 F126 F297 exact catalogue model, denial, recipient swap and second source replacement", async (t) => {
  const { c, b, s, p, db, root, home, requests, approvals } = await fixture(t);
  const { after } = placeScenes(root, home);
  const ask = () => imageCommand(c, b, s, compare + " layout?", signal);
  const visual = { ...p, model: "vendor/Visual-4:5b", capabilities: undefined };
  const adapter = createAdapter(visual);
  await adapter.listModels(signal);
  for (const model of [
    "vendor/visual-4:5b",
    "vendor/Visual-4:1b",
    "vendor/Visual-4",
  ]) {
    c.save("test", { ...visual, model });
    await assert.rejects(ask(), /unsupported/);
  }
  c.save("test", { ...p, model: "vendor/visual-4:5b" });
  await assert.rejects(ask(), /unsupported/);
  assert.equal(approvals.length, 0);
  c.save("test", visual);
  b.approve = async () => false;
  await assert.rejects(ask(), /declined/);
  b.approve = async () => {
    c.save("test", { ...visual, baseURL: p.baseURL + "/other" });
    return true;
  };
  await assert.rejects(ask(), /changed/);
  c.save("test", visual);
  b.approve = async () => {
    invalidateCatalog(visual);
    return true;
  };
  await assert.rejects(ask(), /changed/);
  await adapter.listModels(signal);
  b.approve = async () => {
    writeFileSync(after, scene(false));
    return true;
  };
  await assert.rejects(ask(), /changed/);
  assert.equal(requests.length, 0);
  assert.equal(db.charges(s.id).length, 0);
  placeScenes(root, home);
  b.approve = async () => true;
  const dispatch = db.assertDispatch.bind(db);
  db.assertDispatch = (session, key) => {
    dispatch(session, key);
    writeFileSync(after, scene(false));
  };
  await assert.rejects(ask(), /changed/);
  assert.equal(requests.length, 0);
  assert.equal(httpStats(db, s.id).withheld, 1);
  assert.equal(db.usage(s.id).pending, 0);
  db.assertDispatch = dispatch;
  placeScenes(root, home);
  await ask();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.model, visual.model);
});
test("F094 F297 paired upload suppresses echo, never retries a 429 and retains one hold for unknown usage", async (t) => {
  const { c, b, s, p, db, root, home, requests } = await fixture(
    t,
    "responses",
    (body) =>
      decodeWire(body)
        .map((frame) => frame.data)
        .join(" and "),
  );
  placeScenes(root, home);
  const ask = () => imageCommand(c, b, s, compare + " mark?", signal);
  assert.equal(await ask(), "[image] and [image]");
  c.save("test", { ...p, model: "limited" });
  await assert.rejects(ask(), /429/);
  c.save("test", { ...p, model: "unmetered" });
  assert.match(await ask(), /Usage unknown/);
  assert.equal(requests.length, 3);
  assert.equal(db.usage(s.id).pending, 1);
  assert.equal(db.usage(s.id).httpAttempts, 3);
  for (const { body } of requests) assert.equal(decodeWire(body).length, 2);
  const [, refused, uncertain] = db.charges(s.id);
  assert.deepEqual(refused.actual, { input: 0, output: 0 });
  assert.equal(uncertain.actual, null);
});
test("F185 local comparison requires read permission, rejects ambiguous rectangles and never falls back to full frames", async (t) => {
  const { c, b, s, root, home, db, requests, approvals } = await fixture(t);
  const { after } = placeScenes(root, home);
  const run = (arg: string) => imageCommand(c, b, s, arg, signal);
  const file = '"before UI.png"';
  writeFileSync(after, png());
  for (const arg of [
    "--crop -1,0,1,1 " + file + " question",
    "--crop 1,1,0,1 " + file + " question",
    "--crop 39,1,2,1 " + file + " question",
    "--crop 1,1,2,2 --mask 0,0,1,1 " + file + " question",
    "--crop 1,1,1,1 --crop 2,2,1,1 " + file + " question",
    "--mask 1,1,1,1 ".repeat(9) + file + " question",
    file + " --crop 1,1,2,2 question",
    file + " question --mask 1,1,2,2",
    "--compare " + file + " ../out.png question",
    "--inspect " + file + " question",
    compare + " question",
  ])
    await assert.rejects(run(arg));
  s.profile = "demo";
  b.permission = "custom";
  c.settings.custom = { read: "allow", network: "deny" };
  const mismatched = await run(
    "--inspect --compare " + file + " screenshot:" + capture,
  );
  assert.deepEqual(JSON.parse(mismatched).difference, {
    unavailable: "Different dimensions",
  });
  const equal = await run("--inspect --compare " + file + " " + file);
  assert.deepEqual(JSON.parse(equal).difference, {
    changedPixels: 0,
    boundsInSelection: null,
  });
  await assert.rejects(run(file + " question"), /policy/);
  c.settings.custom.read = "deny";
  await assert.rejects(run("--inspect " + file), /policy/);
  assert.equal(requests.length, 0);
  assert.equal(db.charges(s.id).length, 0);
  assert.equal(approvals.length, 0);
});

test(
  "F126 live isolated Chrome output reaches loopback visual input after a layout correction",
  { skip: !process.env.DOVETAIL_CHROME_MCP },
  async (t) => {
    const { c, b, s, home, requests, approvals } = await fixture(
      t,
      "responses",
      (body) =>
        decodeWire(body)
          .map((frame) => {
            const row = Array.from({ length: frame.width }, (_, x) =>
              frame.rgb(x, 30),
            );
            const first = row.indexOf("0000ff");
            return first === -1
              ? "marker absent"
              : "marker visible " + first + ".." + row.lastIndexOf("0000ff");
          })
          .join(" -> "),
    );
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
          "}i{display:block;position:absolute;top:20px;height:20px;width:20px;background:#00f;left:" +
          (fixed ? "320px" : "410px") +
          '}</style><main><i></i></main><input value="private-marker">',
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
    const captures: string[] = [];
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
      captures.push("screenshot:" + result.screenshotId);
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
    const pair = "--compare --crop 300,0,75,120 " + captures.join(" ");
    const report = await imageCommand(c, b, s, pair + " marker?", signal);
    assert.equal(report, "marker absent -> marker visible 20..39");
    assert.equal(requests.length, 3);
    assert.equal(approvals.length, 3);
    for (const id of captures) assert.ok(approvals[2].includes(id));
    const pairBody = requests[2].body;
    assert.doesNotMatch(
      JSON.stringify(pairBody),
      /private-marker|PRIVATE|screenshot:/,
    );
    assert.deepEqual(
      decodeWire(pairBody).map((f) => [f.width, f.height, f.rgb(0, 0)]),
      [
        [75, 120, "ff0000"],
        [75, 120, "00ff00"],
      ],
    );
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
