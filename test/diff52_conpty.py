"""F033/F035. Windows, pywinpty, Git and loopback. --edits skips Docker."""
import argparse
from contextlib import ExitStack
import json
import subprocess
import threading

from a16_conpty import CLI, NODE
from a20_conpty import IMAGE, until
from acceptance_conpty import journal, project, snapshot
from activity51_conpty import Inspector, PROFILES
from stop_conpty import close_terminal


SOURCE = "sum.cjs"
CREATED = "extra.cjs"
BASE = b"module.exports = (a,b) => a - b;\n// local edit\n"
NEW = b"module.exports = 'extra';\n"
CHOICE = "Номера совместимых"
TEST = {"executable": "node", "argv": ["--test", "sum.test.cjs"]}


def exercise(conflict=False, refuse=False):
    proposed = {
        "left": BASE.replace(b"a - b", b"b + a") if conflict else NEW,
        "right": BASE.replace(b"a - b", b"a + b"),
    }
    files = {"left": SOURCE if conflict else CREATED, "right": SOURCE}
    ready = {p: threading.Event() for p in PROFILES}
    release = {p: threading.Event() for p in PROFILES}
    checks = threading.Barrier(2)
    steps = [None] * (6 if conflict else 4)

    def respond(i):
        model = requests[i]["model"]
        n = sum(r["model"] == model for r in requests[:i])
        if n == 0:
            steps[i] = ("read_file", {"path": SOURCE})
        elif n == 1:
            if files[model] == CREATED:
                steps[i] = ("create_file", {"path": CREATED, "content": NEW.decode()})
            else:
                steps[i] = ("replace_text", {"path": SOURCE, "old": "a - b",
                                              "new": "b + a" if model == "left" else "a + b"})
            ready[model].set()
            assert release[model].wait(60)
        else:
            assert conflict and n == 2
            steps[i] = ("test", TEST)
            checks.wait(30)

    with project(steps, before_step=respond) as (root, home, env, requests, _, _), ExitStack() as stack:
        def git(*args):
            subprocess.run(["git", *args], cwd=root, env=env, check=True, timeout=15)

        git("init", "--template=", "-q")
        git("config", "core.autocrlf", "false")
        (root / SOURCE).write_bytes(BASE.split(b"//")[0])
        (root / "sum.test.cjs").write_text("""
const assert = require("node:assert/strict");
const sum = require("./sum.cjs");
require("node:test")("signed addition " + sum.toString(), () => {
  assert.equal(sum(2, 3), 5);
  assert.equal(sum(-1, 4), 3);
});
""", encoding="utf-8")
        git("add", "--", ".")
        (root / SOURCE).write_bytes(BASE)
        original, index = snapshot(root), (root / ".git/index").read_bytes()
        env["DOVETAIL_SANDBOX_IMAGE"] = IMAGE
        profiles = home / "profiles.json"
        profile = json.loads(profiles.read_text())["profiles"]["qa"]
        profiles.write_text(json.dumps({
            "version": 1, "defaultProfile": "left",
            "profiles": {p: dict(profile, model=p) for p in PROFILES},
        }), encoding="utf-8")
        (home / "settings.json").write_text(json.dumps({
            "fileRules": [{"operation": op, "path": "*", "decision": "ask"}
                          for op in ("create_file", "edit_file")],
            "processRules": [dict(TEST, tool="test", decision="allow")],
        }), encoding="utf-8")
        term = Inspector([NODE, CLI, "--mode", "build", "--permissions", "workspace"], root, env)
        stack.callback(close_terminal, term, home.parent)
        for gate in release.values():
            stack.callback(gate.set)
        term.expect()
        term.send("/compare left,right Fix arithmetic", "[y/N]")
        term.enter("y")
        assert all(gate.wait(15) for gate in ready.values())
        private, = root.parent.glob("dovetail-compare-*")
        trees = {model: private / f"worker-{i}" for i, model in enumerate(PROFILES)}
        members = {e["profile"]: e["id"] for e in journal(home, "runtime.member")}
        assert set(members) == set(PROFILES)

        def activity(model, kind):
            return [e for e in journal(home, "runtime.activity")
                    if e["id"] == members[model] and e["type"] == kind]

        def unchanged():
            assert snapshot(root) == original and (root / ".git/index").read_bytes() == index

        def working_bytes(model):
            return {k: v for k, v in snapshot(trees[model]).items() if k != ".git"}

        def patches():
            unchanged()
            for model in PROFILES:
                expected = original.copy()
                if model != "right" or not refuse:
                    expected[files[model]] = proposed[model]
                assert working_bytes(model) == expected, model

        def match_diff(model, text):
            assert "+++ b/" + files[model] in text, text
            assert "+" + proposed[model].decode().splitlines()[0] in text, text
            if files[model] == SOURCE:
                assert "--- a/" + SOURCE in text and "-" + BASE.decode().splitlines()[0] in text, text
            else:
                assert "--- /dev/null" in text, text

        for model in PROFILES:
            release[model].set()
            frame = term.expect("deny-project")
            match_diff(model, frame)
            assert working_bytes(model) == original
            unchanged()
            preview, = until(lambda: activity(model, "ui.diff"))
            match_diff(model, preview["detail"])
            assert files[model] in preview["label"]
            start = activity(model, "tool.started")[-1]
            assert start["callId"] == preview["callId"]
            approve = model != "right" or not refuse
            term.enter("y" if approve else "n")
            result, = until(lambda: [r for r in activity(model, "tool.result")
                                     if r["callId"] == preview["callId"]])
            assert result["kind"] == "diff"
            assert result["label"].startswith("✓" if approve else "×"), result
            if approve:
                assert (trees[model] / files[model]).read_bytes() == proposed[model]
            else:
                assert working_bytes(model) == original

        initial = term.expect(CHOICE)
        patches()
        calls = len(requests)
        approvals = [e for e in journal(home, "runtime.approval") if e["name"] == "File edit"]
        assert [(a["agent"], a["approved"]) for a in approvals] == [
            (members["left"], True), (members["right"], not refuse)]
        if conflict:
            assert "Conflict: " + SOURCE in initial, initial
            candidates = journal(home, "worker.candidate")
            assert {c["profile"] for c in candidates} == set(PROFILES)
            for candidate in candidates:
                check, = candidate["checks"]
                assert check["exitCode"] == 0 and check["command"] == "node --test sum.test.cjs"
                marker = "=> b + a" if candidate["profile"] == "left" else "=> a + b"
                assert marker in check["summary"], check
            assert "Патчи конфликтуют" in term.send("1,2", CHOICE)
            rejection, = journal(home, "worker.selection_rejected")
            assert rejection["reason"] == "conflict" and rejection["paths"] == [SOURCE]
        for invalid in ("diff 99", "diff x"):
            assert "Нет патча для просмотра" in term.send(invalid, CHOICE)
        for i, model in enumerate(PROFILES):
            inspected = term.send(f"diff {i + 1}", CHOICE)
            patches()
            if refuse and model == "right":
                assert "Нет патча для просмотра" in inspected
                assert not activity(model, "ui.comparison")
                continue
            match_diff(model, inspected)
            review, = activity(model, "ui.comparison")
            match_diff(model, review["detail"])
            assert review["candidate"] == i + 1 and members[model] in inspected
            assert review["batch"] == journal(home, "worker.started")[0]["batch"]
            if conflict:
                assert "Conflict: " + SOURCE in inspected and "Conflict: " + SOURCE in review["detail"]
                other = PROFILES[1 - i]
                assert proposed[other].decode().splitlines()[0] not in inspected
        term.proc.write("\r")
        term.expect("No patch applied")
        term.expect()
        unchanged()
        assert not private.exists()
        assert len(requests) == calls
        assert not journal(home, "worker.selected") and not journal(home, "worker.applied")
        result, = journal(home, "worker.result")
        assert not result["transferred"] and result["status"] == "not_applied"
        if conflict:
            assert "Conflict: " + SOURCE in result["preview"]
            for model in PROFILES:
                match_diff(model, result["preview"])
        term.key("\x1b[17~")
        for i, model in enumerate(PROFILES):
            if i:
                term.key("\t")
            term.key("\x1b[H" if i == 0 else "\x1b[F")
            term.key("\t")
            term.key("\t")
            term.key("\x1b[H")
            term.key("\r")
            screen = term.frame()
            assert members[model] + " · diff" in screen
            assert activity(model, "ui.diff")[0]["callId"] in screen
            match_diff(model, screen)
            term.key("\x1b[F")
            term.key("\r")
            latest = term.frame()
            if conflict:
                match_diff(model, latest)
                assert "Conflict: " + SOURCE in latest
            elif refuse and model == "right":
                assert "× tool.result replace_text" in latest
        term.key("\x1b[17~")
        term.finish()
        print("PASS", "F035 conflicting tested proposals" if conflict else "F033 create + replace",
              "refusal" if refuse else "both written privately", "inspection and cancel", flush=True)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    parser = argparse.ArgumentParser()
    parser.add_argument("--edits", action="store_true")
    args = parser.parse_args()
    exercise()
    exercise(refuse=True)
    if not args.edits:
        exercise(conflict=True)
