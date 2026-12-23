"""Windows ConPTY, local Docker python:3.11-slim, no provider calls."""
from contextlib import ExitStack, closing
import sqlite3
import subprocess
import time

from a16_conpty import CLI, NODE, Terminal
from acceptance_conpty import journal, project


WORKER = '''import os, subprocess, sys
assert os.isatty(0) and os.isatty(1)
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(300)"])
print("API_KEY=not_public_here", flush=True)
print("\\x1b[31mCOLOR\\x1b[0m", flush=True)
print("READY_" + sys.argv[1] + "_" + str(child.pid), flush=True)
while True:
    word = input()
    print("GOT_" + sys.argv[1] + "_" + word, flush=True)
'''


def check():
    with project([]) as (root, home, env, requests, _, _), ExitStack() as stack:
        (root / "worker.py").write_text(WORKER, encoding="utf-8")
        (root / "finish.py").write_text(
            'print("API_KEY=not_public_here")\nprint("JOB_DONE")\nraise SystemExit(17)\n')

        def docker(*args):
            return subprocess.check_output(["docker", *args], env=env, cwd=root,
                                           text=True, timeout=20).strip()

        def cleanup(claim):
            # Only touch our own running container with the original ID and labels.
            receipt = home / ("docker-" + claim["nonce"] + ".cid")
            if receipt.exists():
                cid = receipt.read_text().strip()
                if cid in docker("ps", "--no-trunc", "-q",
                                 "--filter", "label=io.dovetail.nonce=" + claim["nonce"],
                                 "--filter", "label=io.dovetail.scope=" + claim["owner"]).splitlines():
                    try:
                        docker("rm", "-f", cid)
                    except subprocess.CalledProcessError:
                        assert cid not in docker("ps", "--no-trunc", "-q").splitlines()

        def start(*args):
            t = Terminal([NODE, CLI, *args, "--permissions", "ask", "--plain"], root, env)
            stack.callback(t.proc.close, force=True)
            t.expect()
            return t

        def launch(key, pty=True):
            command = "--pty python3 worker.py " + key if pty else "python3 finish.py"
            term.send("/background --name " + key + " " + command, "→ main ")
            term.expect("? ")
            result = term.send("y")
            assert "running" in result, result
            claim = journal(home, "job.claim")[-1]
            stack.callback(cleanup, claim)
            assert claim["id"] in term.send("/jobs")
            return claim

        def log(key, marker):
            deadline = time.monotonic() + 40
            while time.monotonic() < deadline:
                result = term.send("/jobs log " + key)
                assert "not_public_here" not in result, result
                if marker in result:
                    return result
                time.sleep(.15)
            raise AssertionError((marker, result))

        def send(key, value):
            term.send("/jobs input " + key, "секреты. > ")
            term.proc.write(value)
            time.sleep(.2)
            term.proc.write("\r")
            term.expect()
            log(key, "GOT_" + key + "_" + value)

        term = start("--mode", "build")
        one = launch("one")
        first_log = log("one", "READY_one")
        assert "COLOR" in first_log and "\\u001b" not in first_log
        assert "already used" in term.send("/background --name one python3 worker.py one")
        send("one", "first")
        send("one", "second")
        two = launch("two")
        log("two", "READY_two")
        done = launch("done", False)
        assert "JOB_DONE" in log("done", '"code": 17')
        for key in ["one", "two"]:
            assert "detach" in term.send("/jobs detach " + key)
        term.finish()
        with closing(sqlite3.connect((home / "history.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
            session, = db.execute("SELECT session FROM events WHERE type='job.claim' LIMIT 1").fetchone()
        term = start("resume", session)
        listing = term.send("/jobs")
        for claim in [one, two, done]:
            assert claim["id"] in listing, listing
        assert listing.count('"status": "running"') == 2, listing
        # A syntactically valid CID can belong to another live task.
        cid1 = home / ("docker-" + one["nonce"] + ".cid")
        cid2 = home / ("docker-" + two["nonce"] + ".cid")
        original = cid1.read_bytes()
        try:
            cid1.write_bytes(cid2.read_bytes())
            assert "ownership mismatch" in term.send("/jobs stop one")
        finally:
            cid1.write_bytes(original)
        assert '"code": 17' in log("done", "JOB_DONE")
        log("one", "GOT_one_second")
        send("one", "third")
        send("two", "other")
        assert "cancelled" in term.send("/jobs stop one")
        assert one["container"] not in docker("ps", "--format", "{{.Names}}").splitlines()
        send("two", "still_here")
        term.send("/trust off")
        for _ in range(60):
            if two["container"] not in docker("ps", "--format", "{{.Names}}").splitlines():
                break
            time.sleep(.2)
        else:
            raise AssertionError("detached worker survived trust revocation")
        term.finish()
        assert not requests
        assert not list(home.glob("*.cid"))
        for event in journal(home, "job.finished"):
            assert "not_public_here" not in str(event)
            if event["pty"]:
                assert "archive" not in event
        print("PASS F175 F176 F177 F295 ConPTY, two named Docker PTYs, two lines, "
              "exit 17, resume, private input, individual stop, revocation")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    check()
