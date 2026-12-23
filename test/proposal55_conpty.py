"""F234 reviewed acceptance proposals. Build first, then run with pywinpty, Git and Windows ConPTY."""

from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from contextlib import closing
import sqlite3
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
            answer = {"role": "assistant", "content": json.dumps([
                {"part":1, "checks":["file:a.txt=A"]},
                {"part":2, "checks":["contains:b.txt=B", "test:node --test suite.cjs"]},
                {"part":3, "checks":["review:layout contrast"]},
            ] if len(packets) != 1 else [{"part":1,"checks":["file:a.txt=A"]}])}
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
        "capabilities": {"tools": "yes", "streaming": "no", "contextTokens": 65536,
                         "maxOutputTokens": 4096},
    }

    def put(path, text):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    put(home / "profiles.json", json.dumps({
        "version": 1, "defaultProfile": "local", "profiles": {"local": profile}
    }))
    put(root / "suite.cjs", 'throw Error("must not execute")\n')
    question = "/goal propose create a.txt with A | put B in b.txt | check contrast"

    def rows():
        uri = (home / "history.sqlite").as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True)) as db:
            return [json.loads(data) for data, in db.execute(
                "SELECT data FROM events WHERE type='task.queue' ORDER BY seq")]

    term = Terminal([NODE, CLI, "--mode", "ask"], root, env)
    stack.callback(term.proc.close, force=True)
    term.expect()
    term.send("/trust on", "y/N")
    term.send("y", '"trusted": true')
    term.expect()
    for expected in ["invalid", "refused", "stale", "queued"]:
        term.send(question, "workspace все разрешённые данные")
        if expected == "invalid":
            term.send("y", "Invalid goal proposal")
        else:
            preview = term.send("y", "y/N")
            assert "Сохранить цель" in preview and "layout contrast" in preview, preview
            if expected == "stale":
                put(root / "change", "changed during approval")
                term.send("y", "Goal proposal expired")
            elif expected == "refused":
                term.send("n")
            else:
                term.send("y", "Saved proposal")
        if expected != "refused":
            term.expect()
        assert len(rows()) == (1 if expected == "queued" else 0), rows()
    term.finish()
    assert len(packets) == 4
    for packet in packets:
        allowed = {"read_file", "list_directory", "search_text", "glob", "git_status"}
        offered = {tool["function"]["name"] for tool in packet.get("tools", [])}
        assert "read_file" in offered and offered <= allowed, offered
    [item] = rows()
    assert item["state"] == "queued"
    assert item["objective"] == question[len("/goal propose "):]
    assert item["acceptanceChecks"] == ["file:a.txt=A", "contains:b.txt=B", "node --test suite.cjs",
                                       "review:layout contrast", "human:" + item["objective"]]
    assert len(item["proposal"]["mapping"]) == 3
    assert not (root / "a.txt").exists()
    term = Terminal([NODE, CLI, "resume", "--last"], root, env)
    stack.callback(term.proc.close, force=True)
    term.expect()
    term.send("/goal status " + item["id"], '"mapping"')
    term.expect("layout contrast")
    term.expect()
    term.finish()
    assert rows() == [item] and len(packets) == 4
    print("PASS F234 ConPTY rejected missing part, refusal, stale preview, queued and resumed once")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    with tempfile.TemporaryDirectory(prefix="dt-proposal55-") as directory, ExitStack() as stack:
        check(Path(directory), stack)
