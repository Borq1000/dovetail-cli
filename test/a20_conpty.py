"""A20. Built CLI on Windows, pywinpty, local Docker Desktop node:24-bookworm."""
from contextlib import closing, contextmanager
import _winapi
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import time
import unittest

from winpty import Backend, PtyProcess

from acceptance_conpty import CLI, NODE, journal, project, snapshot

IMAGE = "node:24-bookworm"
TASK = "Observe the A20_TREE job."
TREE = """const {spawn} = require("node:child_process");
const next = {parent: "child", child: "grandchild"}[process.argv[2]];
if (next) spawn(process.execPath, ["tree.cjs", next], {stdio: "inherit"});
setTimeout(() => {}, 60000);
"""
DOCKER = Path(os.environ["ProgramFiles"]) / "Docker/Docker/resources/bin/docker.exe"


def until(check, timeout=30):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if result := check():
            return result
        time.sleep(.15)
    raise TimeoutError(check.__name__)


@contextmanager
def visit(root, env, *args):
    proc = PtyProcess.spawn([str(NODE), str(CLI), *args, "--permissions", "ask", "--plain"],
                            cwd=str(root), env=env, dimensions=(45, 200),
                            backend=str(Backend.ConPTY))
    proc.fileobj.settimeout(40)
    pending = ""

    def wait(marker):
        nonlocal pending
        deadline = time.monotonic() + 40
        try:
            while marker not in pending:
                if time.monotonic() >= deadline:
                    raise TimeoutError
                pending += proc.read(8192)
        except Exception as exc:
            raise TimeoutError(ascii((marker, pending[-1600:]))) from exc
        seen, pending = pending.split(marker, 1)
        return seen

    def enter(value):
        proc.write(value)
        if value != "\x03":
            # Never coalesce the line and Enter into a bracketless paste.
            wait("? " + value if value in ("workspace", "y") else value)
            proc.write("\r")

    try:
        boot = wait("›")
        yield enter, wait, boot
        enter("/exit")
        until(lambda: not proc.pty.isalive(), 8)
    finally:
        proc.close(force=True)


