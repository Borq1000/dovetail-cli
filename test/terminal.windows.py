"""A23. Requires a built CLI and pywinpty 3.1.2 on Windows. Set VSCODE_EXE for the isolated IDE pass."""
import json
from contextlib import closing
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile
import time
from winpty import PtyProcess

repo = Path(__file__).resolve().parents[1]
node = repo / 'node_modules/node/bin/node.exe'
if not node.exists():
    node = repo / 'node_modules/node/node_modules/node-win-x64/bin/node.exe'
if not node.exists():
    node = Path(shutil.which('node'))
cli = repo / 'dist/src/cli.js'
root = Path(os.getenv('DOVETAIL_PTY_ROOT', r'C:\Тест кода\пример'))
shell = shutil.which(os.getenv('DOVETAIL_PTY_SHELL', 'powershell.exe'))
sample = root / 'мой код.ts'
source = b'\xef\xbb\xbfconst rocket = 42;\r\n'
name = "проверка 漢字"
paste = "\x1b[200~/exit\r\nЛиния 2\x1b[201~"
assert shell and cli.exists()
assert all("'" not in str(path) for path in (node, cli, tempfile.gettempdir()))


def verify(home):
    with closing(sqlite3.connect(f"file:{home.as_posix()}/history.sqlite?mode=ro", uri=True)) as db:
        rows = db.execute("SELECT name FROM sessions").fetchall()
        assert rows == [(name,)], ascii(rows)
        prompts = [json.loads(row[0])['content'] for row in db.execute(
            "SELECT data FROM events WHERE type='message.user'")]
        assert len(prompts)==1 and prompts[0].startswith("/exit\nЛиния 2"), ascii(prompts)
    assert sample.read_bytes() == source


def conpty(tmp):
    home = tmp / 'state'
    env = dict(os.environ, DOVETAIL_HOME=str(home), TERM="xterm-256color")
    env.pop("NO_COLOR", None)
    args = [shell, "-NoProfile", "-Command", f"& '{node}' '{cli}' --profile demo; exit $LASTEXITCODE"]
    proc = PtyProcess.spawn(args, cwd=str(root), env=env, dimensions=(32, 96))
    proc.fileobj.settimeout(6)

    def wait(text):
        seen = ""
        try:
            while text not in seen:
                seen += proc.read(8192)
        except Exception as exc:
            raise TimeoutError(ascii((text, seen[-400:]))) from exc

    def send(text):
        proc.write(text)
        time.sleep(0.15)

    def enter(text):
        send(text)
        send('\r')

    try:
        wait("›")
        enter("/trust on")
        wait("y/N")
        enter("y")
        wait('"trusted": true')
        send("@rocket")
        wait("мой код.ts:1-1")
        send("\t")
        send("\r")
        wait("const rocket")
        send(paste)
        send("\r")
        wait('"next": "/usage"')
        send("отмена")
        wait("отмена")
        send("\x03")
        wait("›")
        enter("/rename " + name)
        wait('"name": "' + name)
        enter("/exit")
        for _ in range(50):
            if not proc.isalive():
                break
            time.sleep(.1)
        assert not proc.isalive(), "exit timeout"
    finally:
        proc.close(force=True)
    verify(home)
    print("ConPTY OK", shell, node)


def vscode(tmp):
    home = tmp / 'vscode-state'
    app = tmp / 'profile'
    ext = tmp / 'test-extension'
    ext.mkdir()
    (app / 'User').mkdir(parents=True)
    (app / 'User/settings.json').write_text(json.dumps({
        "telemetry.telemetryLevel": "off", "update.mode": "none",
        "extensions.autoCheckUpdates": False, "terminal.integrated.gpuAcceleration": "off",
        "workbench.startupEditor": "none"
    }))
    (ext / "package.json").write_text(json.dumps({
        "name":"dovetail-terminal-test","version":"0.0.1","publisher":"local",
        "engines":{"vscode":"^1.90.0"}
    }))
    marker = tmp / "exit.txt"
    command = f"& '{node}' '{cli}' --profile demo; $LASTEXITCODE | Set-Content -Encoding ASCII '{marker}'"
    options = dict(name="Dovetail test", cwd=str(root), shellPath=shell,
                   shellArgs=["-NoProfile", "-Command", command],
                   env=dict(DOVETAIL_HOME=str(home), NO_COLOR=None, TERM="xterm-256color"))
    keys = ["/trust on", "\r", "y", "\r", "@rocket", "\t", "\r", paste, "\r", "отмена", "\x03", "/rename " + name, "\r", "/exit", "\r"]
    script = """
const {window}=require('vscode'), fs=require('node:fs')
const wait=ms=>new Promise(r=>setTimeout(r,ms))
exports.run=async function(){
  const terminal=window.createTerminal(options)
  terminal.show()
  await terminal.processId
  for(let i=0;i<60;i++){
    if(fs.existsSync(options.env.DOVETAIL_HOME+"/history.sqlite"))break
    await wait(250)
  }
  await wait(1200)
  for(const key of keys){
    terminal.sendText(key,false)
    await wait(500)
  }
  for(let i=0;i<30;i++){
    if(fs.existsSync(marker))return
    await wait(250)
  }
  throw Error("terminal did not exit")
}
"""
    test = ext / 'runner.js'
    test.write_text(f"const options={json.dumps(options)},keys={json.dumps(keys)},marker={json.dumps(str(marker))}\n"+script)
    args = [os.environ["VSCODE_EXE"],"--user-data-dir="+str(app),"--extensions-dir="+str(tmp / "plugins"),
            "--disable-extensions","--disable-telemetry","--skip-welcome","--skip-release-notes",
            "--extensionDevelopmentPath="+str(ext),"--extensionTestsPath="+str(test)]
    result = subprocess.run(args,cwd=tmp,capture_output=True,timeout=75,creationflags=subprocess.CREATE_NO_WINDOW)
    assert marker.exists() and marker.read_text().strip()=="0" and result.returncode==0, repr((result.returncode,result.stdout[-800:],result.stderr[-800:]))
    verify(home)
    print("VS Code integrated terminal OK")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as temp:
        root.mkdir(exist_ok=False, parents=True)
        try:
            sample.write_bytes(source)
            conpty(Path(temp))
            if "VSCODE_EXE" in os.environ:
                vscode(Path(temp))
        finally:
            if sample.read_bytes() == source:
                sample.unlink()
            root.rmdir()
