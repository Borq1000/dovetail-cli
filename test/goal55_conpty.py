"""F240, F245, F246. Real CLI, ConPTY, private Git copies and loopback HTTP."""
from contextlib import ExitStack, closing
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import threading
import time

from a16_conpty import CLI, NODE, Terminal
from acceptance_conpty import journal
from mail_conpty import Fixture, tool


def check(temp, stack, boundary):
    with_mcp = boundary != "pause"
    root, home = temp / "project", temp / "state"
    root.mkdir()
    home.mkdir()
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR")
           if k in os.environ}
    env.update(TEMP=str(temp), TMP=str(temp), DOVETAIL_HOME=str(home),
               TERM="xterm-256color", GIT_CONFIG_GLOBAL="NUL", GIT_CONFIG_NOSYSTEM="1",
               HOME=str(home), USERPROFILE=str(home))
    env["PATH"] = str(Path(NODE).parent) + os.pathsep + env["PATH"]
    subprocess.run(["git", "init", "--template=", "-q"], cwd=root, env=env, check=True)
    subprocess.run([NODE, CLI, "trust", "--root", str(root)], cwd=root, env=env, check=True,
                   stdout=subprocess.DEVNULL)
    (root / "unit.test.cjs").write_text("""
        require("node:test")("valid report", () =>
          require("node:assert/strict").equal(require("node:fs").readFileSync("report.txt", "utf8"), "North"));
    """, encoding="utf-8")
    (root / "report.txt").write_text("North", encoding="utf-8")
    test = ("test", {"executable": "node", "argv": ["--test", "unit.test.cjs"]})
    authors = ("backend", "frontend")
    assignments = [{"key": name, "agent": name, "profile": name,
                    "objective": "Inspect report for " + name,
                    "after": [], "paths": [name + ".txt"]} for name in authors]
    script = [test, ("team_plan", {"assignments": assignments}), ("team_run", {})]
    packets = []
    dispatched, waiting, release = (threading.Event() for _ in range(3))
    marker = temp / "external.log"

    class Peer(Fixture):
        def mcp(self, body):
            if body["method"] != "tools/call":
                return super().mcp(body)
            assert body["params"]["name"] == "observe"
            with marker.open("a", encoding="utf-8") as log:
                print(body["params"]["arguments"]["text"], file=log)
            dispatched.set()
            assert release.wait(60)

        def do_POST(self):
            if self.path == "/mcp":
                return super().do_POST()
            packet = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            packets.append(packet)
            model = packet["model"]
            message = {"role": "assistant", "content": "Reviewed report."}
            if with_mcp and model == "frontend":
                waiting.set()
                assert release.wait(60)
                return
            if with_mcp and model == "backend":
                action = (tool, {"text": "REMOTE_WRITE"})
            elif model in authors:
                action = ("create_file", {"path": model + ".txt", "content": "UNAPPROVED"})
            elif "REVIEW_EXISTING" in str(packet["messages"][-1]):
                action = None
            else:
                action = script.pop(0) if script else None
            if action:
                name, args = action
                message.update(content=None, tool_calls=[{
                    "type": "function", "id": model + str(len(packets)),
                    "function": {"name": name, "arguments": json.dumps(args)},
                }])
            self.reply({
                "choices": [{"message": message,
                             "finish_reason": "tool_calls" if action else "stop"}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 10}
            })

    server = stack.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Peer))
    threading.Thread(target=server.serve_forever, args=(.05,), daemon=True).start()
    stack.callback(server.shutdown)
    stack.callback(release.set)
    (home / "profiles.json").write_text(json.dumps({
        "version": 1, "defaultProfile": "lead", "profiles": {name: {
            "provider": "custom", "model": name, "protocol": "chat-completions",
            "baseURL": f"http://127.0.0.1:{server.server_port}/",
            "capabilities": {"tools": "yes", "streaming": "no", "contextTokens": 65536,
                             "maxOutputTokens": 512},
            "tariff": {"currency": "USD", "input": 1, "output": 1}
        } for name in ("lead", *authors)}
    }), encoding="utf-8")

    def visit(*args):
        term = Terminal([NODE, CLI, *args, "--permissions", "ask"], root, env)
        stack.callback(term.proc.close, force=True)
        term.expect()
        return term

    def reply(value):
        term.proc.write(value)
        term.expect("? " + value)
        term.proc.write("\r")

    def rows(kind):
        return journal(home, kind)

    def latest(kind):
        return rows(kind)[-1]

    def jobs():
        return latest("runtime.board")["jobs"]

    def account():
        with closing(sqlite3.connect((home / "history.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
            [(session,)] = db.execute("SELECT id FROM sessions").fetchall()
            db.row_factory = sqlite3.Row
            charges = [dict(row) for row in db.execute("SELECT * FROM ledger ORDER BY rowid")]
            assert all(row["session"] == session and json.loads(row["meta"])["goalId"] == target
                       for row in charges)
            return session, charges

    if with_mcp:
        assignments[0]["agent"] = "observer"
        del assignments[0]["profile"]
        (home / "mcp.json").write_text(json.dumps({"version": 1, "servers": {"lab": {
            "url": f"http://127.0.0.1:{server.server_port}/mcp", "agents": ["observer"]}}}), encoding="utf-8")
    term = visit("--mode", "build")
    if with_mcp:
        role = {"mode": "build", "profile": "backend", "instructions": "Inspect lab",
                "mcp": ["lab"], "tools": [tool]}
        term.send("/roster create observer " + json.dumps(role), "y/N")
        reply("y")
        term.expect('"action": "create"')
        term.expect()
    term.send("/tasks add Review report.txt", '"state": "queued"')
    target = latest("task.queue")["id"]
    resume = "/goal resume " + target
    term.send("/tasks priority " + target + " 8", '"priority": 8')
    term.send("/tasks constraint " + target + " Preserve format", '"state": "queued"')
    term.send("/tasks check " + target + " node --test unit.test.cjs", '"state": "queued"')
    term.send("/team team", '"strategy": "team"')
    term.send("/tasks start " + target, "y один запрос")
    reply("workspace")
    term.expect("y/N")
    reply("y")
    term.expect("y/N")
    reply("y")
    if with_mcp:
        for _ in range(3):  # server setup, tool catalogue and one call
            term.expect("y/N")
            reply("y")
        assert waiting.wait(15) and dispatched.wait(15)
        crash = boundary == "crash"
        started = jobs()
        assert [j["state"] for j in started] == ["running", "running"]
        if crash:
            # Windows os.kill with a non-console code terminates only this CLI.
            term.proc.kill(93)
            deadline = time.monotonic() + 10
            while term.proc.pty.isalive() and time.monotonic() < deadline:
                time.sleep(.05)
            assert not term.proc.pty.isalive() and term.proc.exitstatus == 93
        else:
            term.proc.write("\x04")
            term.expect('"state": "paused"')
            term.expect()
            term.finish()
        release.set()
        original = latest("task.queue")
        saved = latest("goal.updated")
        active = jobs()
        session, charges = account()
        assert len(charges) == len(packets) == 5
        hold, = [row for row in charges if row["finished"] is None]
        assert hold["profile"] == "frontend" and hold["reserved"] > 0
        assert sum(row["cost"] or 0 for row in charges) == 440
        assert [j["attempt"] for j in active] == [j["attempt"] for j in started]
        assert original["state"] == ("active" if crash else "paused") and original["id"] == target
        op = latest("operation.approved")
        assert op["args"]["name"] == tool
        assert op["args"]["agent"] == active[0]["board"] + "-backend"
        assert not any(r["operationId"] == op["operationId"] for r in rows("operation.finished"))
        term = visit("resume", session)
        expected = '"state": "interrupted"' if crash else '"state": "blocked"'
        term.send("/board", expected)
        term.expect(expected)
        term.expect()
        term.send("/team team", '"strategy": "team"')
        term.send(resume, "An effect is unknown (" + op["operationId"] + ")")
        term.expect()
        assert original == latest("task.queue") and saved == latest("goal.updated")
        assert jobs() == active and account() == (session, charges)
        assert len(packets) == 5 and marker.read_text() == "REMOTE_WRITE\n"
        term.send("/continue", "Эффект проверен вручную")
        reply("y")
        term.expect("Проверенный результат")
        reply("RECONCILED_ONCE")
        term.expect("Сверка записана")
        term.expect()
        assert len(packets) == 5
        assert latest("decision")["operationId"] == op["operationId"]
        term.finish()
        term = visit("resume", session)
        term.send("/team team", '"strategy": "team"')
        script.extend([("team_board", {}), None, None])
        term.send(resume, "y один запрос")
        reply("workspace")
        term.expect('"status": "blocked"')
        term.expect()
        term.finish()
        assert "RECONCILED_ONCE" in str(packets[5]) and "Never repeat" in str(packets[5])
        assert "Unfinished assignments" in str(latest("goal.updated")["verification"])
        assert latest("task.queue") == dict(original, state="paused")
        assert jobs() == active
        assert marker.read_text() == "REMOTE_WRITE\n"
        assert all(p["model"] == "lead" for p in packets[5:])
        # Manual reconciliation of the write cannot settle a different
        # worker's network request or refund its outstanding reservation.
        current, costs = account()
        assert current == session and costs[:5] == charges
        print(f"PASS F240 F246 {boundary} with two workers, one unknown MCP write and no retry")
        return

    term.expect("Разрешения 2")
    queue = term.expect("y/N")
    for name in authors:
        assert "-" + name + " File edit create_file" in queue, queue
    before = jobs()
    assert [job["state"] for job in before] == ["running", "running"]
    assert len(packets) == 5
    reply("/goal pause " + target)
    term.expect('"requested": "pause"')
    term.expect('"state": "paused"')
    term.expect()
    term.finish()
    paused = latest("task.queue")
    assert paused["state"] == "paused" and paused["priority"] == 8
    assert paused["constraints"] == ["Preserve format"]
    assert paused["acceptanceChecks"] == ["node --test unit.test.cjs"]
    assert {row["id"] for row in rows("task.queue")} == {target}
    assert not rows("runtime.approval") and not rows("worker.candidate")
    assert [r["args"]["name"] for r in rows("operation.approved")] == ["test"]
    members = {row["id"]: row for row in rows("runtime.member")}
    assert len(members) == 3 and all(m["ended"] for m in members.values())
    assert len(packets) == 5
    saved = latest("goal.updated")
    assert saved["queueId"] == target
    old, = saved["doneEvidence"]
    assert old["exitCode"] == 0
    blocked = jobs()
    for original, final in zip(before, blocked, strict=True):
        assert original["attempt"] == final["attempt"]
        assert final["state"] == "blocked" and final["tries"] == 1
        assert not (root / (final["key"] + ".txt")).exists()
    session, charges = account()
    assert len(charges) == 5
    assert sum(row["cost"] for row in charges) == 550
    print("PASS F245 paused two authors with two open file approvals")

    # This file invalidates the first check while keeping the test passing.
    (root / "note.txt").write_text("new revision", encoding="utf-8")
    term = visit("resume", session)
    term.send("/goal status " + target, '"state": "paused"')
    assert latest("task.queue") == paused and jobs() == blocked
    assert account() == (session, charges)
    assert latest("goal.updated") == saved and len(packets) == 5
    term.send("/team team", '"strategy": "team"')
    term.send(resume, "y один запрос")
    reply("n")
    term.expect('"status": "blocked"')
    term.expect()
    assert jobs() == blocked and len(packets) == 5
    assert latest("task.queue") == paused and account() == (session, charges)
    term.finish()
    print("PASS F240 identity, plan, attempts and spend survived restart and refusal")

    # Explicitly send both assignments for read-only review. Reopening the
    # session or reassigning the keys must not dispatch the previous edits.
    term = visit("resume", session)
    term.send("/team team", '"strategy": "team"')
    for key, role in zip(authors, ("reviewer", "qa"), strict=True):
        term.send(f"/board retry {key} {role} REVIEW_EXISTING", f'"agent": "{role}"')
        term.expect()
    assert len(packets) == 5 and not script
    prior = len(rows("task.queue"))
    script.extend([("team_board", {}), ("team_run", {}), None, test, None])
    term.send(resume, "y один запрос")
    reply("workspace")
    term.expect("y/N")
    reply("y")
    term.expect("y/N")
    reply("y")
    term.expect('"status": "awaiting_confirmation"')
    term.expect()
    term.finish()
    assert len(packets) == 12 and not script
    assert "Resume the existing board" in str(packets[5])
    assert "Preserve format" in str(packets[5])
    assert all(packet["model"] == "lead" for packet in packets[5:])
    assert "Missing or failed verification:" in packets[-2]["messages"][-1]["content"]
    assert "node --test unit.test.cjs" in packets[-2]["messages"][-1]["content"]
    assert {row["id"] for row in rows("task.queue")} == {target}
    resumed = latest("task.queue")
    assert resumed["state"] == "awaiting_confirmation"
    assert [r["state"] for r in rows("task.queue")][prior:] == ["active", "awaiting_confirmation"]
    assert latest("goal.updated")["plan"] == saved["plan"]
    assert resumed["receipt"]["attemptId"] != saved["attemptId"]
    historical, fresh = resumed["receipt"]["checks"]
    assert historical == dict(old, stale=True)
    assert fresh["exitCode"] == 0 and not fresh.get("stale")
    assert fresh["revision"] != old["revision"]
    for original, final in zip(before, jobs(), strict=True):
        assert original["board"] == final["board"] and final["goalId"] == target
        assert original["key"] == final["key"] and original["attempt"] != final["attempt"]
        assert final["state"] == "reported" and final["tries"] == 2
        assert not (root / (final["key"] + ".txt")).exists()
    current, costs = account()
    assert session == current and costs[:5] == charges and len(costs) == len(packets)
    assert sum(row["cost"] for row in costs) == 1320
    print("PASS F246 resumed by ID once, fresh consent, two fresh reviews and new verification")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    for boundary in ("interrupt", "crash", "pause"):
        with tempfile.TemporaryDirectory(prefix="dt-goal55-") as directory, ExitStack() as cleanup:
            check(Path(directory), cleanup, boundary)
