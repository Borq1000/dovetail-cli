"""F031/F032/F034. Built CLI, ConPTY, loopback and local node:24-bookworm.

Use --reads to exercise just the concurrent feed without Docker.
"""
import argparse
from contextlib import ExitStack, closing
import json
import re
import select
import sqlite3
import subprocess
import threading
import time

from a16_conpty import ANSI, CLI, NODE, Terminal
from a20_conpty import DOCKER, IMAGE, until
from acceptance_conpty import journal, project
from stop_conpty import close_terminal


SECRET = "sk-TESTONLYMASKEDACTIVITY51"
PROFILES = ("left", "right")
SPECS = {model: {"executable": "node", "argv": ["probe.js", model, SECRET],
                 "cwd": "job-" + model} for model in PROFILES}
PROBE = """
const model = process.argv[2];
console.log('RESULT_' + model + ' ' + process.cwd() + ' ' + process.argv.slice(2).join(' '));
if (model === 'left') console.log('XYZ'.repeat(2800));
setTimeout(() => { process.exitCode = model === 'left' ? 7 : 0 }, model === 'left' ? 11000 : 18000);
"""


class Inspector(Terminal):
    def expect(self, marker="›"):
        seen = super().expect(marker)
        assert SECRET not in seen and SECRET not in self.output
        return seen

    def key(self, key):
        self.proc.write(key)
        time.sleep(.12)

    def frame(self):
        # A normal paint only sends changed cells. Request a full redraw
        # using the CLI's Ctrl-L, after draining all previous output.
        while select.select([self.proc], [], [], .08)[0]:
            self.output += self.proc.read(8192)
        assert SECRET not in ANSI.sub("", self.output)
        self.output = ""
        self.key("\x0c")
        self.expect("Команда ")
        return self.expect("Esc назад")

    def feed(self, model, initial=False):
        if not initial:
            self.key("\t")  # diff
            self.key("\t")  # team
        self.key("\x1b[H" if model == "left" else "\x1b[F")
        self.key("\t")


def docker_observer(root, env):
    def command(*args):
        return subprocess.check_output([DOCKER, *args], cwd=root, env=env, text=True,
                                       timeout=15, creationflags=subprocess.CREATE_NO_WINDOW).strip()

    host = command("context", "inspect", "--format", "{{.Endpoints.docker.Host}}")
    assert re.fullmatch(r"npipe:////\./pipe/[-\w/.]+", host)
    image = command("--host", host, "image", "inspect", IMAGE, "--format", "{{.Id}}")

    def active():
        try:
            ids = [p.read_text().strip() for p in root.parent.glob("dovetail-copy-*/docker-*.cid")]
        except PermissionError:
            return  # Docker is still writing a receipt.
        if len(ids) != 2 or not all(re.fullmatch("[a-f0-9]{64}", cid) for cid in ids):
            return
        observed = {}
        for info in json.loads(command("--host", host, "container", "inspect", *ids)):
            if not info["State"]["Running"]:
                return
            assert info["Image"] == image and info["HostConfig"]["NetworkMode"] == "none"
            args = info["Args"]
            cwd, executable, *argv = args[-5:]
            model = argv[1]
            row = command("--host", host, "top", info["Id"], "-eo", "pid,args")
            if [str(info["State"]["Pid"]), executable, *argv] not in [line.split() for line in row.splitlines()]:
                return
            observed[model] = dict(executable=executable, argv=argv, cwd=cwd)
        return observed

    return active


