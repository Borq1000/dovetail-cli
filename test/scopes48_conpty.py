"""F066–069. Windows, pywinpty, Git and a local python:3.11-slim Docker image."""
from contextlib import ExitStack
import re
import subprocess

from a16_conpty import CLI, NODE, Terminal
from acceptance_conpty import project, journal


def check():
    command = "python3 -m unittest"
    run = "/test " + command
    inspect = "/approvals match test " + command
    question = "task до конца"
    repeat = "Повтор по правилу"
    tool = ("test", {"executable": "python3", "argv": ["-m", "unittest"]})
    steps = [tool, tool]
    with project(steps) as (root, home, env, requests, _, _), ExitStack() as stack:
        subprocess.run(["git", "init", "--template=", "-q"], cwd=root, env=env, check=True, timeout=15)
        (root / "src").mkdir()
        source = root / "src/app.py"
        source.write_bytes(b"answer=1\n")
        tests = root / "test_app.py"
        original = (b"from src.app import answer\nimport unittest\n"
                    b"class Example(unittest.TestCase):\n"
                    b" def test_read(self): print('ANSWER_%d' % answer)\n")
        tests.write_bytes(original)
        deps = root / "requirements.txt"
        deps.write_bytes(b"")

        def start(path=root):
            term = Terminal([NODE, CLI, "--mode", "build", "--permissions", "ask", "--plain"], path, env)
            stack.callback(term.proc.close, force=True)
            term.expect()
            return term

        def saved(answer):
            term.send(run, question)
            term.expect("? ")
            output = term.send(answer, "ANSWER_1")
            term.expect()
            return re.search(r"Правило ([a-f0-9-]{36})", output).group(1)

        def decline(cmd=run):
            output = term.send(cmd, question)
            assert repeat not in output
            term.expect("? ")
            term.send("n", "Permission required")
            term.expect()

        def worker(label):
            # Child requests precisely the same invocation in its private checkout.
            steps.append(tool)
            term.send("/delegate build " + label, "[y/N]")
            term.expect("? ")
            output = term.send("y", "deny-project")
            assert repeat not in output and question not in output and "один раз? [y/N]" in output, output
            term.expect("? ")
            term.send("n", "Номера совместимых")
            term.proc.write("\r")
            term.expect("No patch applied")
            term.expect()
            assert len(requests) == len(steps)

        term = start()
        term.send("twice", "workspace все разрешённые данные")
        term.send("workspace", question)
        output = term.send("task", "Done")
        term.expect()
        assert repeat in output and len(requests) == 3, output
        assert len(journal(home, "operation.process")) == 2
        assert '"rules": []' in term.send("/approvals")
        decline()
        print("PASS F066 same task repeated and next task refused", flush=True)

        # Skip the final 'Done' reply from the first run in the indexed fixture.
        steps.append(tool)
        rule = saved("session")
        assert rule in term.send(run, "ANSWER_1")
        term.expect()
        worker("Session")
        assert '"revoked": 1' in term.send("/approvals revoke " + rule)
        decline()
        saved("session")
        term.send("/fork")
        decline()
        saved("session")
        term.send("/clear")
        term.send("/build")
        decline()
        print("PASS F067 session reuse, worker isolation, revocation, fork, clear", flush=True)

        rule = saved("project src/app.py")
        term.finish()
        term = start()
        worker("Project")
        source.write_bytes(b"answer=2\n")
        before = len(journal(home, "operation.process"))
        assert rule in term.send(inspect)
        assert '"remaining": 20' in term.send("/approvals")
        assert len(journal(home, "operation.process")) == before
        assert rule in term.send(run, "ANSWER_2")
        term.expect()
        assert '"remaining": 19' in term.send("/approvals")
        for path, changed in [(None, b""), (tests, original + b"# change\n"), (deps, b"# changed\n")]:
            suffix = "" if path else " -v"
            if path:
                path.write_bytes(changed)
            assert '"match": null' in term.send(inspect + suffix)
            decline(run + suffix)
            tests.write_bytes(original)
            deps.write_bytes(b"")
        steps.append(("test", {**tool[1], "cwd": "src"}))
        term.send("different directory", "workspace все разрешённые данные")
        output = term.send("workspace", question)
        assert repeat not in output and '"cwd":"src"' in output, output
        term.expect("? ")
        term.send("n", "Permission required")
        term.expect()
        other = root.parent / "other"
        (other / "src").mkdir(parents=True)
        for path in (source, tests, deps):
            (other / path.relative_to(root)).write_bytes(path.read_bytes())
        subprocess.run([NODE, CLI, "trust", "--root", other], cwd=other, env=env,
                       check=True, timeout=30, capture_output=True)
        neighbor = start(other)
        assert '"rules": []' in neighbor.send("/approvals")
        assert '"match": null' in neighbor.send(inspect)
        neighbor.finish()
        peer = start()
        assert '"revoked": 1' in peer.send("/approvals revoke " + rule)
        peer.finish()
        assert '"match": null' in term.send(inspect)
        decline()
        assert len(journal(home, "operation.process")) == before + 1
        term.finish()
        print("PASS F068–069 restart, worker and project isolation, live peer revocation, dry run and inputs")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    check()
