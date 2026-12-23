"""A16 Windows acceptance. Build the CLI first. Requires pywinpty and Git."""

import json
import os
from pathlib import Path
import re
import select
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import ExitStack, closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from winpty import Backend, PtyProcess

ROOT = Path(__file__).resolve().parents[1]
NODE = str(ROOT / "node_modules/node/bin/node.exe")
CLI = str(ROOT / "dist/src/cli.js")
ANSI = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*\x07)")
IDLE = "›"
QUESTION = "\n?"


class Terminal:
    def __init__(self, command, cwd, env):
        self.proc = PtyProcess.spawn(
            command, cwd=str(cwd), env=env, dimensions=(70, 200), backend=Backend.ConPTY
        )
        self.output = ""

    def expect(self, marker=IDLE):
        end = time.monotonic() + 30
        while marker not in self.output:
            if not select.select([self.proc], [], [], max(0, end - time.monotonic()))[0]:
                raise AssertionError(f"Waiting for {marker!r} in {self.output[-1800:]!r}")
            self.output = ANSI.sub("", self.output + self.proc.read(8192))
        prefix, _, self.output = self.output.partition(marker)
        if os.getenv("A16_TRACE"):
            print(prefix, flush=True)
        return prefix

    def enter(self, command):
        self.proc.write(command)
        self.expect(command)  # A single chunk with CR would count as pasted text.
        self.proc.write("\r")

    def send(self, command, marker=IDLE):
        self.enter(command)
        return self.expect(marker)

    def finish(self):
        self.enter("/exit")
        end = time.monotonic() + 20
        # PtyProcess.isalive() in 3.1.2 marks exited processes closed,
        # skipping socket cleanup in close(). Poll the native PTY instead.
        while self.proc.pty.isalive() and time.monotonic() < end:
            time.sleep(0.05)
        if self.proc.pty.isalive() or self.proc.exitstatus != 0:
            raise AssertionError(f"CLI did not exit cleanly: {self.proc.exitstatus}")


