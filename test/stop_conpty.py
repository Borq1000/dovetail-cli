"""F039. A live Docker process tree and a sibling approval in one Windows CLI."""
from contextlib import ExitStack, suppress
import _winapi
import json
from pathlib import Path
import re
import subprocess
import unittest

from a16_conpty import CLI, NODE, Terminal
from a20_conpty import DOCKER, IMAGE, TREE, until
from acceptance_conpty import journal, project, snapshot


def receipt(temp):
    for path in temp.glob("dovetail-copy-*/docker-*.cid"):
        try:
            cid = path.read_text().strip()
        except PermissionError:
            continue  # Docker is still writing the receipt.
        if re.fullmatch("[a-f0-9]{64}", cid):
            return path, cid


def close_terminal(term, temp):
    # Give a live CLI a chance to clean up its own container on assertion
    # failures. Normal runs have already verified cleanup and exited.
    if term.proc.pty.isalive():
        with suppress(EOFError, OSError, TimeoutError):
            term.proc.write("\x03")
            until(lambda: not list(temp.glob("dovetail-copy-*")), 15)
    term.proc.close(force=True)


class StopWorker(unittest.TestCase):
    def test_F039(self):
        for plain in (False, True):
            with self.subTest(plain=plain):
                self.exercise(plain)

    def observe_tree(self, temp, image, docker):
        path, cid = until(lambda: receipt(temp))
        until(lambda: docker("container", "inspect", cid, "--format", "{{.State.Running}}") == "true")

        def ready():
            top = docker("top", cid, "-eo", "pid,ppid,args")
            rows = re.findall(r"(\d+)\s+(\d+)\s+\S*node tree\.cjs (\w+)", top)
            if len(rows) == 3:
                return {role: (pid, parent) for pid, parent, role in rows}

        tree = until(ready)
        self.assertEqual(len({pid for pid, _ in tree.values()}), 3)
        self.assertEqual(tree["grandchild"][1], tree["child"][0])
        self.assertEqual(tree["child"][1], tree["parent"][0])
        info, = json.loads(docker("container", "inspect", cid))
        self.assertEqual(info["State"]["Pid"], int(tree["parent"][0]))
        self.assertEqual(info["Image"], image)
        self.assertEqual(info["HostConfig"]["NetworkMode"], "none")
        nonce = info["Config"]["Labels"]["io.dovetail.nonce"]
        self.assertEqual(path.name, "docker-" + nonce + ".cid")
        self.assertRegex(nonce, r"^[a-f0-9-]{36}$")
        return tree, path, cid

    def observe_client(self, cli_pid, path, shell, command, stack):
        # The worker's operation journal is private to the worker. Locate the
        # Windows Docker client by CLI parent and exact receipt, then pin it.
        pid = int(command(shell, "-NoProfile", "-NonInteractive", "-Command",
                          f'Get-CimInstance Win32_Process -Filter "ParentProcessId={cli_pid} '
                          f'AND Name=\'docker.exe\'" | Where-Object CommandLine -Like "*{path.name}*" '
                          '| Select-Object -ExpandProperty ProcessId'))
        handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
        stack.callback(_winapi.CloseHandle, handle)
        self.assertEqual(_winapi.WaitForSingleObject(handle, 0), _winapi.WAIT_TIMEOUT)
        return handle

    def exercise(self, plain):
        steps = [
            ("run_process", {"executable": "node", "argv": ["tree.cjs", "parent"]}),
            ("test", {"executable": "node", "argv": ["--test", "sibling.test.cjs"]}),
        ]
        with project(steps) as (root, home, env, requests, _, _), ExitStack() as stack:
            env["DOVETAIL_SANDBOX_IMAGE"] = IMAGE

            def command(*args):
                return subprocess.check_output(args, cwd=root, env=env, text=True,
                                               timeout=15, creationflags=subprocess.CREATE_NO_WINDOW).strip()

            host = command(DOCKER, "context", "inspect", "--format", "{{.Endpoints.docker.Host}}")
            self.assertRegex(host, r"^npipe:////\./pipe/[-\w/.]+$")

            def docker(*args):
                return command(DOCKER, "--host", host, *args)

            image = docker("image", "inspect", IMAGE, "--format", "{{.Id}}")
            command("git", "init", "--template=", "-q")
            (root / "tree.cjs").write_text(TREE, encoding="utf-8")
            (root / "sibling.test.cjs").write_text(
                'require("node:test")("F039_SIBLING_OK", () => {});\n', encoding="utf-8")
            before = snapshot(root)
            profiles = home / "profiles.json"
            profile = json.loads(profiles.read_text())["profiles"]["qa"]
            profiles.write_text(json.dumps({
                "version": 1, "defaultProfile": "left",
                "profiles": {name: dict(profile, model=name) for name in ("left", "right")},
            }), encoding="utf-8")
            (home / "settings.json").write_text(json.dumps({
                "processRules": [dict(args, tool=name, decision="ask" if name == "test" else "allow")
                                 for name, args in steps],
            }), encoding="utf-8")
            cmd = [NODE, CLI, "--mode", "build", "--permissions", "workspace"]
            if plain:
                cmd.append("--plain")
            term = Terminal(cmd, root, env)
            stack.callback(close_terminal, term, home.parent)
            term.expect()
            term.send("/compare left,right Inspect the sample project", "[y/N]")
            term.send("y", "sibling.test.cjs")
            term.expect("[y/N]")
            # The loopback fixture assigns roles by arrival order, independent of
            # which worker the scheduler started first. Resolve IDs from SQLite.
            first, second = [request["model"] for request in requests]
            self.assertEqual({first, second}, {"left", "right"})
            members = {m["profile"]: m for m in journal(home, "runtime.member")}
            target, sibling = members[first]["id"], members[second]["id"]
            tree, path, cid = self.observe_tree(home.parent, image, docker)
            shell = Path(env["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
            handle = self.observe_client(term.proc.pid, path, shell, command, stack)
            separator = "  " if plain else " "
            term.send(separator.join(["/agent", target, "stop"]), "sibling.test.cjs")
            term.expect("[y/N]")
            stopped = until(lambda: next((m for m in journal(home, "runtime.member")
                                         if m["id"] == target and m.get("ended")), None))
            self.assertEqual(stopped["state"], "cancelled")
            self.assertEqual(stopped["attempt"], members[first]["attempt"])
            self.assertEqual(stopped["requests"], 1)
            self.assertEqual(_winapi.WaitForSingleObject(handle, 0), _winapi.WAIT_OBJECT_0)
            self.assertEqual(docker("ps", "-aq", "--no-trunc", "--filter", "id=" + cid), "")
            self.assertFalse(path.parent.exists())
            self.assertEqual(journal(home, "runtime.approval"), [])
            self.assertEqual(len(requests), 2)
            term.send("y", "Номера совместимых")
            term.proc.write("\r")
            term.expect("No patch applied")
            term.expect()
            term.finish()
            self.assertEqual([r["model"] for r in requests], [first, second, second])
            result, = [m for m in requests[2]["messages"] if m["role"] == "tool"]
            self.assertEqual(result["tool_call_id"], "action_1")
            self.assertIn("F039_SIBLING_OK", result["content"])
            approval, = journal(home, "runtime.approval")
            self.assertEqual((approval["agent"], approval["effect"], approval["decision"]),
                             (sibling, "process", "approved"))
            cancelled, = [json.loads(e["detail"]) for e in journal(home, "runtime.activity")
                          if e["id"] == target and e["type"] == "tool.result"]
            self.assertEqual((cancelled["code"], cancelled["cancelled"], cancelled["timedOut"]),
                             (130, True, False))
            finished, = [m for m in journal(home, "runtime.member") if m["id"] == sibling and m.get("ended")]
            self.assertEqual(finished["attempt"], members[second]["attempt"])
            self.assertEqual(finished["state"], "awaiting_confirmation")
            self.assertEqual(finished["requests"], 2)
            self.assertEqual(finished["summary"], "Done")
            candidates = {c["agent"]: c for c in journal(home, "worker.candidate")}
            self.assertEqual(candidates[target]["code"], 130)
            check, = candidates[sibling]["checks"]
            self.assertEqual(check["exitCode"], 0)
            self.assertIn("F039_SIBLING_OK", check["summary"])
            self.assertEqual(snapshot(root), before)
            self.assertFalse(list(home.parent.glob("dovetail-copy-*")))
            self.assertFalse(list(home.parent.glob("dovetail-compare-*")))
            print("PASS F039", "plain" if plain else "rich", image[:19],
                  tree, target, "130,", sibling, finished["state"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
