"""F070 interactive delegation with a real, private Git checkout and a local provider."""
from contextlib import ExitStack
import json
import subprocess

from a16_conpty import CLI, NODE, Terminal
from acceptance_conpty import project, journal


def check():
    blocked = ("create_file", {"path": "blocked.txt", "content": "probe"})
    neighboring = ("create_file", {"path": "neighbor.txt", "content": "ok"})
    repeat = ("create_file", {"content": "probe", "path": "./blocked.txt"})
    steps = [blocked, repeat, blocked, neighboring]
    with project(steps) as (root, home, env, requests, _, snapshots), ExitStack() as stack:
        subprocess.run(["git", "init", "--template=", "-q"], cwd=root, env=env, check=True, timeout=15)
        settings = home / "settings.json"
        settings.write_text(json.dumps({"fileRules": [
            {"operation": "create_file", "path": "*", "decision": "ask"}
        ]}), encoding="utf-8")

        def start():
            term = Terminal([NODE, CLI, "--mode", "build", "--permissions", "workspace"], root, env)
            stack.callback(term.proc.close, force=True)
            term.expect()
            return term

        term = start()
        term.send("/delegate build First", "[y/N]")
        term.send("y", "deny-project")
        first = term.send("deny-project", "Номера совместимых")
        term.proc.write("\r")
        term.expect("No patch applied")
        term.expect()
        term.finish()
        saved, = journal(home, "permission.decision")
        rule = saved["rule"]
        reason = "Denied by project rule " + rule + " • create_file"
        assert reason in first and '"diffBytes":0' in first, first
        # Remove the ask rule. This worker would now create the file silently
        # unless the issuing project retained the independent refusal.
        settings.write_text("{}", encoding="utf-8")
        term = start()
        term.send("/delegate build Second", "[y/N]")
        second = term.send("y", "Номера совместимых")
        assert reason in second and '"diffBytes":0' in second, second
        assert "deny-project" not in second and "File edit" not in second, second
        term.proc.write("\r")
        term.expect("No patch applied")
        term.expect()
        term.send("repeat", "workspace все разрешённые данные")
        term.send("workspace", reason)
        term.expect()
        assert len(requests) == 3 and not any(snapshots)
        assert not journal(home, "operation.approved")
        refused = journal(home, "permission.decision")
        assert len(refused) == 3
        for event in refused:
            assert not event["approved"] and event["reason"] == "project-deny", event
            assert event["rule"] == rule and event["request"] == saved["request"], event
            assert "blocked.txt" not in str(event) and "probe" not in str(event)
        workers = {event["agent"]: event["batch"] for event in refused if "agent" in event}
        assert len(workers) == 2 and len(set(workers.values())) == 2
        candidates = journal(home, "worker.candidate")
        assert len(candidates) == 2
        for candidate in candidates:
            assert candidate["batch"] == workers[candidate["agent"]]
            assert candidate["code"] == 3 and candidate["paths"] == [], candidate
            assert candidate["outcome"] == reason, candidate
        ended = {m["id"]: m for m in journal(home, "runtime.member") if m.get("ended")}
        for worker in workers:
            assert ended[worker]["state"] == "blocked" and ended[worker]["summary"] == reason
        history = term.send("/approvals history", rule)
        assert "project-deny" in history
        term.expect()
        term.send("neighbor", "workspace все разрешённые данные")
        term.send("workspace", "Done")
        term.expect()
        term.finish()
        assert len(requests) == 5 and not any(snapshots[:-1])
        assert snapshots[-1] == {"neighbor.txt": b"ok"}
        assert not (root / "blocked.txt").exists()
        assert (root / "neighbor.txt").read_bytes() == b"ok"
        assert len(journal(home, "operation.approved")) == 1
        print("PASS F070 ConPTY worker denial, restart, worker and main repeats, neighbor allowed")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    check()
