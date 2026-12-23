"""F025, F026, F208. Two concurrent workers in the real CLI, loopback only."""
from contextlib import closing, ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import threading

from a16_conpty import Terminal, CLI, NODE


def check(temp, stack):
    root, home = temp / "repo", temp / "home"
    root.mkdir()
    home.mkdir()
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR")
           if k in os.environ}
    env.update(TEMP=str(temp), TMP=str(temp), DOVETAIL_HOME=str(home),
               TERM="xterm-256color", GIT_CONFIG_GLOBAL="NUL", GIT_CONFIG_NOSYSTEM="1")
    subprocess.run(["git", "init", "-q", "--template="], cwd=root, env=env, check=True)
    (root / "trace.txt").write_text("x" * 30000, encoding="utf-8")
    windows = {"small": 40000, "large": 92000}
    ready = {name: threading.Event() for name in windows}
    release = threading.Event()
    requests = {name: [] for name in windows}

    class Fixture(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            packet = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            model = packet["model"]
            requests[model].append(packet)
            first = len(requests[model]) == 1
            if first:
                ready[model].set()
                assert release.wait(50)
                message = {"role": "assistant", "tool_calls": [
                    {"type": "function", "id": "read_" + model,
                     "function": {"name": "read_file", "arguments": '{"path":"trace.txt"}'}}
                ]}
            else:
                message = {"role": "assistant", "content": "DONE_" + model}
            response = json.dumps({
                "choices": [{"message": message, "finish_reason": "tool_calls" if first else "stop"}],
                "usage": {"prompt_tokens": 500 if first else (4000 if model == "small" else 18400),
                          "completion_tokens": 100 if first else 400}
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(response)))
            self.end_headers()
            self.wfile.write(response)

    server = stack.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Fixture))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    stack.callback(server.shutdown)
    profiles = {name: {
        "provider": "custom", "model": name, "protocol": "chat-completions",
        "baseURL": f"http://127.0.0.1:{server.server_port}/{name}",
        "capabilities": {"tools": "yes", "streaming": "no", "contextTokens": window,
                         "maxOutputTokens": 4096},
    } for name, window in windows.items()}
    (home / "profiles.json").write_text(json.dumps({
        "version": 1, "defaultProfile": "small", "profiles": profiles
    }), encoding="utf-8")
    term = Terminal([NODE, CLI, "--mode", "build", "--permissions", "workspace",
                     "--max-steps", "4"], root, env)
    stack.callback(term.proc.close, force=True)
    stack.callback(release.set)
    term.expect()
    term.send("/trust on", "y/N")
    term.send("y", '"trusted": true')
    term.send("/build", '"mode": "build"')
    term.send("/permissions workspace", '"permission": "workspace"')
    term.send("/compare small,large Inspect trace.txt", "y/N")
    term.enter("y")
    assert all(event.wait(15) for event in ready.values())

    def dashboard(pending):
        with closing(sqlite3.connect(f"file:{home.as_posix()}/history.sqlite?mode=ro", uri=True)) as db:
            metrics = [json.loads(row[0])["metrics"] for row in db.execute(
                "SELECT data FROM events WHERE type='runtime.metrics' ORDER BY seq")]
        term.proc.write("\x1b[17~")
        for i, (model, limit) in enumerate(windows.items()):
            if i:
                term.proc.write("\x1b[B")
            term.expect(f"{model} / {model}")
            state = next(m for m in reversed(metrics) if m["model"] == model)
            target = math.floor((limit - 4096 - 512) * .8)
            assert state["threshold"] == target
            assert state["folded"] == int(not pending and model == "small")
            assert state["requests"] == (1 if pending else 2)
            used = state["size"] if pending else (4400 if model == "small" else 18800)
            pct = math.ceil(100 * used / limit)
            estimate = "~" if pending else ""
            left = target - state["turnBytes"]
            term.expect(f"Окно {estimate}{pct}% · {estimate}{used} / {limit} tok · {left} B → compact")
            if state["folded"]:
                term.expect("Сжато результатов 1")
            print(model, "estimate" if pending else "reported", pct, left)
        term.proc.write("\x1b[17~")

    dashboard(True)
    term.expect("all ›")
    release.set()
    term.expect("Номера совместимых")
    term.proc.write("\r")
    term.expect("No patch applied")
    term.expect("›")
    dashboard(False)
    for model in windows:
        assert len(requests[model]) == 2
        tool = next(m for m in requests[model][1]["messages"] if m["role"] == "tool")
        assert bool(json.loads(tool["content"]).get("folded")) == (model == "small")
    term.finish()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="dt-context-") as directory, ExitStack() as stack:
        check(Path(directory), stack)
    print("PASS F025 F026 F208 ConPTY")
