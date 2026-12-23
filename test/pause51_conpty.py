"""F037/F038. Two isolated board workers, a live Windows CLI and a loopback provider."""
from contextlib import closing, ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import threading
import time

from a16_conpty import CLI, NODE, ROOT, Terminal


def seed(root, home, env, port):
    subprocess.run(["git", "init", "--template=", "-q"], cwd=root, env=env, check=True, timeout=15)
    for name in ("first", "second"):
        (root / f"{name}.txt").write_text(f"READ_{name}", encoding="utf-8")
    setup = r"""
import {Config} from "./dist/src/config.js";
import {Store} from "./dist/src/store/index.js";
import {AgentRegistry} from "./dist/src/runtime/registry.js";
import {Board} from "./dist/src/runtime/board.js";
const [root,home,port]=process.argv.slice(1);
const config=new Config(home,root);
config.trust(true);
const registry=new AgentRegistry(config);
const names=["alpha","bravo"];
for(const model of names){
  config.save(model,{provider:"custom",protocol:"chat-completions",model,
    baseURL:"http://127.0.0.1:"+port+"/"+model,
    capabilities:{tools:"yes",streaming:"no",contextTokens:65536,maxOutputTokens:512},
    tariff:{currency:"USD",input:1,output:1}});
  await registry.command("create "+model+" "+JSON.stringify({
    mode:"build",profile:model,instructions:"Inspect "+model,
    tools:[model==="alpha"?"create_file":"read_file"]
  }),async()=>true);
}
const db=new Store(root,home);
const {id}=db.create("alpha","build");
const board=new Board(db,id);
board.plan(names.map(key=>({key,agent:key,objective:"Inspect "+key,after:[],
    paths:key==="alpha"?["once.txt","forbidden.txt"]:["bravo.txt"]})));
console.log(id,board.list()[0].board);
db.close();
"""
    return subprocess.check_output([NODE, "--input-type=module", "-e", setup, str(root), str(home), str(port)],
                                   text=True, cwd=ROOT, env=env, timeout=30).split()


