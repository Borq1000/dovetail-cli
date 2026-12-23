"""F280 symbol and file completion. Build first, then run with pywinpty, Git and Windows ConPTY."""

from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading

from a16_conpty import CLI, NODE, Terminal


def check(temp, stack):
    root, home = temp / "project", temp / "state"
    root.mkdir()
    home.mkdir()
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR")
           if k in os.environ}
    env.update(TEMP=str(temp), TMP=str(temp), DOVETAIL_HOME=str(home),
               TERM="xterm-256color", GIT_CONFIG_GLOBAL="NUL", GIT_CONFIG_NOSYSTEM="1")
    subprocess.run(["git", "init", "-q", "--template="], cwd=root, env=env, check=True)
    packets = []

    class Fixture(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            packets.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            answer = {"role": "assistant", "content": f"ACK_{len(packets)}"}
            body = json.dumps({
                "choices": [{"message": answer, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 200, "completion_tokens": 4}
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = stack.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Fixture))
    threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
    stack.callback(server.shutdown)
    profile = {
        "provider": "custom", "model": "fixture", "protocol": "chat-completions",
        "baseURL": f"http://127.0.0.1:{server.server_port}/v1",
        "capabilities": {"tools": "no", "streaming": "no", "contextTokens": 65536,
                         "maxOutputTokens": 4096},
    }

    def put(path, text):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    put(home / "profiles.json", json.dumps({
        "version": 1, "defaultProfile": "local", "profiles": {"local": profile}
    }))
    put(root / "alpha file.ts", "// OMIT_A\nexport function chooseNode(){return 11}\n")
    put(root / "bravo file.ts", "// OMIT_B\n// SECOND\nexport function chooseNode(){return 22}\n")
    put(root / "план дня.txt", "READ_ONCE\n")
    put(root / ".env", "OMIT_C\n")
    term = Terminal([NODE, CLI, "--mode", "ask"], root, env)
    stack.callback(term.proc.close, force=True)
    term.expect()
    term.send("/trust on", "y/N")
    term.send("y", '"trusted": true')
    term.expect()

    # Tab inserts the path and one-based source line. No Enter and no HTTP yet.
    term.proc.write("Explain @#chooseNode")
    menu = term.expect("bravo file.ts:3-3")
    assert "alpha file.ts:2-2" in menu, menu
    term.proc.write("\x1b[B")
    term.proc.write("\t")
    term.expect('Explain @"bravo file.ts:3-3"')
    assert not packets
    term.proc.write("\r")
    preview = term.expect("y/N")
    assert "return 22" in preview and "OMIT" not in preview and not packets, preview
    term.send("y", "workspace все разрешённые данные")
    assert not packets
    term.send("y", "ACK_1")
    term.expect()
    wire = json.dumps(packets[0]["messages"], ensure_ascii=False)
    assert "return 22" in wire and "return 11" not in wire and "OMIT_" not in wire, wire

    term.proc.write("Check @план")
    term.expect("план дня.txt")
    term.proc.write("\t")
    term.expect('Check @"план дня.txt"')
    term.proc.write("\r")
    assert "READ_ONCE" in term.expect("y/N")
    put(root / "план дня.txt", "CHANGED_DURING_CONFIRMATION")
    term.send("y", "Attachment changed")
    term.expect()
    term.send('Explain @".env"', "Invalid @ attachment")
    term.expect()
    term.proc.write("Again @#chooseNode")
    term.expect("bravo file.ts:3-3")
    term.proc.write("\t")
    term.expect('Again @"alpha file.ts:2-2"')
    put(root / "alpha file.ts", "// OMIT_A\n// moved\nexport function chooseNode(){return 33}\n")
    term.proc.write("\r")
    term.expect("Stale symbol selection")
    term.expect()
    term.send("/drop", "[]")
    term.expect()
    term.send("No attachment", "workspace все разрешённые данные")
    term.send("y", "ACK_2")
    term.expect()
    assert len(packets) == 2
    assert "CHANGED_DURING_CONFIRMATION" not in str(packets) and "READ_ONCE" not in str(packets)
    for n, body in enumerate(('@план дня.txt', 'Quote @"план дня.txt"', '/exit @"план дня.txt"'), 3):
        term.proc.write("\x1b[200~" + body + "\x1b[201~\r")
        preview = term.expect("workspace все разрешённые данные")
        assert "CHANGED_DURING_CONFIRMATION" not in preview
        term.send("y", f"ACK_{n}")
        term.expect()
        assert len(packets) == n and body in packets[-1]["messages"][-1]["content"]
    assert "CHANGED_DURING_CONFIRMATION" not in str(packets)
    term.finish()
    print("PASS F280 ConPTY symbol disambiguation, ranged preview, changed and denied files, literal pasted references, 5 HTTP requests")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    with tempfile.TemporaryDirectory(prefix="dt-mention52-") as directory, ExitStack() as stack:
        check(Path(directory), stack)
