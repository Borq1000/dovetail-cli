import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { Mcp } from "../src/mcp/index.js";
import { Picture } from "../src/providers/png.js";

const chrome = { skip: !process.env.DOVETAIL_CHROME_MCP };
function assertConfigOnly(home: string) {
  assert.deepEqual(readdirSync(home).sort(), ["mcp.json", "mcp.json.sqlite"]);
  assert.equal(statSync(join(home, "mcp.json.sqlite")).size, 0);
}
const fields = [
  '<input value="PRIVATE">',
  '<input type="password" value="PRIVATE">',
  "<textarea>PRIVATE</textarea>",
  // The text box mask alone would leave this child's overflow visible.
  '<div contenteditable><div style="width:200px;background:red">PRIVATE</div></div>',
  "<select><option>PRIVATE</option></select>",
  '<div role="textbox">PRIVATE</div>',
  '<div role="combobox">PRIVATE</div>',
  '<div role="listbox">PRIVATE</div>',
  '<div role="searchbox">PRIVATE</div>',
  '<div role="spinbutton">PRIVATE</div>',
];

async function fixture(t: TestContext, onRequest?: () => void) {
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-screen-")));
  const home = join(tmp, "home");
  mkdirSync(home, { mode: 0o700 });
  const server = createServer((_, res) => {
    onRequest?.();
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><style>
      body {margin:0; background:#123456}
      main {width:64px; height:32px; background:#27ab48}
      body > :not(main) {display:block; padding:0; border:0; margin:0;
        width:120px; height:32px; background:#eebbaa; resize:none}
    </style><main></main>${fields.join("")}`);
  });
  await new Promise<void>((ok, fail) =>
    server.once("error", fail).listen(0, "127.0.0.1", ok),
  );
  const address = server.address();
  assert(address && typeof address !== "string");
  const browser = "http://127.0.0.1:" + address.port;
  const approvals: string[] = [];
  const consent: { decide: () => boolean | Promise<boolean> } = {
    decide: () => true,
  };
  const mcp = new Mcp(home, async (text) => {
    if (!text.includes("Export local screenshot")) return true;
    approvals.push(text);
    return consent.decide();
  });
  t.after(async () => {
    await mcp.close();
    server.closeAllConnections();
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  });
  const cmd = (text: string) => mcp.command(text, AbortSignal.timeout(60000));
  await cmd("add page " + JSON.stringify({ browser }));
  await cmd("connect page");
  const capture = async () => {
    const raw = await mcp.call(
      {
        id: "capture",
        name: "mcp_page__inspect",
        arguments: { width: 375, height: 384, screenshot: true },
      },
      AbortSignal.timeout(45000),
    );
    assert.doesNotMatch(raw, /PRIVATE|iVBOR/);
    const { screenshotId } = JSON.parse(raw);
    assert.match(screenshotId, /^[0-9a-f-]{36}$/);
    return screenshotId as string;
  };
  const save = (id: string) => cmd("screenshot page " + id);
  const path = (id: string) => join(home, "browser-" + id + ".png");
  return { tmp, home, approvals, consent, capture, save, path };
}

test(
  "F125 exported PNG matches viewport, control patches and masked fields",
  chrome,
  async (t) => {
    const f = await fixture(t);
    const id = await f.capture();
    assertConfigOnly(f.home);
    const path = await f.save(id);
    assert.equal(path, f.path(id));
    if (process.platform !== "win32")
      assert.equal(statSync(path).mode & 0o077, 0);
    const picture = Picture.decode({
      mimeType: "image/png",
      data: readFileSync(path).toString("base64"),
    });
    assert.equal(picture.width, 375);
    assert.equal(picture.height, 384);
    // Picture normalizes the decoded PNG to one RGB IDAT with unfiltered rows.
    const png = Buffer.from(picture.base64(), "base64");
    const rgb = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
    function patch(
      x: number,
      y: number,
      w: number,
      h: number,
      color: string,
      label: string,
    ) {
      const expected = Buffer.from(color.repeat(w), "hex");
      for (let row = y; row < y + h; row++) {
        const start = row * (picture.width * 3 + 1) + 1 + x * 3;
        assert(
          rgb.subarray(start, start + w * 3).equals(expected),
          label + " at y=" + row,
        );
      }
    }
    patch(0, 0, 64, 32, "27ab48", "control");
    patch(120, 0, 255, 384, "123456", "background");
    fields.forEach((field, i) =>
      patch(0, 32 * (i + 1), 120, 32, "ff00ff", field),
    );
  },
);

test(
  "F125 consent, substituted paths, stale and consumed IDs, exclusive writes",
  chrome,
  async (t) => {
    const f = await fixture(t);
    const stale = await f.capture();
    const id = await f.capture();
    const outside = join(f.tmp, "outside.png");
    for (const bad of [stale, "../outside.png", outside, id + " " + outside])
      await assert.rejects(f.save(bad));
    assert.equal(f.approvals.length, 0);
    f.consent.decide = () => false;
    await assert.rejects(f.save(id), /denied/);
    assert.equal(f.approvals.length, 1);
    assert(f.approvals[0].includes("browser-" + id + ".png"));
    assert.equal(existsSync(outside), false);
    assertConfigOnly(f.home);
    f.consent.decide = () => true;
    writeFileSync(outside, "keep");
    linkSync(outside, f.path(id));
    await assert.rejects(f.save(id), /EEXIST/);
    assert.equal(readFileSync(outside, "utf8"), "keep");
    renameSync(f.path(id), join(f.tmp, "collision"));
    const saved = await f.save(id);
    renameSync(saved, join(f.tmp, "export.png"));
    await assert.rejects(f.save(id), /No current screenshot/);
    assert.equal(existsSync(saved), false);
  },
);

test(
  "F125 a second capture during approval invalidates the first export",
  chrome,
  async (t) => {
    const f = await fixture(t);
    const first = await f.capture();
    let second = "";
    f.consent.decide = async () => {
      second = await f.capture();
      return true;
    };
    await assert.rejects(f.save(first), /No current screenshot/);
    assertConfigOnly(f.home);
    f.consent.decide = () => true;
    assert.equal(await f.save(second), f.path(second));
    assert.equal(f.approvals.length, 2);
  },
);

test(
  "F125 replacement home with identical MCP config during consent receives no PNG",
  chrome,
  async (t) => {
    const f = await fixture(t);
    const id = await f.capture();
    const original = join(f.tmp, "original");
    f.consent.decide = () => {
      renameSync(f.home, original);
      mkdirSync(f.home, { mode: 0o700 });
      copyFileSync(join(original, "mcp.json"), join(f.home, "mcp.json"));
      return true;
    };
    await assert.rejects(f.save(id), /changed/);
    assertConfigOnly(original);
    assert.deepEqual(readdirSync(f.home), ["mcp.json"]);
  },
);

test(
  "F125 browser deadline names only the failed phase and drops unfinished screenshots",
  chrome,
  async (t) => {
    const timeout = new AbortController();
    const f = await fixture(t, () =>
      timeout.abort(Error("PRIVATE cancellation reason")),
    );
    const original = AbortSignal.timeout.bind(AbortSignal);
    let replaced = false;
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      if (!replaced && ms === 30000) {
        replaced = true;
        return timeout.signal;
      }
      return original(ms);
    });
    await assert.rejects(f.capture(), {
      message:
        "Local browser inspection timed out during local app load. Check local app state before retrying.",
    });
    assert.equal(replaced, true);
    assert.equal(timeout.signal.aborted, true);
    assertConfigOnly(f.home);
  },
);
