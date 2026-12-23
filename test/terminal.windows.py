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
        roots = db.execute("SELECT workspace FROM sessions").fetchall()
        # Independently derive the new project ID from the actual fixture root.
        probe = """const fs=require('node:fs'), crypto=require('node:crypto');
const root=fs.realpathSync.native(process.argv[1]);
const st=fs.lstatSync(root,{bigint:true});
const key=crypto.createHash('sha256').update([root,st.dev,st.ino,st.birthtimeNs].join('|')).digest('hex');
process.stdout.write('dt:project:'+key)"""
        key = subprocess.check_output([node, '-e', probe, root], text=True)
        assert roots == [(key,)], ascii(roots)
        prompts = [json.loads(row[0])['content'] for row in db.execute(
            "SELECT data FROM events WHERE type='message.user'")]
        assert len(prompts)==1 and prompts[0].startswith("/exit\nЛиния 2"), ascii(prompts)
    assert sample.read_bytes() == source


def conpty(tmp):
    home = tmp / 'state'
    env = dict(os.environ, DOVETAIL_HOME=str(home), TERM="xterm-256color")
    env.pop("NO_COLOR", None)
    args = [shell, "-NoProfile", "-Command", f"& '{node}' '{cli}' --profile demo --root .; exit $LASTEXITCODE"]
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
    # Mirror writes without replacing the real TTY or changing CLI input.
    # sendText queues bytes. A fixed delay cannot establish readiness.
    trace = tmp / 'tty-output.bin'
    observer = tmp / 'mirror.cjs'
    observer.write_text("""
const fs=require('node:fs')
const write=process.stdout.write
process.stdout.write=function(chunk,...rest){
  const accepted=Reflect.apply(write,this,[chunk,...rest])
  fs.appendFileSync(process.env.DT_TTY_TRACE,chunk)
  return accepted
}
""", encoding="utf-8")
    command = f"& '{node}' --require '{observer}' '{cli}' --profile demo --root .; $LASTEXITCODE | Set-Content -Encoding ASCII '{marker}'"
    options = dict(name="Dovetail test", cwd=str(root), shellPath=shell,
                   shellArgs=["-NoProfile", "-Command", command],
                   env=dict(DOVETAIL_HOME=str(home), DT_TTY_TRACE=str(trace), NO_COLOR=None, TERM="xterm-256color"))
    steps = [
        ([], "›"),
        (["/trust on", "\r"], "y/N"),
        (["y", "\r"], '"trusted": true'),
        (["@rocket"], "мой код.ts:1-1"),
        (["\t", "\r"], "const rocket"),
        ([paste, "\r"], '"next": "/usage"'),
        (["отмена"], "отмена"),
        (["\x03"], "›"),
        (["/rename " + name, "\r"], '"name": "' + name),
        (["/exit", "\r"], None),
    ]
    script = """
const {window}=require('vscode'), fs=require('node:fs')
const wait=ms=>new Promise(r=>setTimeout(r,ms))
exports.run=async function(){
  const terminal=window.createTerminal(options)
  terminal.show()
  await terminal.processId
  const trace=options.env.DT_TTY_TRACE
  const output=()=>fs.existsSync(trace)?fs.readFileSync(trace,"utf8"):""
  for(const [keys,needle] of steps){
    const from=output().length
    for(const key of keys){
      terminal.sendText(key,false)
      await wait(180)
    }
    const limit=Date.now()+15000
    while(!(needle?output().slice(from).includes(needle):fs.existsSync(marker))){
      if(Date.now()>limit || fs.existsSync(marker)){
        throw Error(JSON.stringify({needle,tail:output().slice(-800)}))
      }
      await wait(120)
    }
  }
}
"""
    test = ext / 'runner.js'
    test.write_text(f"const options={json.dumps(options)},steps={json.dumps(steps)},marker={json.dumps(str(marker))}\n"+script)
    args = [os.environ["VSCODE_EXE"],"--user-data-dir="+str(app),"--extensions-dir="+str(tmp / "plugins"),
            "--disable-extensions","--disable-telemetry","--skip-welcome","--skip-release-notes",
            "--extensionDevelopmentPath="+str(ext),"--extensionTestsPath="+str(test)]
    result = subprocess.run(args,cwd=tmp,capture_output=True,timeout=180,creationflags=subprocess.CREATE_NO_WINDOW)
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
