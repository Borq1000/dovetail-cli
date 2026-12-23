"""F065. One interactive grant, then the identical request in the same run."""
from contextlib import ExitStack
import json
import subprocess

from a16_conpty import CLI, NODE, QUESTION, Terminal
from acceptance_conpty import journal, project


NAME = "once.txt"
CONTENT = "single approved write"
ACTION = ("create_file", {"path": NAME, "content": CONTENT})


def check(worker):
    def target():
        if not worker:
            return root / NAME
        checkout, = home.parent.glob("dovetail-compare-*/worker-0")
        return checkout / NAME

    def preserve_first_write(index):
        # The server has received the first tool result. Preserve the bytes
        # outside the checkout so the same arguments AND precondition recur.
        if index == 1:
            target().rename(proof)

    fixture = project([ACTION, ACTION], before_step=preserve_first_write)
    with fixture as (root, home, env, requests, _, snapshots), ExitStack() as stack:
        proof = home.parent / "approved.txt"
        if worker:
            subprocess.run(["git", "init", "--template=", "-q"], cwd=root, env=env, check=True, timeout=15)
        term = Terminal([NODE, CLI, "--mode", "build", "--permissions", "ask"], root, env)
        stack.callback(term.proc.close, force=True)
        term.expect()
        if worker:
            term.send("/delegate build Repeat", QUESTION)
            first = term.send("y", QUESTION)
        else:
            term.send("Repeat", QUESTION)
            first = term.send("workspace", QUESTION)
        assert NAME in first and CONTENT in first and "один раз" in first, first
        assert not target().exists() and not proof.exists()
        second = term.send("y", QUESTION)
        assert NAME in second and CONTENT in second and "один раз" in second, second
        assert not target().exists() and proof.read_bytes() == CONTENT.encode()
        if worker:
            term.send("n", "Номера совместимых")
            # Check before cancellation destroys the private working tree.
            assert not target().exists()
            term.proc.write("\r")
            term.expect("No patch applied")
            term.expect()
            events = [e for e in journal(home, "runtime.approval") if e["name"] == "File edit"]
            candidate, = journal(home, "worker.candidate")
            assert candidate["code"] == 3, candidate
            assert all(e["agent"] == candidate["agent"] and e["batch"] == candidate["batch"] for e in events)
            assert not journal(home, "operation.approved")
        else:
            term.send("n", "Permission required: create_file")
            term.expect()
            events = [e for e in journal(home, "permission.decision") if e["name"] == "create_file"]
            approved, = journal(home, "operation.approved")
            finished, = journal(home, "operation.finished")
            assert approved["operationId"] == finished["operationId"] and finished["result"]["ok"]
        assert [e["decision"] for e in events] == ["approved", "refused"], events
        assert events[0]["request"] == events[1]["request"], events
        listing = term.send("/approvals", '"revoke":')
        assert '"rules": []' in listing and '"denials": []' in listing, listing
        term.expect()
        term.finish()
        if worker:
            done, refused = [e for e in journal(home, "runtime.activity")
                             if e["id"] == candidate["agent"] and e["type"] == "tool.result"]
            assert done["label"].startswith("✓ tool.result create_file") and NAME in done["label"], done
            assert refused["detail"] == "Permission required: create_file", refused
        else:
            done, refused = journal(home, "tool.result")
            assert done["ok"] and done["name"] == "create_file"
            assert not refused["ok"] and refused["denied"] and refused["name"] == "create_file"
        assert len(requests) == 2, requests
        response = requests[1]["messages"][-1]
        assert response["role"] == "tool" and response["tool_call_id"] == "action_0"
        assert json.loads(response["content"])["ok"] is True
        assert snapshots == [{}, {} if worker else {NAME: CONTENT.encode()}]
        assert not (root / NAME).exists() and proof.read_bytes() == CONTENT.encode()
        print("PASS F065", "worker" if worker else "parent", "one write, identical repeat refused, no rules")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    check(False)
    check(True)
