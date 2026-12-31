"""Exercise setup in an actual Windows terminal with no live credentials."""
from contextlib import ExitStack
from pathlib import Path
import os
import tempfile
import time
import json
from a16_conpty import Terminal, NODE, CLI

def check(tmp, stack):
    root, home = tmp / "project", tmp / "state"
    root.mkdir()
    env = {k: os.environ[k] for k in ("PATH","SystemRoot","COMSPEC","PATHEXT","WINDIR","USERPROFILE","LOCALAPPDATA") if k in os.environ}
    env.update(TEMP=str(tmp), TMP=str(tmp), DOVETAIL_HOME=str(home))
    term = Terminal([NODE,CLI,"setup","openai","--plain"],root,env)
    stack.callback(term.proc.close,force=True)
    term.expect("Model ID")
    term.send("fixture-model","API key (hidden")
    secret = "demo" + os.urandom(18).hex()
    term.proc.write(secret)
    time.sleep(.25)
    term.proc.write("\r")
    preview = term.expect("[y/N]")
    assert secret not in preview
    prompt = term.send("y","[y/N]")
    assert "DPAPI" in prompt and secret not in prompt
    output = term.send("y","Encrypted key saved")
    assert secret not in output
    term.expect()
    term.finish()
    profile = json.loads((home / "profiles.json").read_text(encoding="utf-8"))
    assert profile["defaultProfile"] == "openai"
    assert profile["profiles"]["openai"]["model"] == "fixture-model"
    assert all(secret.encode() not in path.read_bytes() for path in home.rglob("*") if path.is_file())
    again = Terminal([NODE,CLI,"--plain"],root,env)
    stack.callback(again.proc.close,force=True)
    again.expect("key configured")
    again.expect()
    again.finish()

if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp, ExitStack() as stack:
        check(Path(temp),stack)
    print("PASS private key prompt, encrypted storage and automatic unlock")
