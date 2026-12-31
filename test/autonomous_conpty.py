"""Windows acceptance with real CLI keyboard input and a loopback model."""
from contextlib import ExitStack, closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import threading

from a16_conpty import CLI, NODE, Terminal


def check(tmp, stack):
    home, root = tmp / "state", tmp / "repo"
    home.mkdir()
    root.mkdir()
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR")
           if k in os.environ}
    env.update(TEMP=str(tmp), TMP=str(tmp), DOVETAIL_HOME=str(home),
               GIT_CONFIG_GLOBAL="NUL", GIT_CONFIG_NOSYSTEM="1")
    subprocess.run(["git", "init", "-q", "--template="], cwd=root, env=env, check=True)
    artifact = root / "report.txt"
    artifact.write_text("South")
    calls = []

    class Model(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            audit = "Independent acceptance review" in request["messages"][0]["content"]
            calls.append(audit)
            i = len(calls)
            message = {"role": "assistant"}
            if i in (1, 2, 4):
                name, args = "read_file", {"path": "report.txt"}
                if i == 2:
                    name = "replace_text"
                    args.update(old="South", new="North")
                message.update(content=None, tool_calls=[{
                    "type": "function", "id": f"tool{i}",
                    "function": {"name": name, "arguments": json.dumps(args)}
                }])
            elif audit:
                message["content"] = json.dumps({"checks": [
                    {"id": 1, "source": "report.txt", "pass": artifact.read_text() == "North",
                     "finding": "Read exact direction from file"}
                ]})
            else:
                message["content"] = "Updated report"
            body = json.dumps({
                "choices": [{"message": message,
                             "finish_reason": "tool_calls" if "tool_calls" in message else "stop"}],
                "usage": {"prompt_tokens": 200, "completion_tokens": 10}
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = stack.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Model))
    threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
    stack.callback(server.shutdown)
    target = dict(model="fixture", protocol="chat-completions",
                  baseURL=f"http://127.0.0.1:{server.server_port}/v1")
    profile = {
        **target, "provider": "custom",
        "capabilities": {"tools": "yes", "streaming": "no", "contextTokens": 65536,
                         "maxOutputTokens": 2048},
        "tariff": {"source": "fixture", "version": "1", "input": 1, "output": 2,
                   "currency": "USD", "ceiling": {**target, "maxRequestMicros": 100000,
                   "expiresAt": "2099-01-01T00:00:00Z"}}
    }
    (home / "profiles.json").write_text(json.dumps({
        "version": 1, "defaultProfile": "local", "profiles": {"local": profile}
    }))
    term = Terminal([NODE, CLI, "--mode", "build", "--permissions", "workspace",
                     "--max-steps", "1"], root, env)
    stack.callback(term.proc.close, force=True)
    term.expect()
    term.send("/trust on", "y/N")
    term.send("y", '"trusted": true')
    term.expect()
    term.send("/permissions workspace", '"permission": "workspace"')
    term.expect()
    term.send("/autonomous 1 USD Create report.txt containing the exact text North",
              "workspace all permitted project data")
    term.send("workspace", "workspace all permitted project data")
    term.send("workspace", '"state": "completed"')
    term.expect()
    term.finish()
    assert calls == [False, False, False, True, True], calls
    assert artifact.read_text() == "North"
    with closing(sqlite3.connect((home / "history.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
        events = [row[0] for row in db.execute("SELECT type FROM events ORDER BY seq")]
        assert events.count("autonomy.cycle") == 2
        assert events.count("autonomy.reviewCycle") == 1
        assert events.count("autonomy.review") == 1


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="dt-conpty-") as directory, ExitStack() as stack:
        check(Path(directory), stack)
    print("PASS autonomous Windows CLI")