def exercise(reads):
    gated = 4 if reads else 6
    ready = [threading.Event() for _ in range(gated)]
    go = [threading.Event() for _ in range(gated)]
    steps = [None] * gated

    def respond(i):
        model = requests[i]["model"]
        if not reads and i in (2, 3):
            steps[i] = ("run_process", SPECS[model])
        else:
            path = model if i < 2 else "after"
            steps[i] = ("read_file", {"path": path + ".txt"})
        ready[i].set()
        assert go[i].wait(60)

    with project(steps, before_step=respond) as (root, home, env, requests, _, _), ExitStack() as stack:
        subprocess.run(["git", "init", "--template=", "-q"], cwd=root, env=env, check=True, timeout=15)
        env["DOVETAIL_SANDBOX_IMAGE"] = IMAGE
        profiles = home / "profiles.json"
        profile = json.loads(profiles.read_text())["profiles"]["qa"]
        profiles.write_text(json.dumps({
            "version": 1, "defaultProfile": "left",
            "profiles": {name: dict(profile, model=name) for name in PROFILES},
        }), encoding="utf-8")
        (root / "after.txt").write_text("AFTER", encoding="utf-8")
        for model in PROFILES:
            (root / (model + ".txt")).write_text("FIRST_" + model + " " + SECRET, encoding="utf-8")
        if not reads:
            running = docker_observer(root, env)
            for spec in SPECS.values():
                folder = root / spec["cwd"]
                folder.mkdir()
                (folder / "probe.js").write_text(PROBE, encoding="utf-8")
            (home / "settings.json").write_text(json.dumps({
                "processRules": [dict(spec, tool="run_process", decision="allow") for spec in SPECS.values()],
            }), encoding="utf-8")

        term = Inspector([NODE, CLI, "--mode", "build", "--permissions", "workspace"], root, env)
        stack.callback(close_terminal, term, home.parent)
        for gate in go:
            stack.callback(gate.set)
        term.expect()
        term.send("/compare left,right Inspect the sample project", "[y/N]")
        term.enter("y")
        assert ready[0].wait(15) and ready[1].wait(15), "workers did not overlap"
        roster = journal(home, "runtime.member")
        members = {m["profile"]: m["id"] for m in roster}
        attempts = {m["id"]: m["attempt"] for m in roster}
        assert set(members) == set(PROFILES) and members["left"] < members["right"]

        def events(model):
            return [e for e in journal(home, "runtime.activity") if e["id"] == members[model]]

        def sequence(model, expected, frame):
            rows = events(model)
            assert [r["type"] for r in rows] == expected, rows
            assert members[model] + " · feed" in frame, frame
            offset = 0
            for row in rows:
                token = row["label"].split(" {")[0]
                found = frame.find(token, offset)
                assert found >= offset, (token, frame)
                offset = found + len(token)
            return rows

        term.key("\x1b[17~")
        term.feed("left", initial=True)
        pending, = sequence("left", ["request.reserved"], term.frame())
        term.key("\r")
        assert pending["stepId"] in term.frame()
        go[0].set()
        go[1].set()
        assert ready[2].wait(15) and ready[3].wait(15)
        pinned = term.frame()
        assert pending["stepId"] in pinned and " · +3" in pinned, pinned
        first = ["request.reserved", "tool.started", "tool.result", "request.reserved"]
        reads_by_worker = {}
        for model in PROFILES:
            if model == "right":
                term.feed(model)
            term.key("\x1b[F")
            request, start, result, _ = sequence(model, first, term.frame())
            assert request["stepId"] == start["stepId"] == result["stepId"]
            assert start["callId"] == result["callId"]
            reads_by_worker[model] = result["callId"]
            assert "FIRST_" + model in result["detail"] and "[redacted]" in result["detail"]
            term.key("\x1b[A")
            term.key("\r")
            frame = term.frame()
            assert result["callId"] in frame and "FIRST_" + model in frame, frame
        print("PASS F031 two overlapping requests, matching IDs, pinned selection and separate reads", flush=True)
        go[2].set()
        go[3].set()
        if not reads:
            assert until(running) == SPECS
            # We had scrolled back one row from the latest request. Neither
            # the tool start nor the command should replace the selected read.
            pinned = term.frame()
            assert reads_by_worker["right"] in pinned and "FIRST_right" in pinned, pinned
            assert " · +3" in pinned, pinned
            calls = {}
            for model in PROFILES:
                term.feed(model)
                term.key("\x1b[F")
                rows = sequence(model, first + ["tool.started", "ui.command"], term.frame())
                start, cmd = rows[-2:]
                assert start["callId"] == cmd["callId"]
                calls[model] = cmd["callId"]
                expected = json.dumps(SPECS[model], separators=(",", ":")).replace(SECRET, "[redacted]")
                assert cmd["detail"] == expected
                term.key("\r")
                screen = term.frame()
                assert calls[model] in screen and expected in screen, screen
            assert calls["left"] != calls["right"] and running() == SPECS
            print("PASS F032 two live processes matched Docker and both redacted commands", flush=True)
            assert ready[4].wait(24) and requests[4]["model"] == "left"
            term.feed("left")
            term.key("\x1b[F")
            term.key("\x1b[A")
            term.key("\r")

            def expanded():
                screen = term.frame()
                assert "− × tool.result run_process exit 7 [truncated]" in screen, screen
                assert calls["left"] in screen and "RESULT_left /work/job-left left [redacted]" in screen
                assert "RESULT_right" not in screen

            expanded()
            term.proc.setwinsize(28, 99)
            time.sleep(.25)
            expanded()
            term.key("\x1b[6~")
            page = term.frame()
            assert calls["left"] in page and "XYZXYZ" in page and "RESULT_left" not in page, page
            term.key("\r")
            assert "› × tool.result run_process exit 7 [truncated]" in term.frame()
            assert ready[5].wait(24) and requests[5]["model"] == "right"
            term.key("\r")
            go[5].set()
            until(lambda: any("AFTER" in e["detail"] for e in events("right")))
            term.proc.setwinsize(34, 160)
            time.sleep(.25)
            expanded()
            for model, code in zip(PROFILES, (7, 0)):
                outcome, = [e for e in events(model) if e["type"] == "tool.result"
                            and e["callId"] == calls[model]]
                assert f"exit {code}" in outcome["label"]
                assert outcome["exitCode"] == code
                assert outcome.get("truncated", False) == (code == 7)
                assert f"RESULT_{model} /work/job-{model} {model} [redacted]" in outcome["detail"]
                assert outcome["detail"].endswith("[truncated]") == (code == 7)
            # Inspect the other outcome after the second worker has moved on.
            term.feed("right")
            term.key("\x1b[H")
            target = next(i for i, e in enumerate(events("right"))
                          if e["type"] == "tool.result" and e["callId"] == calls["right"])
            for _ in range(target):
                term.key("\x1b[B")
            term.key("\r")
            screen = term.frame()
            assert "− ✓ tool.result run_process exit 0" in screen, screen
            assert calls["right"] in screen and "RESULT_right /work/job-right right [redacted]" in screen
            assert "RESULT_left" not in screen and "[truncated]" not in screen
            print("PASS F034 exit 7 and 0, truncation, reopen across sibling activity and resize", flush=True)
        term.key("\x1b[17~")
        if not reads:
            go[4].set()
        term.expect("Номера совместимых")
        term.proc.write("\r")
        term.expect("No patch applied")
        term.expect()
        term.finish()
        assert not list(home.parent.glob("dovetail-copy-*"))
        with closing(sqlite3.connect((home / "history.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
            assert not db.execute("SELECT 1 FROM events WHERE instr(data,?)", (SECRET,)).fetchone()
            for attempt, data in db.execute("SELECT turnId,data FROM events WHERE type='runtime.activity'"):
                assert attempts[json.loads(data)["id"]] == attempt


def denied():
    # Keep the tool registered but refuse the proposed argv before launch.
    refusal = {"executable": "node", "argv": ["not-allowed.js"]}
    with project([("run_process", refusal)]) as (root, home, env, requests, _, _), ExitStack() as stack:
        subprocess.run(["git", "init", "--template=", "-q"], cwd=root, env=env, check=True, timeout=15)
        (home / "settings.json").write_text(json.dumps({
            "processRules": [dict(executable="node", argv=["--version"], tool="run_process", decision="allow")],
        }), encoding="utf-8")
        term = Inspector([NODE, CLI, "--mode", "build", "--permissions", "workspace"], root, env)
        stack.callback(close_terminal, term, home.parent)
        term.expect()
        term.send("/delegate build Inspect command", "[y/N]")
        term.send("y", "Номера совместимых")
        term.proc.write("\r")
        term.expect("No patch applied")
        term.expect()
        term.finish()
        assert len(requests) == 1
        rows = journal(home, "runtime.activity")
        assert [row["type"] for row in rows] == ["request.reserved", "tool.started", "tool.result"], rows
        assert rows[-1]["callId"] == rows[-2]["callId"]
        assert "Command denied by processRules" in rows[-1]["detail"]
        assert "exitCode" not in rows[-1]
        print("PASS F032 rejected proposal had no command launch or exit code", flush=True)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    parser = argparse.ArgumentParser()
    parser.add_argument("--reads", action="store_true")
    denied()
    exercise(parser.parse_args().reads)
