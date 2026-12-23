const { fork } = require("node:child_process");
const { join, basename, isAbsolute } = require("node:path");
const { realpathSync } = require("node:fs");
function requireSafe(value) {
  if (!value) throw Error("Unavailable");
}
function selected(v) {
  const editor = v.window.activeTextEditor;
  requireSafe(
    v.workspace.isTrusted &&
      !v.env.remoteName &&
      editor &&
      editor.selections.length === 1,
  );
  const { selection, document } = editor;
  const folder = v.workspace.getWorkspaceFolder(document.uri);
  requireSafe(
    folder?.uri.scheme === "file" &&
      document.uri.scheme === "file" &&
      !selection.isEmpty &&
      !document.isDirty,
  );
  const start = document.offsetAt(selection.start),
    end = document.offsetAt(selection.end);
  requireSafe(end > start && end - start <= 16384);
  const text = document.getText(selection);
  requireSafe(text.trim() && Buffer.byteLength(text) <= 16384);
  return {
    root: folder.uri.fsPath,
    file: document.uri.fsPath,
    version: document.version,
    start,
    end,
    text,
  };
}
function launch(env) {
  const node = env.DOVETAIL_VSCODE_NODE,
    home = env.DOVETAIL_HOME;
  requireSafe(
    node &&
      home &&
      isAbsolute(node) &&
      isAbsolute(home) &&
      /^node(?:\.exe)?$/i.test(basename(node)) &&
      realpathSync.native(node) === node,
  );
  const childEnv = {};
  for (const k of [
    "PATH",
    "SystemRoot",
    "USERPROFILE",
    "HOME",
    "TMP",
    "TEMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "APPDATA",
    "LOCALAPPDATA",
    "PATHEXT",
    "ProgramFiles",
    "DOVETAIL_HOME",
    "DOVETAIL_VSCODE_PROFILE",
    "DOVETAIL_VSCODE_MAX_MICROS",
  ])
    if (env[k]) childEnv[k] = env[k];
  return fork(join(__dirname, "worker.mjs"), [], {
    cwd: __dirname,
    execPath: node,
    execArgv: [],
    env: childEnv,
    windowsHide: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
}
function controller(v, output, env = process.env) {
  let current, previous;
  function invalidate(document) {
    if (!document || document === current?.source.document) stop();
    if (!document || document === previous?.document) previous = undefined;
  }
  async function reveal() {
    const anchor = previous;
    function valid() {
      return (
        anchor &&
        previous === anchor &&
        !anchor.document.isClosed &&
        !anchor.document.isDirty &&
        anchor.document.version === anchor.version &&
        v.workspace.isTrusted &&
        !v.env.remoteName &&
        v.workspace.getWorkspaceFolder(anchor.document.uri)?.uri.fsPath ===
          anchor.root
      );
    }
    try {
      requireSafe(valid());
      const editor = await v.window.showTextDocument(anchor.document);
      requireSafe(valid() && editor.document === anchor.document);
      editor.selection = anchor.selection;
      editor.revealRange(anchor.selection);
    } catch {
      output.show(true);
      output.appendLine(
        "Нет актуального результата ревью для этого документа.",
      );
    }
  }
  function stop() {
    const job = current;
    if (!job || job.cancelled) return;
    job.cancelled = true;
    job.grace = setTimeout(() => {
      if (job.child.exitCode === null && job.child.signalCode === null)
        job.child.kill();
    }, 8000);
    if (job.child.connected) job.child.send({ kind: "stop" }, () => {});
  }
  async function start() {
    if (current) return;
    try {
      const snapshot = selected(v);
      const { document, selection } = v.window.activeTextEditor;
      const source = {
        document,
        selection,
        root: snapshot.root,
        version: snapshot.version,
      };
      previous = undefined;
      const child = launch(env);
      const job = (current = {
        child,
        source,
        cancelled: false,
        grace: undefined,
      });
      output.show(true);
      output.appendLine("Dovetail • Проверка выделения");
      await new Promise((resolve) => {
        let approved = false,
          done = false;
        const timeout = setTimeout(stop, 180000);
        const finish = (message) => {
          if (done) return;
          done = true;
          clearTimeout(timeout);
          clearTimeout(job.grace);
          if (child.connected) child.disconnect();
          output.appendLine(job.cancelled ? "Ревью отменено." : message);
          resolve();
        };
        const fail = () =>
          finish("Отказ. Проверьте SDK, путь, доверие, секреты и профиль.");
        child.once("error", fail);
        child.once("close", fail);
        child.on("message", async (m) => {
          try {
            if (done || job.cancelled) return;
            if (m.kind === "ready" && !approved) {
              const action = "Проверить";
              const choice = await v.window.showWarningMessage(
                "Проверить выделение только для чтения?",
                {
                  modal: true,
                  detail: [
                    m.recipient,
                    "Проект: " + snapshot.root,
                    "Файл: " + snapshot.file,
                    "Включено " +
                      Buffer.byteLength(snapshot.text) +
                      " байт. Текст сохранится в локальной истории Dovetail.",
                    "Не передавайте секреты. Локальный сервер может пересылать запросы.",
                  ].join("\n"),
                },
                action,
              );
              if (done || job.cancelled) return;
              if (
                choice !== action ||
                JSON.stringify(selected(v)) !== JSON.stringify(snapshot)
              ) {
                stop();
                return;
              }
              approved = true;
              child.send({ kind: "approve" }, (e) => {
                if (e) fail();
              });
            } else if (m.kind === "progress" && approved)
              output.appendLine("  " + m.state);
            else if (m.kind === "result" && approved) {
              if (
                source.document.isClosed ||
                source.document.version !== source.version ||
                !v.workspace.isTrusted
              ) {
                stop();
                fail();
                return;
              }
              if (m.code === 0) previous = source;
              finish(
                "CLI " +
                  m.status +
                  " (" +
                  m.code +
                  ")" +
                  (m.answer ? "\n" + m.answer : ""),
              );
            } else fail();
          } catch {
            stop();
            fail();
          }
        });
        child.send({ kind: "prepare", snapshot }, (e) => {
          if (e) fail();
        });
      });
    } catch {
      output.show(true);
      output.appendLine(
        "Нужны локальный доверенный проект, одно сохранённое выделение до 16 КиБ, DOVETAIL_HOME и DOVETAIL_VSCODE_NODE.",
      );
    } finally {
      current = undefined;
    }
  }
  return {
    get active() {
      return !!current;
    },
    start,
    stop,
    reveal,
    invalidate,
  };
}
module.exports = { controller };
