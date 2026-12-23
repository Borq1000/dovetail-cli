"""F245/F247/F251. Windows pywinpty, built CLI and a loopback-only gated provider."""
from contextlib import closing, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import threading
import time

from winpty import PtyProcess

repo = Path(__file__).resolve().parents[1]
cli = [str(repo / "node_modules/node/bin/node.exe"), str(repo / "dist/src/cli.js")]
started = threading.Event()
release = threading.Event()
requests = []


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        started.set()
        if not release.wait(25):
            raise TimeoutError("driver did not abort the active request")
        data = json.dumps({"choices": [{"message": {"role": "assistant", "content": "LATE_REPLY"},
                                       "finish_reason": "stop"}]}).encode()
        try:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except ConnectionError:
            pass  # The client may have closed its side on cancellation.


@contextmanager
def visit(root, env, *args):
    proc = PtyProcess.spawn(cli + list(args), cwd=str(root), env=env, dimensions=(32, 112))
    proc.fileobj.settimeout(15)
    output = ""

    def wait(value):
        nonlocal output
        deadline = time.monotonic() + 15
        try:
            while value not in output:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("terminal still repainting")
                proc.fileobj.settimeout(remaining)
                chunk = proc.read(8192)
                if not chunk:
                    raise EOFError("terminal closed")
                output += chunk
        except Exception as exc:
            raise TimeoutError(ascii((value, output[-600:]))) from exc
        output = output[output.index(value) + len(value):]

    def enter(line, prompt="› "):
        proc.write(line)
        # Match the editor row, never a menu entry, help text or approval label.
        # Sending Enter before the echo can turn the input into a multiline paste.
        wait(prompt + line + "\r")
        proc.write("\r")

    try:
        wait("›")
        yield enter, wait
        enter("/exit")
        for _ in range(150):
            if not proc.isalive():
                break
            time.sleep(.05)
        assert not proc.isalive()
    finally:
        proc.close(force=True)


def exercise(folder, server):
    root, home = folder / "project", folder / "state"
    root.mkdir()
    home.mkdir()
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR")
           if k in os.environ}
    env.update(TEMP=str(folder), TMP=str(folder), DOVETAIL_HOME=str(home),
               TERM="xterm-256color", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="NUL")
    (home / "profiles.json").write_text(json.dumps({
        "version": 1, "defaultProfile": "local", "profiles": {"local": {
            "provider": "custom", "model": "local", "protocol": "chat-completions",
            "baseURL": f"http://127.0.0.1:{server.server_port}/",
            "capabilities": {"tools": "yes", "streaming": "no", "contextTokens": 65536,
                             "maxOutputTokens": 512},
            "tariff": {"currency": "USD", "input": 1, "output": 1}
        }}
    }), encoding="utf-8")
    subprocess.run(cli + ["trust", "--root", str(root)], cwd=root, env=env, check=True,
                   stdout=subprocess.DEVNULL)

    def snapshots():
        with closing(sqlite3.connect(f"file:{home.as_posix()}/history.sqlite?mode=ro", uri=True)) as db:
            rows = db.execute("SELECT type,data FROM events ORDER BY seq").fetchall()
            assert not any(kind == "runtime.mail" or "LATE_REPLY" in data for kind, data in rows)
            if len(requests) == 1 and any(kind == "runtime.background" for kind, _ in rows):
                changes = [json.loads(data)["detached"] for kind, data in rows if kind == "runtime.background"]
                assert changes == [True, False, True], changes
            return [json.loads(data) for kind, data in rows if kind == "task.queue"]

    with visit(root, env, "--mode", "build") as (enter, wait):
        enter("/tasks add Inspect sample")
        wait('"state": "queued"')
        target = snapshots()[0]["id"]
        enter("/tasks start " + target)
        wait("y один запрос")
        enter("/goal stop wrong", "? ")
        wait("Нет такой активной цели")
        assert snapshots()[-1]["state"] == "active"
        enter("/goal pause " + target, "? ")
        wait('"state": "paused"')
        assert not started.is_set()

    with visit(root, env, "resume", "--last") as (enter, wait):
        enter("/goal status " + target)
        wait('"state": "paused"')
        enter("/goal resume " + target)
        wait("y один запрос")
        enter("y", "? ")
        assert started.wait(12)
        enter("/background", "… ")
        wait('"runningGoal": "' + target + '"')
        wait('"detached": true')
        enter("/goal status " + target, "… ")
        wait('"background": true')
        enter("/background --foreground", "… ")
        wait('"detached": false')
        enter("/background", "… ")
        wait('"detached": true')
        enter("/goal stop " + target, "… ")
        wait('"requested": "stop"')
        assert snapshots()[-1]["state"] == "cancelled"
        release.set()
        wait('"state": "cancelled"')

    with visit(root, env, "resume", "--last") as (enter, wait):
        enter("/goal status " + target)
        wait('"state": "cancelled"')
        enter("/background --status")
        wait('"lastBackgroundGoal": "' + target + '"')
        wait('"state": "cancelled"')
        enter("/continue")
        wait("Task already closed")
    items = snapshots()
    assert {item["id"] for item in items} == {target}
    states = [item["state"] for item in items]
    assert states == ["queued", "active", "paused", "active", "cancelled"], states
    assert len(requests) == 1 and "/goal " not in str(requests[0]["messages"])
    print(json.dumps({"states": states, "requests": len(requests), "restarts": 2}))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            exercise(Path(tmp), server)
        finally:
            release.set()
            server.shutdown()
