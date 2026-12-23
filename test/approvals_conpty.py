"""Windows ConPTY integration. Requires pywinpty and a trusted local python:3.11-slim Docker image."""
import os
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
    process = PtyProcess.spawn([str(node), str(cli), "--mode", "build", "--permissions", "ask", "--plain"],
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

    run = "/test python3 -m unittest"
    try:
        wait("›")
        enter("/trust on")
        wait("y/N")
        enter("y")
        wait('"trusted": true')
        enter("/build")
        wait('"mode": "build"')
        enter(run)
        wait("task до конца")
        enter("project src/app.py")
        wait("RESULT_MARKER_1")
        source.write_text("answer=2\n", encoding="utf-8")
        enter(run)
        wait("Повтор по правилу")
        wait("RESULT_MARKER_2")
        enter("/approvals")
        wait('"remaining": 19')
        tests.write_text(tests.read_text(encoding="utf-8") + "# changed\n", encoding="utf-8")
        enter(run)
        wait("task до конца")
        enter("n")
        wait("Permission required")
        enter("/approvals revoke all")
        wait('"revoked": 1')
        enter("/exit")
        for _ in range(120):
            if not process.isalive():
                break
            time.sleep(.05)
        assert not process.isalive()
        print("PASS ConPTY Docker: project rule reused for src/app.py, test change required consent, revoked")
    finally:
        process.close(force=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as parent:
        exercise(Path(parent))