def check(tmp, stack, revoke):
    root, home = tmp / "project", tmp / "home"
    root.mkdir()
    home.mkdir()
    (home / "settings.json").write_text(json.dumps({"fileRules": [
        {"operation": "create_file", "path": "once.txt", "decision": "ask"},
        {"operation": "create_file", "path": "forbidden.txt", "decision": "allow"}
    ]}), encoding="utf-8")
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR")
           if k in os.environ}
    env.update(TEMP=str(tmp), TMP=str(tmp), DOVETAIL_HOME=str(home),
               TERM="xterm-256color", GIT_CONFIG_GLOBAL="NUL", GIT_CONFIG_NOSYSTEM="1")
    requests = {"alpha": [], "bravo": []}
    gates = {key: threading.Event() for key in ("alpha2", "bravo1", "bravo2")}

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            packet = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            name = packet["model"]
            requests[name].append(packet)
            number = len(requests[name])
            key = name + str(number)
            if key in gates and not gates[key].wait(80):
                raise TimeoutError("driver did not release " + key)
            if number <= 2:
                if name == "alpha":
                    tool = "create_file"
                    args = {"path": "once.txt" if number == 1 else "forbidden.txt", "content": key}
                else:
                    tool = "read_file"
                    args = {"path": "first.txt" if number == 1 else "second.txt"}
                message = {"role": "assistant", "content": None, "tool_calls": [
                    {"type": "function", "id": key, "function": {
                        "name": tool, "arguments": json.dumps(args)}}]}
            else:
                message = {"role": "assistant", "content": "DONE_" + name}
            data = json.dumps({
                "choices": [{"message": message,
                             "finish_reason": "tool_calls" if "tool_calls" in message else "stop"}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 10}
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    server = stack.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Provider))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    stack.callback(server.shutdown)
    session, board = seed(root, home, env, server.server_port)
    a, b = board + "-alpha", board + "-bravo"
    term = Terminal([NODE, CLI, "resume", session, "--max-steps", "4"], root, env)
    stack.callback(term.proc.close, force=True)
    for gate in gates.values():
        stack.callback(gate.set)
    uri = (home / "history.sqlite").as_uri() + "?mode=ro"
    db = stack.enter_context(closing(sqlite3.connect(uri, uri=True)))

    def events(worker):
        return [(kind, turn, json.loads(data)) for kind, turn, data in db.execute(
            "SELECT type,turnId,data FROM events WHERE session=? AND "
            "(json_extract(data,'$.id')=? OR json_extract(data,'$.agent')=?) ORDER BY seq",
            (session, worker, worker))]

    def members(worker):
        return [data for kind, _, data in events(worker) if kind == "runtime.member"]

    def inspect_log(worker, phase):
        term.send(f"/agent {worker} log", "\n[")
        history = json.loads("[" + term.expect("\n]") + "]")
        assert all(e["data"]["id"] == worker for e in history)
        assert history[-1]["data"]["state"] == phase, history[-1]
        return [e["data"]["stepId"] for e in history
                if e["type"] == "runtime.member" and e["data"]["state"] == "paused"]

    def until(condition):
        deadline = time.monotonic() + 15
        while not condition():
            if time.monotonic() > deadline:
                raise TimeoutError((members(a), members(b), term.output[-600:]))
            time.sleep(.025)

    def pause(worker, key):
        term.send(f"/agent {worker} pause", worker + " · Пауза запрошена")
        pending = members(worker)[-1]
        assert pending["state"] == "pausing" and "pausedAt" not in pending, pending
        gates[key].set()
        term.expect(f"{worker} · На паузе · /agent {worker} resume · " + pending["attempt"])
        paused = members(worker)[-1]
        assert paused["state"] == "paused" and paused["pausedAt"] >= pending["started"], paused
        assert paused["requests"] == 2 and paused["attempt"] == pending["attempt"]
        return events(worker)

    def approve():
        term.proc.write("y")
        # A previous [y/N] can still be in the buffer. Wait for the typed answer.
        term.expect("? y")
        term.proc.write("\r")

    term.expect()
    term.send("/permissions workspace", '"permission": "workspace"')
    term.send("/team team", '"strategy": "team"')
    term.send("/board run", "y/N")
    approve()
    term.expect("deny-project")
    until(lambda: len(requests["alpha"]) == 1 and len(requests["bravo"]) == 1)
    # Neither a sibling pause nor its withdrawal can answer Alpha's approval.
    term.send(f"/agent {b} pause", b + " · Пауза запрошена")
    term.send(f"/agent {b} resume", b + " · Запрос на паузу отменён")
    assert [m["state"] for m in members(b)] == ["running", "pausing", "running"]
    assert not list(tmp.glob("dovetail-compare-*/worker-*/once.txt"))
    approve()
    until(lambda: len(requests["alpha"]) == 2 and len(requests["bravo"]) == 1)
    once, = tmp.glob("dovetail-compare-*/worker-*/once.txt")
    original = once.stat()
    assert once.read_bytes() == b"alpha1"
    held = once.parent / "forbidden.txt"
    frozen_a = pause(a, "alpha2")
    gates["bravo1"].set()
    until(lambda: len(requests["bravo"]) == 2)
    assert "READ_first" in str(requests["bravo"][1])
    frozen_b = pause(b, "bravo2")
    assert events(a) == frozen_a and len(requests["alpha"]) == 2
    assert not held.exists()
    held_steps = {worker: inspect_log(worker, "paused") for worker in (a, b)}
    # Change the issuing project's write policy while the second write is held.
    if revoke:
        (home / "settings.json").write_text(json.dumps({"fileRules": [
            {"operation": "create_file", "path": "forbidden.txt", "decision": "deny"}
        ]}), encoding="utf-8")
    term.send(f"/agent {a} resume", a + " · Работа продолжена")
    until(lambda: members(a)[-1].get("ended"))
    assert events(b) == frozen_b and len(requests["bravo"]) == 2
    assert inspect_log(a, "blocked") == held_steps[a]
    # Bravo keeps both private checkouts alive while we inspect Alpha's effects.
    current = once.stat()
    assert (current.st_ino, current.st_mtime_ns) == (original.st_ino, original.st_mtime_ns)
    assert once.read_bytes() == b"alpha1"
    if revoke:
        assert not held.exists()
    else:
        assert held.read_bytes() == b"alpha2"
    term.send(f"/agent {b} resume", b + " · Работа продолжена")
    term.expect("Номера совместимых")
    term.proc.write("\r")
    term.expect("No patch applied")
    term.expect()
    term.finish()
    assert not (root / once.name).exists() and not (root / held.name).exists()

    for worker, profile in ((a, "alpha"), (b, "bravo")):
        timeline = members(worker)
        if worker == b:
            assert timeline[0]["attempt"] == timeline[1]["attempt"] == timeline[2]["attempt"]
            timeline = timeline[2:]
        refused = worker == a and revoke
        assert [m["state"] for m in timeline] == [
            "running", "pausing", "paused", "running", "blocked" if worker == a else "awaiting_confirmation"
        ], timeline
        attempt = timeline[0]["attempt"]
        assert {m["attempt"] for m in timeline} == {attempt}
        charges = [json.loads(meta) for meta, in db.execute(
            "SELECT meta FROM ledger WHERE session=? AND profile=? ORDER BY rowid", (session, profile))]
        # A successful writer gets a final verification request. This provider
        # never runs project checks or claims a patch can be merged.
        expected = 3 if worker == b else 2 if refused else 4
        assert len(charges) == len(requests[profile]) == expected, charges
        assert all(m["agentId"] == worker and m["attemptId"] == attempt for m in charges), charges
        assert held_steps[worker] == [charges[1]["stepId"]]
        assert all(m["stepId"] == charges[1]["stepId"] for m in timeline[1:4])
        history = events(worker)
        steps = [data for kind, turn, data in history if kind == "runtime.activity" and turn == attempt]
        assert sum(e["type"] == "request.reserved" for e in steps) == len(charges)
        assert [e["type"] for e in steps if e["type"].startswith("tool.")] == [
            "tool.started", "tool.result", "tool.started", "tool.result"], steps
        resumed = next(i for i, (_, _, d) in enumerate(history) if d == timeline[3])
        assert history[resumed - 1][2] == timeline[2]
        decisions = [d for k, _, d in history if k == "permission.worker"]
        assert len(decisions) == 2 and decisions[0]["approved"], decisions
        assert decisions[1]["approved"] == (not refused), decisions
        next_event = resumed + 1
        if worker == a and not revoke:
            diff = history[next_event][2]
            assert diff["type"] == "ui.diff" and "+++ b/forbidden.txt" in diff["detail"], diff
            next_event += 1
        assert history[next_event][2] == decisions[1], history[next_event]
        if worker == a:
            assert timeline[2]["tool"] == "create_file"
            successful = [e["label"].split()[-1] for e in steps
                          if e["label"].startswith("✓ tool.result create_file")]
            assert successful == ["once.txt"] + ([] if revoke else ["forbidden.txt"]), successful
            if revoke:
                assert decisions[1]["reason"] == "fileRules", decisions
            else:
                assert "Missing or failed verification" in timeline[-1]["problem"], timeline[-1]
        else:
            assert "READ_second" in str(requests[profile][2])
        print(profile, worker, attempt, "held step", charges[1]["stepId"], "requests", len(charges))


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    for changed in (False, True):
        print("policy", "revoked" if changed else "unchanged")
        with tempfile.TemporaryDirectory(prefix="dt-pause51-") as directory, ExitStack() as cleanup:
            check(Path(directory), cleanup, changed)
    print("PASS F037/F038 ConPTY")
