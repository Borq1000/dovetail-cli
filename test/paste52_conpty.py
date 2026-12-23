"""F278/F279. Actual Windows ConPTY, synthetic input, offline CLI and disposable SQLite."""
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time

from a16_conpty import CLI, NODE, Terminal


def check(temp):
    root, home = temp / "тест 漢", temp / "state"
    root.mkdir()
    home.mkdir()
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "WINDIR", "PATHEXT")
           if k in os.environ}
    env.update(DOVETAIL_HOME=str(home), TEMP=str(temp), TMP=str(temp),
               HOME=str(temp), USERPROFILE=str(temp), TERM="xterm-256color")
    (home / "settings.json").write_text(json.dumps({
        "lang": "en", "bindings": {"ctrl+i": "right", "tab": "left", "ctrl+g": "alt+enter"}
    }), encoding="utf-8")
    subprocess.run([NODE, CLI, "trust", "--root", "."], cwd=root, env=env, check=True,
                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)

    def messages():
        uri = (home / "history.sqlite").as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True)) as db:
            return [json.loads(data)["content"] for data, in db.execute(
                "SELECT data FROM events WHERE type='message.user' ORDER BY seq")]

    body = "/exit\n" + "const x=1;\n" * 24000 + "конец"
    assert len(body.encode()) == 264016
    term = Terminal([NODE, CLI, "--profile", "demo", "--mode", "ask"], root, env)
    write = term.proc.write
    try:
        term.expect("Key conflict · tab")
        term.expect()
        write("\x1b[200~/exit\r\nunfinished")
        time.sleep(.15)
        write("\x03")
        term.expect("Paste cancelled")
        write("\x1b[20")
        time.sleep(.15)
        started = time.monotonic()
        write("0~")
        for i in range(0, len(body), 4096):
            write(body[i:i+4096])
        write("\x1b[20")
        time.sleep(.15)
        write("1~")
        output = term.expect("264016 B · 24002 lines · ~264016 tokens")
        elapsed = time.monotonic() - started
        assert "const x=1;" not in output
        assert messages() == []
        write("\x0f")
        term.expect("конец")
        write("\x0f")
        term.expect("264016 B")
        assert messages() == []
        write("\r")
        output = term.expect('"next": "/usage"')
        assert "const x=1;" not in output
        assert messages() == [body]
        write("ёж漢")
        term.expect("ёж漢")
        write("\x07")
        term.expect("↵")
        write("е\u0301👩‍💻")
        term.expect("💻")
        write("\x1b[A")
        term.expect("264016 B")
        write("\x1b[B")
        term.expect("💻")
        write("\x7f")
        time.sleep(.12)
        write("CHECK52")
        term.expect("CHECK52")
        write("\r")
        term.expect('"next": "/usage"')
        term.finish()
        assert messages() == [body, "ёж漢\nе\u0301CHECK52"]
        print(f"PASS ConPTY: {elapsed:.3f}s including split-marker delay, "
              f"264016 bytes sha256={hashlib.sha256(body.encode()).hexdigest()}, Unicode recall")
    finally:
        term.proc.close(force=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="dt paste52 ") as tmp:
        check(Path(tmp))