class Interrupt(unittest.TestCase):
    def interrupt_tree(self, home, docker, image, enter, wait):
        def receipt():
            files = list(home.parent.glob("dovetail-copy-*/docker-*.cid"))
            if files:
                try:
                    cid = files[0].read_text().strip()
                except PermissionError:  # docker.exe may still be writing
                    return None
                if re.fullmatch("[a-f0-9]{64}", cid):
                    return cid

        cid = until(receipt)
        process, = journal(home, "operation.process")

        until(lambda: docker("container", "inspect", cid,
                             "--format", "{{.State.Running}}") == "true")

        def ready():
            top = docker("top", cid, "-eo", "pid,ppid,args")
            rows = re.findall(r"(\d+)\s+(\d+)\s+\S*node tree\.cjs (\w+)", top)
            tree = {role: (pid, parent) for pid, parent, role in rows}
            if len(tree) == 3:
                return tree

        tree = until(ready)
        self.assertEqual(len({pid for pid, _ in tree.values()}), 3)
        self.assertEqual(tree["grandchild"][1], tree["child"][0])
        self.assertEqual(tree["child"][1], tree["parent"][0])
        info, = json.loads(docker("container", "inspect", cid))
        self.assertEqual(info["Name"], "/" + process["container"])
        self.assertEqual(info["Image"], image)
        self.assertEqual(info["HostConfig"]["NetworkMode"], "none")
        self.assertTrue(info["State"]["Running"])
        self.assertEqual(info["State"]["Pid"], int(tree["parent"][0]))
        # Hold the original Windows process handle across Ctrl+C to avoid PID reuse.
        handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, process["pid"])
        try:
            self.assertEqual(_winapi.WaitForSingleObject(handle, 0), _winapi.WAIT_TIMEOUT)
            enter("\x03")
            wait('"status": "paused"')
            wait("›")
            self.assertEqual(_winapi.WaitForSingleObject(handle, 0), _winapi.WAIT_OBJECT_0)
        finally:
            _winapi.CloseHandle(handle)

        self.assertEqual(docker("ps", "-aq", "--no-trunc", "--filter", "id=" + cid), "")
        self.assertFalse(list(home.parent.glob("dovetail-copy-*")))
        return tree

    def test_A20(self):
        action = ("run_process", {"executable": "node", "argv": ["tree.cjs", "parent"]})
        with project([action]) as (root, home, env, requests, _, _):
            env["DOVETAIL_SANDBOX_IMAGE"] = IMAGE
            (root / "tree.cjs").write_text(TREE, encoding="utf-8")
            (root / "follow.test.cjs").write_text(
                'require("node:test")("A20_FOLLOW_OK", () => {});\n', encoding="utf-8")
            before = snapshot(root)

            def command(*args):
                return subprocess.check_output([DOCKER, *args], env=env, cwd=root,
                                               text=True, timeout=15).strip()

            host = command("context", "inspect", "--format", "{{.Endpoints.docker.Host}}")
            self.assertRegex(host, r"^npipe:////\./pipe/[-\w/.]+$")

            def docker(*args):
                return command("--host", host, *args)

            image = docker("image", "inspect", IMAGE, "--format", "{{.Id}}")
            with visit(root, env, "--mode", "build") as (enter, wait, _):
                enter(TASK)
                wait("workspace все разрешённые данные")
                enter("workspace")
                wait("disposable project copy")
                wait("task до конца")
                enter("y")

                tree = self.interrupt_tree(home, docker, image, enter, wait)
                self.assertEqual(len(requests), 1)
                result, = journal(home, "tool.result")
                self.assertEqual(journal(home, "state.changed")[-1]["state"], "cancelled")
                paused = journal(home, "task.queue")[-1]
                self.assertEqual(paused["state"], "paused")
                self.assertTrue(result["isolatedUnchanged"])
                exit_info = json.loads(result["content"])
                self.assertEqual(exit_info["code"], 130)
                self.assertTrue(exit_info["cancelled"])
                self.assertFalse(exit_info["timedOut"])
                self.assertFalse(result["ok"])
                enter("/test node --test follow.test.cjs")
                wait("disposable project copy")
                wait("task до конца")
                enter("y")
                wait("A20_FOLLOW_OK")
                wait("›")
                enter("/status")
                wait('"unknown": []')
                wait("›")

            db_uri = (home / "history.sqlite").as_uri() + "?mode=ro"
            with closing(sqlite3.connect(db_uri, uri=True)) as db:
                (session,), = db.execute("SELECT id FROM sessions")
                self.assertEqual(db.execute("SELECT count(*) FROM ops WHERE finished IS NULL").fetchone(), (0,))
            _, follow = journal(home, "tool.result")
            self.assertTrue(follow["ok"] and follow["isolatedUnchanged"])
            passed = json.loads(follow["content"])
            self.assertEqual(passed["code"], 0)
            self.assertIn("A20_FOLLOW_OK", passed["stdout"])
            with visit(root, env, "resume", "--last") as (enter, wait, boot):
                self.assertIn(session, boot)
                self.assertIn("A20_TREE", boot)
                enter("/goals")
                wait(paused["id"])
                wait('"state": "paused"')
                wait("›")
                self.assertEqual(len(requests), 1)
                enter("/continue")
                wait("workspace все разрешённые данные")
                enter("workspace")
                wait("Done")
                wait('"status": "awaiting_confirmation"')
                wait("›")
            self.assertEqual(len(requests), 2)
            self.assertIn("A20_TREE", json.dumps(requests[1]))
            self.assertEqual(len(journal(home, "operation.process")), 2)
            with closing(sqlite3.connect(db_uri, uri=True)) as db:
                self.assertEqual(db.execute("SELECT DISTINCT session FROM events").fetchall(), [(session,)])
            resumed, final = journal(home, "task.queue")[-2:]
            self.assertEqual((resumed["state"], final["state"]), ("active", "awaiting_confirmation"))
            self.assertEqual(resumed["id"], paused["id"])
            self.assertEqual(final["id"], paused["id"])
            self.assertEqual(snapshot(root), before)
            print("PASS A20", image[:19], tree, "Ctrl+C (130), Docker gone, /test (0), resume --last, /continue")


if __name__ == "__main__":
    unittest.main(verbosity=2)
