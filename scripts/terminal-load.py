"""N11 real ConPTY test. Run after npm run build on Windows with pywinpty."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from winpty import PtyProcess

repo = Path(__file__).resolve().parents[1]
node = repo / "node_modules/node/bin/node.exe"
fixture = repo / "scripts/terminal-load.mjs"
shell = shutil.which(os.getenv("DOVETAIL_PTY_SHELL", "powershell.exe"))
assert shell and node.is_file() and "'" not in str(repo)
keys = "ЙЦУКЕНГШЩЗХЪФЫВАПРОЛ"
f6 = "\x1b[17~"


def exercise(folder, send, wait, resize):
    wait("›")
    send("load")
    send("\r")
    wait("READY_N11")
    send(f6)
    wait("Team 3/3")
    send("\x1b[B")
    send("\r")
    wait("alpha ›")
    send("\x1b[200~Привет\r\nстрока\x1b[201~")
    wait("строка")
    send("\t")
    send("\t")
    wait("diff")
    send("\r")
    wait("PIN_0!")
    send("\x1b[6~")
    wait("PIN_6!")
    (folder / "begin").touch()
    wait("Allow edit?")
    send("n")
    send("\r")
    wait("E_750!")
    wait("PIN_6!")
    if resize:
        for width in [60, 70, 71, 80, 120, 160]:
            resize(32, width)
            # ConPTY coalesces rapid resize requests while stdout is blocked.
            for _ in range(500):
                if (folder / ("anchor-" + str(width))).exists():
                    break
                time.sleep(.02)
            else:
                raise TimeoutError("no scrolled diff at width " + str(width))
            wait("PIN_6!")
    send("\x1b[F")
    send("\r")
    wait("LATEST_DIFF")
    send(f6)
    wait("строка")
    samples = []
    for key in keys:
        start = time.perf_counter()
        send(key, pause=False)
        wait(key)
        samples.append((time.perf_counter()-start)*1000)
        time.sleep(.08)
    send("\r")
    (folder / "done").touch()
    for _ in range(1350):
        if (folder / "error.txt").exists():
            raise RuntimeError((folder / "error.txt").read_text(encoding="utf-8"))
        if (folder / "result.json").exists():
            wait("E_5999!", 4)
            report = json.loads((folder / "result.json").read_text())
            if resize:
                assert {60, 70, 71, 80, 120, 160}.issubset(report["anchoredWidths"]), report
            return dict(report,
                        shell=Path(shell).name, keys=len(samples),
                        p95ms=round(sorted(samples)[18], 2), maxMs=round(max(samples), 2))
        time.sleep(.1)
    raise TimeoutError("missing fixture report")


def run(folder):
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR")
           if k in os.environ}
    env.update(TEMP=str(folder), TMP=str(folder), DOVETAIL_HOME=str(folder / "state"), DOVETAIL_LOAD_TEST="1",
               TERM="xterm-256color")
    if "--memory" in sys.argv:
        env["DOVETAIL_LOAD_MEMORY"] = "1"
    proc = PtyProcess.spawn([shell, "-NoProfile", "-Command",
                             f"& '{node}' '{fixture}'; exit $LASTEXITCODE"],
                            cwd=str(folder), env=env, dimensions=(32, 112))
    condition = threading.Condition()
    output = ""

    def receive():
        nonlocal output
        try:
            while True:
                data = proc.read(65536)
                if not data:
                    return
                with condition:
                    output = output[-65536:] + data
                    condition.notify()
        except (EOFError, OSError):
            pass

    def send(text, pause=True):
        proc.write(text)
        if pause:
            time.sleep(.15)

    def wait(value, timeout=14):
        nonlocal output
        with condition:
            if not condition.wait_for(lambda: value in output, timeout):
                raise TimeoutError(ascii((value, output[-600:])))
            output = output[output.index(value)+len(value):]

    reader = threading.Thread(target=receive, daemon=True)
    reader.start()
    try:
        return exercise(folder, send, wait, proc.setwinsize)
    finally:
        proc.close(force=True)
        reader.join(timeout=3)


def vscode(folder):
    profile, ext = folder / "profile", folder / "extension"
    (profile / "User").mkdir(parents=True)
    ext.mkdir()
    (profile / "User/settings.json").write_text(json.dumps({
        "telemetry.telemetryLevel": "off", "update.mode": "none",
        "extensions.autoCheckUpdates": False, "terminal.integrated.gpuAcceleration": "off",
        "workbench.startupEditor": "none"
    }))
    (ext / "package.json").write_text(json.dumps({
        "name": "dovetail-load", "version": "0.0.1", "publisher": "local",
        "engines": {"vscode": "^1.90.0"}
    }))
    trace = folder / "tty.bin"
    observer = folder / "mirror.cjs"
    observer.write_text("""
