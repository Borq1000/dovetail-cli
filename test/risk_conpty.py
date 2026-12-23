"""Windows ConPTY integration. Requires pywinpty and a trusted local python:3.11-slim Docker image."""
import os
import sqlite3
from contextlib import closing
import json
from pathlib import Path
import tempfile
import time
from winpty import PtyProcess


def exercise(temp):
    repo = Path(__file__).resolve().parents[1]
    node = repo / "node_modules/node/bin/node.exe"
    cli = repo / "dist/src/cli.js"
    assert node.is_file() and cli.is_file(), "Build before running"
    root, home = temp / "project", temp / "state"
    home.mkdir()
    module = root / "src"
    module.mkdir(parents=True)
    source = module / "app.py"
    source.write_text("answer=1\n", encoding="utf-8")
    tests = root / "test_app.py"
    tests.write_text(
        'import unittest\nfrom src.app import answer\n'
        'class Case(unittest.TestCase):\n def test_valid(self):\n'
        '  print("RESULT_MARKER_%s" % answer)\n  self.assertGreater(answer,0)\n',
        encoding="utf-8")
    keys = ("PATH", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR", "ProgramFiles",
            "LOCALAPPDATA", "APPDATA", "USERPROFILE", "HOME")
    env = {k: os.environ[k] for k in keys if k in os.environ}
    env.update(TEMP=str(temp), TMP=str(temp), DOVETAIL_HOME=str(home),
               DOVETAIL_SANDBOX_IMAGE="python:3.11-slim",
               TERM="xterm-256color", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="NUL")
    process = PtyProcess.spawn([str(node), str(cli), "--mode", "build", "--permissions", "auto", "--plain"],
                               cwd=str(root), env=env, dimensions=(40, 200))
    process.fileobj.settimeout(45)
    pending = ""

    def enter(value):
        process.write(value)
        time.sleep(0.1)
        process.write("\r")

    def wait(marker):
        nonlocal pending
        try:
            while marker not in pending:
                pending += process.read(8192)
        except Exception as exc:
            raise TimeoutError(ascii((marker, pending[-500:]))) from exc
        pending = pending.split(marker, 1)[1]

    run = "/test python3 -m unittest test_app.Case.test_valid"
    try:
        wait("›")
        enter("/trust on")
        wait("y/N")
        enter("y")
        wait('"trusted": true')
        enter("/build")
        wait('"mode": "build"')
        enter(run)
        wait("Auto • high")
        wait("edit изменить")
        enter("edit")
        wait("Поля JSON")
        enter('{"argv":["-m","unittest"]}')
        wait("Revised action")
        wait("Auto • medium")
        wait("y/N")
        enter("n")
        wait("Permission required")
        enter(run)
        wait("Auto • high")
        wait("y/N")
        enter('edit {"argv":["-m","unittest"]}')
        wait("Revised action")
        wait("Auto • medium")
        wait("y/N")
        enter("y")
        wait("RESULT_MARKER_1")
        enter("/approvals history")
        wait('"decision": "revise"')
        wait('"decision": "refused"')
        wait('"decision": "revise"')
        wait('"decision": "approved"')
        enter("/exit")
        for _ in range(120):
            if not process.isalive():
                break
            time.sleep(.05)
        assert not process.isalive()
        with closing(sqlite3.connect(f"file:{home.as_posix()}/history.sqlite?mode=ro", uri=True)) as db:
            approvals = [json.loads(data) for data, in db.execute(
                "SELECT data FROM events WHERE type='operation.approved'")]
            commands = [event["args"]["spec"]["argv"] for event in approvals
                        if "spec" in event.get("args", {})]
            assert commands == [["-m", "unittest"]], commands
        print("PASS ConPTY Docker: operator revision, reclassification, second confirmation and redacted history")
    finally:
        process.close(force=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as parent:
        exercise(Path(parent))