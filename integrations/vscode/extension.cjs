const vscode = require("vscode");
const { controller } = require("./review.cjs");
let review,
  starting = false;
exports.activate = (context) => {
  const output = vscode.window.createOutputChannel("Dovetail Code");
  review = controller(vscode, output);
  const command = (name, fn) =>
    vscode.commands.registerCommand("dovetail." + name, fn);
  context.subscriptions.push(
    output,
    command("reviewSelection", async () => {
      if (starting || review.active) return;
      starting = true;
      try {
        await vscode.commands.executeCommand(
          "setContext",
          "dovetail.reviewing",
          true,
        );
        await review.start();
      } finally {
        try {
          await vscode.commands.executeCommand(
            "setContext",
            "dovetail.reviewing",
            false,
          );
        } finally {
          starting = false;
        }
      }
    }),
    command("stopReview", () => review.stop()),
    command("showReviewedSelection", () => review.reveal()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => review.invalidate()),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length) review.invalidate(e.document);
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => review.invalidate(doc)),
    { dispose: () => review.stop() },
  );
};
exports.deactivate = () => review?.stop();