class A16(unittest.TestCase):
    def test_worktrees(self):
        with tempfile.TemporaryDirectory(prefix="dt A16 ") as tmp, ExitStack() as stack:
            self.scenario(Path(tmp), stack)

    def scenario(self, tmp, stack):
        home, a, b = tmp / "state", tmp / "one", tmp / "two"
        home.mkdir()
        a.mkdir()
        env = {
            k: os.environ[k]
            for k in ("PATH", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR")
            if k in os.environ
        }
        env.update(
            TEMP=str(tmp),
            TMP=str(tmp),
            DOVETAIL_HOME=str(home),
            DT_FIXTURE="local-fixture",
            GIT_CONFIG_GLOBAL="NUL",
            GIT_CONFIG_NOSYSTEM="1",
        )

        def git(*args):
            subprocess.run(["git", *args], env=env, cwd=a, check=True, timeout=15)

        git("init", "--quiet", "--template=")
        (a / "marker.txt").write_text("attachmentPrimary", encoding="utf-8")
        git("add", "marker.txt")
        git(
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@localhost",
            "commit",
            "--quiet",
            "-m",
            "fixture",
        )
        git("worktree", "add", "--quiet", "--detach", str(b), "HEAD")
        (b / "marker.txt").write_text("attachmentSecondary", encoding="utf-8")
        bodies = []
        pending, cancelled = threading.Event(), threading.Event()

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"])).decode()
                bodies.append(body)
                if "waitForCancel" in body and not pending.is_set():
                    self.connection.settimeout(60)
                    pending.set()
                    try:
                        if not self.connection.recv(1):
                            cancelled.set()
                    except ConnectionResetError:
                        cancelled.set()
                    return
                response = json.dumps(
                    {
                        "choices": [
                            {
                                "message": {"role": "assistant", "content": "localAnswer"},
                                "finish_reason": "stop",
                            }
                        ],
                        "usage": {"prompt_tokens": 30, "completion_tokens": 10},
                    }
                ).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(response)))
                self.end_headers()
                self.wfile.write(response)

        server = stack.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Handler))
        profile = dict(
            provider="custom",
            model="fixture",
            protocol="chat-completions",
            baseURL=f"http://127.0.0.1:{server.server_port}/v1",
            apiKeyEnv="DT_FIXTURE",
            capabilities=dict(streaming="no", tools="yes", contextTokens=65536),
        )
        (home / "profiles.json").write_text(
            json.dumps({"version": 1, "defaultProfile": "local", "profiles": {"local": profile}}),
            encoding="utf-8",
        )
        for tree in (a, b):
            subprocess.run(
                [NODE, CLI, "trust", "--root", str(tree)], env=env, cwd=tree, check=True, timeout=15
            )
        threading.Thread(target=server.serve_forever, daemon=True).start()
        stack.callback(server.shutdown)
        cmd = [NODE, CLI, "--plain"]
        one = Terminal(cmd, a, env)
        stack.callback(one.proc.close, force=True)
        # Keep the second pseudoconsole while switching from worktree B to A.
        switch = (
            "import sys,subprocess; cmd=sys.argv[2:]; "
            "subprocess.run(cmd,check=True); "
            "subprocess.run(cmd,cwd=sys.argv[1],check=True)"
        )
        two = Terminal([sys.executable, "-I", "-c", switch, str(a), *cmd], b, env)
        stack.callback(two.proc.close, force=True)
        one.expect()
        two.expect()
        uri = (home / "history.sqlite").as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True)) as db:
            self.exercise(one, two, a, b, db, bodies, pending, cancelled)

    def status(self, text, tree, read_only=False):
        result = json.JSONDecoder().raw_decode(text[text.index("{") :])[0]
        self.assertEqual(Path(result["root"]), tree)
        self.assertIs(result["session"]["readOnly"], read_only)
        self.assertEqual(result["permission"], "ask")
        return result["session"]["id"]

    def exercise(self, one, two, a, b, db, bodies, pending, cancelled):
        for terminal, tree, name in [(one, a, "Primary"), (two, b, "Secondary")]:
            self.assertIn("attachment" + name, terminal.send("/add marker.txt"))
            self.assertIn("workspace", terminal.send("/ask question" + name, QUESTION))
            self.assertIn("localAnswer", terminal.send("workspace"))
            self.assertIn("attachment" + name, bodies[-1])
            self.assertIn("question" + name, bodies[-1])
        sid = self.status(one.send("/status"), a)
        other = self.status(two.send("/status"), b)
        self.assertNotEqual(sid, other)
        self.assertNotIn("Primary", bodies[1])
        self.assertNotIn("Secondary", bodies[0])

        def owner(session):
            return db.execute("SELECT pid, owner FROM sessions WHERE id=?", (session,)).fetchone()

        def journal():
            return db.execute(
                "SELECT seq, type, data FROM events WHERE session=? ORDER BY seq", (sid,)
            ).fetchall()

        writer = owner(sid)
        self.assertEqual(writer[0], one.proc.pid)
        self.assertTrue(writer[1])

        # Exercise two distinct privileges before switching sessions.
        self.assertIn('"permission": "workspace"', two.send("/permissions workspace"))
        one.send("/build")
        one.send("/init", QUESTION)
        self.assertIn("session", one.send("y", QUESTION))
        one.send("session")
        self.assertIn('"scope": "session"', one.send("/approvals"))
        (a / "AGENTS.md").unlink()
        for terminal, tree, original in [(one, a, sid), (two, b, other)]:
            fresh = self.status(terminal.send("/clear"), tree)
            self.assertNotEqual(fresh, original)
            ctx = terminal.send("/context")
            self.assertIn('"history": 0', ctx)
            self.assertIn('"attachments": []', ctx)
            self.assertIn('"rules": []', terminal.send("/approvals"))
            self.assertEqual(owner(original), (None, None))
            restored = terminal.send("/resume --last")
            self.assertEqual(self.status(restored, tree), original)
            self.assertIn("questionPrimary" if tree == a else "questionSecondary", restored)
            self.assertEqual(owner(fresh), (None, None))
        self.assertIn("No matching session", two.send("/resume " + sid))
        self.assertEqual(self.status(two.send("/status"), b), other)
        self.assertEqual(writer, owner(sid))
        self.assertIn('"rules": []', one.send("/approvals"))
        one.send("/init", QUESTION)
        self.assertIn("session", one.send("y", QUESTION))
        one.send("n")
        self.assertFalse((a / "AGENTS.md").exists())
        self.assertIn("workspace", one.send("/ask waitForCancel", QUESTION))
        one.enter("y")
        self.assertTrue(pending.wait(20))
        self.assertIn("questionPrimary", bodies[-1])
        self.assertNotIn("questionSecondary", bodies[-1])
        self.assertNotIn("attachmentPrimary", bodies[-1])

        # Switch only terminal two. Terminal one still owns a live HTTP call.
        two.send("/exit")
        initial = self.status(two.send("/status"), a)
        contender = owner(initial)
        self.assertNotEqual(contender[0], writer[0])
        self.assertNotEqual(contender[1], writer[1])
        self.assertTrue(all(contender))
        before = journal()
        self.assertEqual(self.status(two.send("/resume --last"), a, True), sid)
        self.assertIn("Read-only session", two.send("/rename blocked"))
        self.assertIn("Read-only session", two.send("blockedPrompt"))
        self.assertEqual(len(bodies), 3)
        self.assertEqual(owner(initial), (None, None))
        self.assertEqual(owner(sid), writer)
        self.assertEqual(before, journal())

        # Interrupting a turn must keep the writer until its process exits.
        one.proc.write("\x03")
        self.assertIn('"status": "cancelled"', one.expect())
        self.assertTrue(cancelled.wait(5))
        self.assertEqual(owner(sid), writer)
        statuses = [
            json.loads(data)["status"]
            for _, kind, data in journal()
            if kind == "runtime.strategyEnd"
        ]
        self.assertEqual(statuses, ["completed", "cancelled"])
        self.assertEqual(self.status(one.send("/status"), a), sid)
        one.finish()
        self.assertEqual(owner(sid), (None, None))
        restored = two.send("/resume --last")
        self.assertEqual(self.status(restored, a), sid)
        self.assertIn("waitForCancel", restored)
        self.assertEqual(owner(sid), contender)
        self.assertIn('"name": "transferred"', two.send("/rename transferred"))
        self.assertEqual(
            db.execute("SELECT name FROM sessions WHERE id=?", (sid,)).fetchone(), ("transferred",)
        )
        self.assertNotIn("blockedPrompt", str(journal()))

        # Verify the serialized HTTP payload as well as /context.
        fresh = self.status(two.send("/clear"), a)
        self.assertNotEqual(fresh, sid)
        self.assertIn("workspace", two.send("/ask freshOnly", QUESTION))
        self.assertIn("localAnswer", two.send("y"))
        self.assertEqual(len(bodies), 4)
        self.assertIn("freshOnly", bodies[-1])
        for token in (
            "questionPrimary",
            "questionSecondary",
            "waitForCancel",
            "attachmentPrimary",
            "attachmentSecondary",
            "localAnswer",
        ):
            self.assertNotIn(token, bodies[-1])
        two.finish()
        self.assertEqual(
            db.execute(
                "SELECT COUNT(*) FROM sessions " "WHERE owner IS NOT NULL OR pid IS NOT NULL"
            ).fetchone(),
            (0,),
        )
        self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])


if __name__ == "__main__":
    unittest.main()
