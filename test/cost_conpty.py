"""F270/F271. Windows ConPTY, linked CLI writers, synthetic loopback only."""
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
node = repo / "node_modules/node/bin/node.exe"
cli = repo / "dist/src/cli.js"


def check(temp):
    root, home = temp / "project", temp / "state"
    root.mkdir()
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "WINDIR", "PATHEXT") if k in os.environ}
    env.update(DOVETAIL_HOME=str(home), TEMP=str(temp), TMP=str(temp),
               HOME=str(temp), USERPROFILE=str(temp), TERM="xterm-256color")
    subprocess.run([node, cli, "trust", "--root", "."], cwd=root, env=env, check=True,
                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
    sent = []
    waiting, started, release = threading.Event(), threading.Event(), threading.Event()
    retrying, finish = threading.Event(), threading.Event()

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            sent.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            if len(sent) in (1, 2, 4, 6):
                self.send_response(429)
                self.send_header("x-ratelimit-remaining-requests", "0")
                self.send_header("retry-after", "2" if len(sent) == 1 else "0")
                self.end_headers()
                waiting.set()
                return
            if len(sent) == 7:
                retrying.set()
                assert finish.wait(25), "cancel was not delivered"
                return
            started.set()
            assert release.wait(25), "peer did not check budget"
            self.send_response(503)
            self.send_header("x-ratelimit-remaining-requests", "8")
            self.end_headers()

    @contextmanager
    def terminal(*args):
        process = PtyProcess.spawn([str(node), str(cli), *args, "--plain"],
                                    cwd=str(root), env=env, dimensions=(45, 200))
        process.fileobj.settimeout(15)
        pending = ""

        def command(text, marker):
            nonlocal pending
            if text:
                process.write(text)
                time.sleep(.09)
                if text != "\x03":
                    process.write("\r")
            try:
                while marker not in pending:
                    pending += process.read(8192)
            except Exception as exc:
                raise TimeoutError(ascii((text, marker, pending[-900:]))) from exc
            end = pending.index(marker) + len(marker)
            seen, pending = pending[:end], pending[end:]
            return seen

        try:
            command("", "›")
            yield command
            process.write("/exit")
            time.sleep(.09)
            process.write("\r")
            for _ in range(120):
                if not process.isalive():
                    break
                time.sleep(.05)
            assert not process.isalive()
        finally:
            process.close(force=True)

    def query(sql):
        with closing(sqlite3.connect(f"file:{home.as_posix()}/history.sqlite?mode=ro", uri=True)) as db:
            return db.execute(sql).fetchall()

    with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        target = dict(baseURL=f"http://127.0.0.1:{server.server_port}", model="local", protocol="chat-completions")
        profile = dict(**target, provider="custom", capabilities=dict(streaming="no", tools="yes"),
                       tariff=dict(currency="USD", input=2, output=4, cached=1, cacheWrite=3,
                                   version="fixture", source="fixture",
                                   ceiling=dict(**target, maxRequestMicros=100000, expiresAt="2099-01-01T00:00:00Z")))
        (home / "profiles.json").write_text(json.dumps(dict(version=1, defaultProfile="local",
                                                             profiles=dict(local=profile))), encoding="utf-8")
        try:
            with terminal("--mode", "ask", "--strict-budget", "--max-cost", "0.1", "--currency", "USD") as main:
                session, = query("SELECT id FROM sessions")[0]
                main("/limits 3 4 5", '"timeoutMs": 300000')
                main("cancel-before-retry", "N отказ")
                main("y", "")
                assert waiting.wait(10)
                time.sleep(.3)
                main("\x03", '"remainingMicros": 100000')
                assert len(sent) == 1
                with terminal("resume", session) as peer:
                    peer("/fork", '"readOnly": false')
                    peer("/limits", '"timeoutMs": 300000')
                    main("held-request", "N отказ")
                    main("y", "")
                    assert started.wait(10)
                    peer("competing-request", "N отказ")
                    peer("y", "Budget exhausted")
                    peer("/budget", '"remainingMicros": 0')
                    assert len(sent) == 3 and sent[1] == sent[2]
                    release.set()
                    main("", '"pending": 1')
                    main("/limits", '"x-ratelimit-remaining-requests": "8"')
                    peer("/limits", '"lastProviderRateLimits": "unknown"')
                    charge, = query("SELECT id FROM ledger WHERE finished IS NULL")[0]
                    main("/cost", charge)
            with terminal("resume", session) as resumed:
                resumed("/limits", '"lastProviderRateLimits": "unknown"')
                reconcile = "/cost reconcile " + charge + " 120 10 30 3 10"
                for answer, expected in (("n", "›"), ("y", '"costMicros": 260'), ("y", "No pending reservation")):
                    resumed(reconcile, "без секретов")
                    resumed("test receipt 42", "y/N")
                    resumed(answer, expected)
                    if answer == "n":
                        assert query("SELECT count(*) FROM ledger WHERE finished IS NULL") == [(1,)]
                resumed("/budget", '"remainingMicros": 99740')
            assert len(sent) == 3
            assert query("SELECT count(*) FROM events WHERE type='charge.reconciled'") == [(1,)]
            assert query("SELECT cost, reserved FROM ledger ORDER BY rowid") == [(0, 100000), (260, 100000)]
            actual, meta = query("SELECT actual,meta FROM ledger WHERE cost=260")[0]
            assert json.loads(actual) == dict(input=120, output=10, cached=30, reasoning=3, cacheWrite=10)
            assert json.loads(meta)["retries"] == 1
            with terminal("--mode", "ask", "--strict-budget", "--max-cost", "0.1", "--currency", "USD") as probe:
                probe("/doctor --probe", "y/N")
                probe("y", "HTTP 503")
                report = probe("/usage", '"reservedMicros": 100000')
                assert len(sent) == 5 and sent[3] == sent[4]
                for item in ('"httpAttempts": 2', '"retries": 1', '"errors": 1', '"pending": 1', '"input": null'):
                    assert item in report, (item, report)
            with terminal("--mode", "ask", "--strict-budget", "--max-cost", "0.1", "--currency", "USD") as cancel:
                cancel("cancel-after-retry", "N отказ")
                cancel("y", "")
                assert retrying.wait(10)
                interrupted = cancel("\x03", '"remainingMicros": 0')
                finish.set()
                assert len(sent) == 7 and sent[5] == sent[6]
                for item in ('"httpAttempts": 2', '"retries": 1', '"errors": 1', '"pending": 1',
                             '"input": null', '"reservedMicros": 100000'):
                    assert item in interrupted, (item, interrupted)
            print("PASS F270 F271 ConPTY: 7 POSTs, 4 reservations, 1 manual settlement, 260 micros")
        finally:
            finish.set()
            release.set()
            server.shutdown()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as path:
        check(Path(path))