const fs = require("node:fs");
const write = process.stdout.write;
process.stdout.write = function(chunk, ...rest) {
  const result = Reflect.apply(write, this, [chunk, ...rest]);
  fs.appendFileSync(process.env.DT_TTY_TRACE, chunk);
  return result;
};
""")
    assert "'" not in str(folder)
    command = f"& '{node}' --require '{observer}' '{fixture}'; exit $LASTEXITCODE"
    options = dict(name="Dovetail load", cwd=str(folder), shellPath=shell,
                   shellArgs=["-NoProfile", "-Command", command],
                   env=dict(DT_TTY_TRACE=str(trace), NO_COLOR=None, TERM="xterm-256color",
                            DOVETAIL_LOAD_TEST="1", DOVETAIL_LOAD_MEMORY="1" if "--memory" in sys.argv else None))
    test = ext / "runner.js"
    test.write_text(f"const options={json.dumps(options)};\n"+"""
const {window}=require("vscode"), fs=require("node:fs"), path=require("node:path");
const file = name=>path.join(options.cwd,name);
exports.run=async function(){
  const terminal=window.createTerminal(options);
  terminal.show();
  await terminal.processId;
  const limit=Date.now()+180000;
  let index=0;
  try {
    while(!fs.existsSync(file("stop"))){
      if(Date.now()>limit) throw Error("terminal test timeout");
      const key=file("key"+index);
      if (fs.existsSync(key)) {
        terminal.sendText(fs.readFileSync(key,"utf8"),false);
        index++;
      }
      await new Promise(resolve=>setTimeout(resolve,5));
    }
  } finally { terminal.dispose(); }
};
""")
    args = [os.environ["VSCODE_EXE"], "--user-data-dir="+str(profile),
            "--extensions-dir="+str(folder / "plugins"), "--disable-extensions",
            "--disable-telemetry", "--skip-welcome", "--skip-release-notes",
            "--extensionDevelopmentPath="+str(ext), "--extensionTestsPath="+str(test)]
    index = offset = 0
    with subprocess.Popen(args, cwd=folder, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                          creationflags=subprocess.CREATE_NO_WINDOW) as proc:
        def send(text, pause=True):
            nonlocal index
            tmp = folder / "pending"
            tmp.write_bytes(text.encode())
            tmp.rename(folder / ("key" + str(index)))
            index += 1
            if pause:
                time.sleep(.15)

        def wait(value, timeout=30):
            nonlocal offset
            limit = time.monotonic() + timeout
            needle = value.encode()
            tail = b""
            while time.monotonic() < limit and proc.poll() is None:
                if trace.exists():
                    with trace.open("rb") as stream:
                        stream.seek(offset)
                        data = stream.read()
                    if needle in data:
                        offset += data.index(needle) + len(needle)
                        return
                    offset += max(0, len(data)-len(needle))
                    if data:
                        tail = (tail+data)[-500:]
                time.sleep(.005)
            raise TimeoutError(ascii((value, tail.decode(errors="replace"))))

        try:
            result = exercise(folder, send, wait, None)
            result["host"] = "VS Code extension sendText + stdout mirror"
        finally:
            (folder / "stop").touch()
        assert proc.wait(timeout=45) == 0
        return result


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as temp:
        (Path(temp) / "project").mkdir()
        result = (vscode if "--vscode" in sys.argv else run)(Path(temp))
        print(json.dumps(result))
        assert result["p95ms"] <= 50, "input latency exceeded 50 ms"
        assert result["durationMs"] <= 61000, "event stream missed 100/s cadence by over one second"
