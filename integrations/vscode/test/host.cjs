// Loaded only by the isolated VS Code extension test runner.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");
const { controller } = require("../review.cjs");
exports.run = async function () {
  const ext = vscode.extensions.getExtension(
    "dovetail-local.dovetail-selection-review",
  );
  assert.ok(ext);
  await ext.activate();
  assert.ok(
    (await vscode.commands.getCommands(true)).includes(
      "dovetail.reviewSelection",
    ),
  );
  const trusted = vscode.workspace.isTrusted;
  const file = path.join(
    vscode.workspace.workspaceFolders[0].uri.fsPath,
    "example.ts",
  );
  const doc = await vscode.workspace.openTextDocument(file);
  const editor = await vscode.window.showTextDocument(doc);
  const before = fs.readFileSync(file);
  await vscode.commands.executeCommand("dovetail.reviewSelection"); // No selection, must reject.
  editor.selection = new vscode.Selection(0, 0, 0, 15);
  const channel = vscode.window.createOutputChannel("Dovetail Test");
  const lines = [];
  let approved = 0;
  const fixture = {
    workspace: vscode.workspace,
    env: vscode.env,
    window: {
      get activeTextEditor() {
        return vscode.window.activeTextEditor;
      },
      async showWarningMessage(text, opts, action) {
        assert.equal(opts.modal, true);
        assert.match(opts.detail, /demo/);
        approved++;
        return action;
      },
    },
  };
  try {
    await controller(fixture, {
      show: () => channel.show(true),
      appendLine: (s) => {
        lines.push(s);
        channel.appendLine(s);
      },
    }).start();
    if (trusted) {
      assert.equal(approved, 1, JSON.stringify(lines));
      assert.match(lines.join(" "), /Демо без модели/);
    } else {
      assert.equal(approved, 0, JSON.stringify(lines));
      assert.match(lines.join(" "), /доверенный проект/);
      assert.equal(
        fs.existsSync(path.join(process.env.DOVETAIL_HOME, "history.sqlite")),
        false,
      );
    }
    assert.deepEqual(fs.readFileSync(file), before);
    fs.writeFileSync(
      process.env.DOVETAIL_TEST_MARKER,
      JSON.stringify({
        version: vscode.version,
        activated: ext.isActive,
        trusted,
        selection: doc.getText(editor.selection),
        approved,
      }),
    );
  } finally {
    channel.dispose();
  }
};
