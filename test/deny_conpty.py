"""F070. Windows ConPTY, pywinpty, disposable project and loopback chat adapter."""
from contextlib import ExitStack, closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import threading

from a16_conpty import CLI, NODE, Terminal


def check(temp, stack):
    root, home = temp / "project", temp / "state"
    root.mkdir()
    home.mkdir()
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "WINDIR", "PATHEXT") if k in os.environ}
    env.update(DOVETAIL_HOME=str(home), TEMP=str(temp), TMP=str(temp), HOME=str(temp),
               USERPROFILE=str(temp), GIT_CONFIG_GLOBAL="NUL", GIT_CONFIG_NOSYSTEM="1")
    replies = []
    calls = []

    class Adapter(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            last = request["messages"][-1]
            if last["role"] == "tool":
                replies.append(last["content"])
                answer = dict(role="assistant", content=f"ACK_{len(replies)}")
                reason = "stop"
            else:
                calls.append(last["content"])
                path = "neighbor.txt" if "neighbor" in last["content"] else "blocked.txt"
                args = dict(path=path, content="probe")
                answer = dict(role="assistant", content=None, tool_calls=[dict(
                    id=f"call_{len(calls)}", type="function",
                    function=dict(name="create_file", arguments=json.dumps(args)))])
                reason = "tool_calls"
            data = json.dumps(dict(choices=[dict(message=answer, finish_reason=reason)],
                                   usage=dict(prompt_tokens=200, completion_tokens=8))).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    server = stack.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Adapter))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    stack.callback(server.shutdown)
    profile = dict(provider="custom", model="fixture", protocol="chat-completions",
                   baseURL=f"http://127.0.0.1:{server.server_port}/v1",
                   capabilities=dict(streaming="no", tools="yes", contextTokens=65536, maxOutputTokens=4096))
    (home / "profiles.json").write_text(json.dumps(dict(version=1, defaultProfile="local",
                                                       profiles=dict(local=profile))), encoding="utf-8")

    def start(permission):
        term = Terminal([NODE, CLI, "--mode", "build", "--permissions", permission], root, env)
        stack.callback(term.proc.close, force=True)
        term.expect()
        return term

    term = start("ask")
    term.send("/trust on", "y/N")
    term.send("y", '"trusted": true')
    term.expect()
    term.send("first", "workspace все разрешённые данные")
    term.send("workspace", "запретить этот вызов")
    term.expect("? ")
    term.send("deny-project", "Denied by project rule")
    term.expect()
    term.finish()
    assert not (root / "blocked.txt").exists()
    term = start("accept-edits")
    term.send("repeat", "workspace все разрешённые данные")
    term.send("workspace", "Denied by project rule")
    term.expect()
    assert not (root / "blocked.txt").exists(), replies
    term.send("neighbor", "workspace все разрешённые данные")
    term.send("workspace", "ACK_1")
    term.expect()
    assert (root / "neighbor.txt").read_text(encoding="utf-8") == "probe"
    with closing(sqlite3.connect((home / "history.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
        events = [json.loads(data) for data, in db.execute(
            "SELECT data FROM events WHERE type='permission.decision' ORDER BY rowid")]
        assert len(db.execute("SELECT 1 FROM events WHERE type='operation.approved'").fetchall()) == 1
    rule = events[0]["rule"]
    assert events[1]["rule"] == rule and events[1]["reason"] == "project-deny", events
    assert rule in term.send("/approvals", '"revoke"')
    term.expect()
    term.send("/approvals history", rule)
    term.expect()
    term.send("/approvals unblock " + rule, '"unblocked": true')
    term.expect()
    term.send("retry", "workspace все разрешённые данные")
    term.send("workspace", "ACK_2")
    term.expect()
    term.finish()
    assert (root / "blocked.txt").read_text(encoding="utf-8") == "probe"
    assert len(calls) == 4 and len(replies) == 2
    print("PASS F070 ConPTY: saved refusal, restart, exact repeat denied, neighbor allowed, explicit unblock")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    with tempfile.TemporaryDirectory(prefix="dt-deny-") as base, ExitStack() as stack:
        check(Path(base), stack)
