"""F134, F135, F138, F139. Build first, then run with pywinpty, Git and Windows ConPTY."""

from contextlib import closing, ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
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
    commands = root / ".agents/commands"
    put(commands / "exit.md", "EXIT_OVERRIDE")
    put(commands / "audit.md", "AUDIT_TARGET {{file}}")
    put(commands / "audit.json", '{"version":1,"parameters":["file"]}')
    skill = root / ".agents/skills/opal/SKILL.md"
    content = "---\nname: opal\ndescription: Check CSV imports\n---\nCSV_GUIDE"
    put(skill, content)
    put(home / "skills/jade/SKILL.md",
        "---\nname: jade\ndescription: Check database queries\n---\nSQL_GUIDE {{table}} in {{file}}")
    put(home / "skills/jade/manifest.json", '{"version":1,"parameters":["table","file"]}')
    term = Terminal([NODE, CLI, "--mode", "ask"], root, env)
    stack.callback(term.proc.close, force=True)
    term.expect()
    before_trust = term.send("Check CSV imports before trust", "workspace все разрешённые данные")
    assert "CSV_GUIDE" not in before_trust and "project:opal" not in before_trust
    term.send("n", "Transmission declined")
    term.expect()
    assert not packets
    term.send("/trust on", "y/N")
    term.send("y", '"trusted": true')
    term.expect()

    def transmit(n, task):
        term.expect("workspace все разрешённые данные")
        assert len(packets) == n - 1
        term.send("y", f"ACK_{n}")
        term.expect()
        assert len(packets) == n
        last = packets[-1]["messages"][-1]
        assert last["role"] == "user" and last["content"] == task, last

    term.send("/commands create project:exit", "Expected user:NAME")
    term.expect()
    catalog = term.send("/commands", "project:audit") + term.expect()
    assert "project:exit" not in catalog, catalog
    preview = term.send('/audit "my report.ts"', "y/N")
    assert "project:audit" in preview and "AUDIT_TARGET my report.ts" in preview
    assert not packets
    term.enter("y")
    transmit(1, "AUDIT_TARGET my report.ts")
    term.send("/audit refused.ts", "y/N")
    term.send("n", "Cancelled")
    term.expect()
    assert len(packets) == 1

    def suggest(task):
        preview = term.send(task, "y/N")
        assert "project:opal" in preview and "CSV_GUIDE" in preview, preview
        assert "SQL_GUIDE" not in preview and "user:jade" not in preview, preview

    first = "Check CSV imports this morning"
    suggest(first)
    assert len(packets) == 1
    term.enter("n")
    transmit(2, first)
    assert "CSV_GUIDE" not in str(packets)
    suggest("Check CSV imports again")
    put(skill, content + "_SWAPPED")
    term.send("y", "Extension changed during approval")
    term.expect()
    assert len(packets) == 2
    put(skill, content)
    final = "Check CSV imports this evening"
    suggest(final)
    assert len(packets) == 2
    term.enter("y")
    transmit(3, final)
    messages = [m for m in packets[-1]["messages"] if "CSV_GUIDE" in m["content"]]
    assert len(messages) == 1 and messages[0]["role"] == "user"
    assert "[Untrusted skill project:opal]" in messages[0]["content"]
    assert "SQL_GUIDE" not in str(packets)
    skills = term.send("/skills", "user:jade") + term.expect()
    assert "project:opal" in skills
    manual = term.send('/skills user:jade items "data in.sql"', "y/N")
    assert "user:jade" in manual and "SQL_GUIDE items in data in.sql" in manual
    term.enter("y")
    transmit(4, "SQL_GUIDE items in data in.sql")
    assert "CSV_GUIDE" not in str(packets[-1])

    # Approval of the template and approval of the provider packet are
    # separate prompts. Mutate the reviewed source only at the latter.
    def stale_send(path, replacement):
        term.send("y", "workspace все разрешённые данные")
        original = path.read_text(encoding="utf-8")
        put(path, replacement)
        outcome = term.send("y", "Extension changed during approval")
        term.expect()
        assert len(packets) == 4, outcome
        put(path, original)

    suggest("Check CSV imports during review")
    stale_send(skill, content + "_SWAPPED")
    assert "AUDIT_TARGET stale.ts" in term.send("/audit stale.ts", "y/N")
    stale_send(commands / "audit.json", '{"version":1,"parameters":["file"],"resources":[]}')
    assert "SQL_GUIDE books in x.sql" in term.send("/skills user:jade books x.sql", "y/N")
    stale_send(home / "skills/jade/SKILL.md", "replaced")

    term.send("/plan", '"mode": "plan"')
    term.expect()
    assert "CSV_GUIDE" in term.send("/skills assign plan project:opal", "y/N")
    term.send("y", "project:opal")
    term.expect()
    assert "CSV_GUIDE" in term.send("/delegate plan Read data", "y/N")
    assert "CSV_GUIDE" in term.send("y", "y/N")
    put(skill, content + "_SWAPPED")
    term.send("y", "Extension changed during approval")
    term.expect()
    assert len(packets) == 4
    put(skill, content)
    for mode, n in [("plan", 5), ("build", 6)]:
        task = f"Check CSV imports during {mode}"
        if mode == "plan":
            suggest("/plan " + task)
        else:
            assert "ACK_5" in term.send("/build " + task, "y/N")
            assert "CSV_GUIDE" in term.send("y", "y/N")
        assert len(packets) == n - 1
        term.enter("y")
        transmit(n, task)
        assert sum("CSV_GUIDE" in m["content"] for m in packets[-1]["messages"]) == 1
    term.finish()
    assert len(packets) == 6
    for denied in ("refused.ts", "EXIT_OVERRIDE", "CSV_GUIDE_SWAPPED"):
        assert denied not in str(packets), denied
    with closing(sqlite3.connect((home / "history.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
        reviews = [json.loads(data) for data, in db.execute(
            "SELECT data FROM events WHERE type='extension.review' ORDER BY seq")]
    assert [(r["source"], r["decision"]) for r in reviews] == [
        ("project:audit", "approved"), ("project:audit", "declined"),
        ("project:opal", "declined"), ("project:opal", "blocked"),
        ("project:opal", "approved"), ("user:jade", "approved"),
        ("project:opal", "approved"), ("project:opal", "blocked"),
        ("project:audit", "approved"), ("project:audit", "blocked"),
        ("user:jade", "approved"), ("user:jade", "blocked"),
        ("project:opal", "approved"), ("project:opal", "approved")
    ], reviews
    for approved, blocked in zip(reviews[6:12:2], reviews[7:12:2]):
        assert blocked["stage"] == "dispatch"
        assert blocked["digest"] == approved["digest"]
    assert "CSV_GUIDE" not in str(reviews) and "report.ts" not in str(reviews)
    print(f"PASS F134 F135 F138 F139 ConPTY, {len(packets)} requests, {len(reviews)} reviews")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    with tempfile.TemporaryDirectory(prefix="dt-extensions-") as directory, ExitStack() as stack:
        check(Path(directory), stack)
