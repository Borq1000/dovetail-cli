"""F234 live steering, workflow boundaries, budget and restart. Windows + pywinpty."""

from contextlib import ExitStack, closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import threading
import time

from a16_conpty import CLI, NODE, Terminal


def scenario(tmp, stack):
    root, home = tmp / "project", tmp / "home"
    root.mkdir()
    (home / "workflows").mkdir(parents=True)
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR")
           if k in os.environ}
    env.update(TEMP=str(tmp), TMP=str(tmp), DOVETAIL_HOME=str(home),
               TERM="xterm-256color", GIT_CONFIG_GLOBAL="NUL", GIT_CONFIG_NOSYSTEM="1")
    subprocess.run(["git", "init", "-q", "--template="], cwd=root, env=env, check=True)
    packets = []
    started, release = threading.Event(), threading.Event()

    class Fixture(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            packets.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            if len(packets) == 2:
                started.set()
                assert release.wait(25)
            answer = {"role": "assistant", "content": json.dumps([
                {"part": 1, "checks": ["file:out.txt=OK"]},
            ])}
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
    stack.callback(release.set)
    profile = {
        "provider": "custom", "model": "fixture", "protocol": "chat-completions",
        "baseURL": f"http://127.0.0.1:{server.server_port}/v1",
        "capabilities": {"tools": "yes", "streaming": "no", "contextTokens": 65536,
                         "maxOutputTokens": 2048},
        "tariff": {"currency": "USD", "input": 1, "output": 1}
    }

    def put(path, **data):
        (home / path).write_text(json.dumps(dict(version=1, **data)), encoding="utf-8")

    put("profiles.json", defaultProfile="local", profiles={"local": profile})
    put("hooks.json", rules=[dict(event="Stop", action="log")])
    put("workflows/review.json", steps=[
        dict(id="separate", objective="inspect other work", checks=["review:manual"])])

    def query(sql):
        with closing(sqlite3.connect((home / "history.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
            return db.execute(sql).fetchall()

    def visit(*args):
        term = Terminal([NODE, CLI, *args], root, env)
        stack.callback(term.proc.close, force=True)
        term.expect()
        return term

    def race(term, path, text):
        # A concurrent journal writer holds the lock across the user's answer.
        with closing(sqlite3.connect(home / "history.sqlite")) as db:
            db.execute("BEGIN IMMEDIATE")
            term.enter("y")
            time.sleep(.25)
            (root / path).write_text(text, encoding="utf-8")
            db.commit()
        term.expect()

    term = visit("--mode", "build")
    term.send("/trust on", "y/N")
    term.send("y")
    term.send("/goal propose investigate password=dummy", "Sensitive proposal cannot be reviewed")
    term.expect()
    assert not packets
    question = "/goal propose write out.txt"
    term.send(question, "workspace все разрешённые данные")
    term.send("y", "y/N")
    race(term, "other.txt", "changed during save")
    assert not query("SELECT 1 FROM events WHERE type='task.queue'")
    for cmd in ["/hooks enable user", "/workflow on user:review Stop"]:
        term.send(cmd, "y/N")
        term.send("y")
    instruction = "Preserve prior schema and all fixtures"
    term.send(question, "workspace все разрешённые данные")
    term.enter("workspace")
    assert started.wait(10)
    term.send("/tell main " + instruction, '"queued"')
    release.set()
    preview = term.expect("y/N")
    assert "Сохранить цель" in preview, preview
    stage = term.send("y", "y/N")
    assert "Saved proposal" in stage and "Run stage" in stage and "separate" in stage, stage
    term.send("n", "Stage declined")
    term.expect()
    term.finish()
    assert len(packets) == 3 and instruction in str(packets[2]["messages"])
    assert query("SELECT cost FROM ledger WHERE finished IS NOT NULL") == [(204,)] * 3
    assert query("SELECT count(*) FROM events WHERE type='workflow.trigger'") == [(1,)]
    assert not query("SELECT 1 FROM events WHERE type='workflow.dispatch'")
    [(raw,)] = query("SELECT data FROM events WHERE type='task.queue'")
    item = json.loads(raw)
    assert item["state"] == "queued" and item["objective"] == "write out.txt"
    assert item["constraints"] == [instruction], item
    assert "Constraint: " + instruction in preview
    assert item["acceptanceChecks"] == ["file:out.txt=OK", "human:write out.txt"]
    assert not (root / "out.txt").exists()

    term = visit("resume", "--last")
    term.send("/goal status " + item["id"], "Constraint: " + instruction)
    term.expect()
    # A queue entry may be used later. Only the execution receipt can cover
    # these new bytes, and the steering instruction still needs a decision.
    (root / "out.txt").write_text("OK", encoding="utf-8")
    term.send("/tasks start " + item["id"], "workspace все разрешённые данные")
    term.send("y", '"status": "awaiting_confirmation"')
    term.expect()
    assert len(packets) == 4 and instruction in packets[3]["messages"][0]["content"]
    approval = term.send("/goal approve " + item["id"], "y/N")
    assert "Constraint: " + instruction in approval, approval
    race(term, "out.txt", "WRONG")
    assert not query("SELECT 1 FROM events WHERE type='task.queue' AND json_extract(data, '$.state')='completed'")
    term.send("/goal status " + item["id"], '"state": "stale"')
    term.expect()
    term.send("/budget 0 USD")
    term.send(question, "workspace все разрешённые данные")
    term.send("y", "Budget exhausted")
    term.expect()
    term.finish()
    assert len(packets) == 4 and query("SELECT count(*) FROM ledger") == [(4,)]
    tasks = [json.loads(data) for data, in query("SELECT data FROM events WHERE type='task.queue' ORDER BY seq")]
    assert [row["state"] for row in tasks] == ["queued", "active", "awaiting_confirmation"]
    assert all(row["proposal"] == item["proposal"] and row["constraints"] == [instruction]
               for row in tasks)
    print("PASS F234 retained steering, isolated workflow consent, resumed, denied stale approval and enforced budget")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    with tempfile.TemporaryDirectory(prefix="dt-revproposal-") as directory, ExitStack() as stack:
        scenario(Path(directory), stack)
