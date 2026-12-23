const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { pathToFileURL } = require("node:url");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { controller } = require("../review.cjs");

async function fixture(t) {
  const base = fs.realpathSync.native(
    fs.mkdtempSync(path.join(tmpdir(), "dt-vscode-")),
  );
  t.after(() =>
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 4 }),
  );
  const root = path.join(base, "Тест код"),
    home = path.join(base, "state"),
    file = path.join(root, "sample.js");
  for (const dir of [root, home]) fs.mkdirSync(dir, { mode: 0o700 });
  const content = "const code=4;\n";
  fs.writeFileSync(file, content + "// NOT_SELECTED");
  const { Config } = await import(
    pathToFileURL(
      path.resolve(
        __dirname,
        "../node_modules/dovetail-code/dist/src/config.js",
      ),
    ).href
  );
  const config = new Config(home, root);
  config.trust(true);
  const selection = { start: 0, end: content.length, isEmpty: false };
  const document = {
    version: 1,
    isDirty: false,
    uri: { scheme: "file", fsPath: file },
    offsetAt: (x) => x,
    getText: () => content,
  };
  const editor = {
    document,
    selections: [selection],
    selection,
    revealRange(r) {
      this.revealed = r;
    },
  };
  const prompts = [],
    output = [];
  const vscode = {
    env: {},
    workspace: {
      isTrusted: true,
      getWorkspaceFolder: () => ({ uri: { scheme: "file", fsPath: root } }),
    },
    window: {
      activeTextEditor: editor,
      showTextDocument: async (doc) => {
        assert.equal(doc, document);
        return editor;
      },
      showWarningMessage: async (...a) => {
        prompts.push(a);
        return a[2];
      },
    },
  };
  const env = {
    ...process.env,
    DOVETAIL_HOME: home,
    DOVETAIL_VSCODE_NODE: fs.realpathSync.native(process.execPath),
    DOVETAIL_VSCODE_PROFILE: "demo",
  };
  const ui = controller(
    vscode,
    { appendLine: (x) => output.push(x), show() {} },
    env,
  );
  return {
    home,
    root,
    file,
    config,
    vscode,
    ui,
    env,
    document,
    prompts,
    output,
    content,
  };
}

test("F301 reject untrusted, remote, dirty, sensitive, altered and credential selections", async (t) => {
  const x = await fixture(t);
  x.vscode.workspace.isTrusted = false;
  await x.ui.start();
  x.vscode.workspace.isTrusted = true;
  x.vscode.env.remoteName = "ssh-remote";
  await x.ui.start();
  delete x.vscode.env.remoteName;
  x.document.isDirty = true;
  await x.ui.start();
  x.document.isDirty = false;
  x.vscode.window.activeTextEditor.selections.push({});
  await x.ui.start();
  x.vscode.window.activeTextEditor.selections.pop();
  x.vscode.window.activeTextEditor.selection.end = 16385;
  await x.ui.start();
  x.vscode.window.activeTextEditor.selection.end = x.content.length;
  x.document.uri.fsPath = path.join(x.root, ".env");
  fs.writeFileSync(x.document.uri.fsPath, x.content);
  await x.ui.start();
  x.document.uri.fsPath = x.file;
  fs.writeFileSync(x.file, "changed");
  await x.ui.start();
  const secret = "token=abcdefg";
  fs.writeFileSync(x.file, secret);
  x.document.getText = () => secret;
  x.vscode.window.activeTextEditor.selection.end = secret.length;
  await x.ui.start();
  x.document.getText = () => "abcdefg";
  x.vscode.window.activeTextEditor.selection.start = 6;
  await x.ui.start();
  assert.equal(x.prompts.length, 0);
  assert.doesNotMatch(x.output.join(" "), /abcdefg/);
});
test("F301 real demo through standalone SDK, no project mutation", async (t) => {
  const x = await fixture(t);
  const before = fs.readFileSync(x.file);
  await x.ui.start();
  assert.equal(x.prompts.length, 1, JSON.stringify(x.output));
  assert.match(x.output.join(" "), /Демо без модели/);
  assert.deepEqual(fs.readFileSync(x.file), before);
  assert.deepEqual(fs.readdirSync(x.root), ["sample.js"]);
});

test("F301 scoped review over loopback, user rejection, stale selection and cancellation", async (t) => {
  const x = await fixture(t);
  const packets = [];
  let hold = false;
  let sent;
  const started = new Promise((resolve) => {
    sent = resolve;
  });
  const app = createServer((req, res) => {
    let body = "";
    req.on("data", (b) => (body += b));
    req.on("end", () => {
      packets.push(body);
      if (hold) {
        sent();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: "Review result" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 10 },
        }),
      );
    });
  });
  t.after(() => {
    app.closeAllConnections();
    app.close();
  });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  const baseURL = "http://127.0.0.1:" + app.address().port + "/v1";
  const meta = { baseURL, protocol: "chat-completions", model: "review-local" };
  x.config.save("fixture", {
    ...meta,
    provider: "custom",
    capabilities: {
      streaming: "no",
      tools: "no",
      maxOutputTokens: 128,
      contextTokens: 32768,
    },
    tariff: {
      currency: "USD",
      input: 1,
      output: 1,
      source: "offline contract",
      version: "1",
      ceiling: {
        ...meta,
        maxRequestMicros: 10000,
        expiresAt: new Date(Date.now() + 90000).toISOString(),
      },
    },
  });
  x.env.DOVETAIL_VSCODE_PROFILE = "fixture";
  x.env.DOVETAIL_VSCODE_MAX_MICROS = "10000";
  x.vscode.window.showWarningMessage = async () => undefined;
  await x.ui.start();
  x.vscode.window.showWarningMessage = async (...a) => {
    x.document.version++;
    return a[2];
  };
  await x.ui.start();
  x.vscode.window.showWarningMessage = async (...a) => {
    x.config.trust(false);
    x.config.trust(true);
    return a[2];
  };
  await x.ui.start();
  assert.equal(packets.length, 0);
  x.vscode.window.showWarningMessage = async (...a) => {
    assert.match(a[1].detail, /review-local/);
    return a[2];
  };
  await x.ui.start();
  assert.equal(packets.length, 1, x.output.join(" "));
  assert.match(packets[0], /const code=4/);
  assert.doesNotMatch(packets[0], /NOT_SELECTED/);
  assert.match(x.output.join(" "), /Review result/);
  const editor = x.vscode.window.activeTextEditor;
  const reviewed = editor.selection;
  editor.selection = { start: 1, end: 3, isEmpty: false };
  await x.ui.reveal();
  assert.equal(editor.selection, reviewed);
  assert.equal(editor.revealed, reviewed);
  x.ui.invalidate(x.document);
  editor.revealed = undefined;
  await x.ui.reveal();
  assert.equal(editor.revealed, undefined);
  assert.match(x.output.at(-1), /нет актуального/i);
  hold = true;
  const running = x.ui.start();
  await Promise.race([
    started,
    running.then(() => {
      throw Error("no request");
    }),
  ]);
  x.ui.invalidate(x.document);
  await running;
  assert.equal(packets.length, 2);
  assert.match(x.output.at(-1), /отменено/i);
  const retry = x.ui.start();
  x.ui.stop();
  await retry;
  assert.equal(packets.length, 2);
  assert.match(x.output.at(-1), /отменено/i);
});
