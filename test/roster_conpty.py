"""F016 F018 F019. Real CLI and durable board, deterministic loopback replies."""

from contextlib import closing, ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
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
    (root / "trace.txt").write_text("sample", encoding="utf-8")
    assignments = [
        dict(key=key, agent=agent, profile=profile, paths=[], after=[],
             objective=f"Inspect {key} " + "".join(f"{key}{i:03d}-" for i in range(120)) + f"END_{key}")
        for key, agent, profile in [("A", "architect", "west"), ("B", "researcher", "east")]
    ]
    models = {"lead": "planner", "west": "alpha-v1", "east": "beta-v2"}
    ready = {p: threading.Event() for p in ("west", "east")}
    release = {p: threading.Event() for p in ready}
    requests = {p: [] for p in models}

    class Fixture(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            packet = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            profile = self.server.profile
            requests[profile].append(packet)
            first = len(requests[profile]) == 1
            if first and profile in ready:
                ready[profile].set()
                if not release[profile].wait(55):
                    raise TimeoutError("driver did not release " + profile)
            message = {"role": "assistant", "content": "DONE_" + profile}
            if profile == "lead" and first:
                message = {"role": "assistant", "content": None, "tool_calls": [
                    {"type": "function", "id": "plan",
                     "function": {"name": "team_plan", "arguments": json.dumps({"assignments": assignments})}}
                ]}
            response = json.dumps({
                "choices": [{"message": message, "finish_reason": "tool_calls" if "tool_calls" in message else "stop"}],
                "usage": {"prompt_tokens": 500, "completion_tokens": 100}
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(response)))
            self.end_headers()
            self.wfile.write(response)

    def endpoint(profile):
        server = stack.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Fixture))
        server.profile = profile
        threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
        stack.callback(server.shutdown)
        return f"http://127.0.0.1:{server.server_port}/v1"

    profiles = {p: {
        "provider": "custom", "model": model, "protocol": "chat-completions",
        "baseURL": endpoint(p),
        "capabilities": {"tools": "yes", "streaming": "no", "contextTokens": 65536,
                         "maxOutputTokens": 4096},
    } for p, model in models.items()}
    (home / "profiles.json").write_text(json.dumps({
        "version": 1, "defaultProfile": "lead", "profiles": profiles
    }), encoding="utf-8")
    term = Terminal([NODE, CLI, "--mode", "plan", "--max-steps", "4"], root, env)
    stack.callback(term.proc.close, force=True)
    for event in release.values():
        stack.callback(event.set)
    term.expect()
    term.send("/trust on", "y/N")
    term.send("y", '"trusted": true')
    # A completion notice should not be needed to refresh the live worker count.
    term.send("/notify off", '"notifications": "off"')
    term.send("/plan", '"mode": "plan"')
    term.send("/team team", '"strategy": "team"')
    term.send("Prepare two assignments", "workspace все разрешённые данные")
    term.send("workspace", "DONE_lead")
    term.expect()
    term.send("/board run", "y/N")
    term.enter("y")
    if not all(event.wait(15) for event in ready.values()):
        raise TimeoutError("workers did not overlap")
    uri = (home / "history.sqlite").as_uri() + "?mode=ro"
    db = stack.enter_context(closing(sqlite3.connect(uri, uri=True)))

    def events(kind):
        return [json.loads(data) for data, in db.execute(
            "SELECT data FROM events WHERE type=? ORDER BY seq", ("runtime." + kind,))]

    jobs = events("board")[-1]["jobs"]
    a, b = [j["board"] + "-" + j["key"] for j in jobs]

    def members():
        return {entry["id"]: entry for entry in events("member")}

    def roster(active):
        saved = members()
        assert {k for k, item in saved.items() if not item.get("ended")} == active
        assert set(saved) == {"main", a, b}
        term.expect(f"Команда {len(active)}/3")
        rows = term.expect("Esc назад")
        for worker in saved:
            symbol = "●" if worker in active else "○ completed"
            assert worker + " " + symbol in rows, rows

    def inspect(job, worker, profile):
        saved = members()[worker]
        assert saved["role"] == job["agent"]
        assert saved["task"] == job["objective"]
        assert saved["profile"] == profile
        metrics = [entry["metrics"] for entry in events("metrics")
                   if entry["attempt"] == saved["attempt"] and entry["id"] == worker]
        model = requests[profile][-1]["model"]
        assert all(req["model"] == model for req in requests[profile])
        assert model == metrics[-1]["model"] == models[profile]
        assert job["objective"] in str(requests[profile][-1]["messages"])
        pair = f"{worker} · {profile} / {model}"
        term.proc.write("\x1b[B")
        term.expect(pair)
        term.expect("Роль " + job["agent"])
        term.expect("Задача " + job["objective"][:90])
        term.proc.write("\x1b[C")
        term.expect("· card ·")
        card = term.expect("← назад")
        assert pair in card and "Роль " + job["agent"] in card, card
        # The right-hand pane wraps inside each row. Compare every character
        # across wrap boundaries, including digits near the middle and tail.
        text = "".join(row.partition("│ ")[2] for row in card.splitlines())
        assert "Задача " + job["objective"] in text, text
        term.proc.write("\x1b[D")
        term.expect("Esc назад")
        print(job["key"], job["agent"], profile, model, len(job["objective"]))

    for planned, job in zip(assignments, jobs, strict=True):
        assert all(job[k] == v for k, v in planned.items())
        assert job["state"] == "running"
    term.proc.write("\x1b[17~")
    roster({a, b})
    term.expect("2 workers")
    inspect(jobs[0], a, "west")
    inspect(jobs[1], b, "east")
    release["west"].set()
    term.expect("Команда 1/3")
    term.expect("1 worker")
    assert members()[a]["state"] == "completed"
    # Select the other member then return. Completion must not move focus
    # or transfer a profile/model to the wrong task.
    term.proc.write("\x1b[A")
    term.expect(f"{a} · west / alpha-v1 · completed")
    term.proc.write("\x1b[B")
    term.expect(f"{b} · east / beta-v2")
    term.proc.write("\r")
    term.expect(f"Адресат {b} · ✎")
    term.send("FOLLOW_EAST", '"queued"')
    term.proc.write("\x1b[17~")
    term.expect(f"{b} ›")
    term.proc.write("\x1b[17~")
    roster({b})
    term.proc.write("\x1b[17~")
    term.expect(f"{b} ›")
    release["east"].set()

    def reported():
        term.expect('"state": "reported"')
        term.expect('"state": "reported"')
        term.expect()
        saved = events("board")[-1]["jobs"]
        assert all(job["state"] == "reported" for job in saved)
        return saved

    first, unchanged = reported()
    assert [len(requests[p]) for p in ("west", "east")] == [1, 2]
    assert "FOLLOW_EAST" in str(requests["east"][1]["messages"])
    addressed = [p for p, packets in requests.items() for req in packets
                 if "FOLLOW_EAST" in str(req)]
    assert addressed == ["east"]
    mail, = events("mail")
    item, = mail["items"]
    assert item["to"] == b and item["text"] == "FOLLOW_EAST"
    assert events("receipt")[-1] == {"ids": [item["id"]], "state": "accepted"}
    previous = members()
    term.send("/board retry A reviewer RECHECK", '"agent": "reviewer"')
    term.expect()
    term.send("/board run", "y/N")
    term.enter("y")
    changed, second = reported()
    assert changed["board"] == first["board"] and changed["agent"] == "reviewer"
    assert changed["key"] == first["key"] == "A"
    assert changed["attempt"] != first["attempt"] and changed["tries"] == 2
    assert changed["objective"] == first["objective"]
    assert members()[a]["attempt"] != previous[a]["attempt"]
    assert unchanged == second and members()[b] == previous[b]
    assert [len(requests[p]) for p in ("lead", "west", "east")] == [3, 1, 2]
    term.proc.write("\x1b[17~")
    roster(set())
    inspect(changed, a, "lead")
    inspect(second, b, "east")
    term.proc.write("\x1b[17~")
    term.expect("›")
    term.finish()


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    with tempfile.TemporaryDirectory(prefix="dt-roster-") as directory, ExitStack() as stack:
        check(Path(directory), stack)
    print("PASS F016 F018 F019 ConPTY")
