"""F040. Reassign a cancelled board worker while its HTTP reply is held."""
from contextlib import closing, ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import threading

from a16_conpty import CLI, NODE, ROOT, Terminal


def seed(root, home, env, port):
    setup = r"""
import {Config} from "./dist/src/config.js";
import {Store} from "./dist/src/store/index.js";
import {GoalQueue} from "./dist/src/queue.js";
import {Board} from "./dist/src/runtime/board.js";
const [root,home,port]=process.argv.slice(1);
const config=new Config(home,root);
config.trust(true);
for(const model of ["original","replacement","auditor"]){
  config.save(model,{provider:"custom",protocol:"chat-completions",model,
    baseURL:"http://127.0.0.1:"+port+"/"+model,
    capabilities:{tools:"yes",streaming:"no",contextTokens:65536,maxOutputTokens:512}});
}
const db=new Store(root,home);
const {id}=db.create("replacement","plan");
const queue=new GoalQueue(db,id);
const goal=queue.add("Inspect source and verify");
queue.command("pause "+goal.id);
const other=queue.add("Different queued goal");
queue.command("priority "+other.id+" 99");
const board=new Board(db,id);
board.plan([
  {key:"source",agent:"reviewer",profile:"original",objective:"Review source",after:[],paths:["sample.txt"]},
  {key:"verify",agent:"qa",profile:"auditor",objective:"Verify source",after:["source"],paths:[]},
  {key:"follow",agent:"security",profile:"auditor",objective:"Check verification",after:["verify"],paths:[]},
  {key:"other",agent:"performance",profile:"auditor",objective:"Independent check",after:[],paths:[]}
], goal.id);
console.log(id,goal.id,board.list()[0].board);
db.close();
"""
    return subprocess.check_output([NODE, "--input-type=module", "-e", setup, str(root), str(home), str(port)],
                                   text=True, cwd=ROOT, env=env, timeout=30).split()


def check(tmp, stack):
    root, home = tmp / "repo", tmp / "state"
    root.mkdir()
    home.mkdir()
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR")
           if k in os.environ}
    env.update(TEMP=str(tmp), TMP=str(tmp), DOVETAIL_HOME=str(home),
               TERM="xterm-256color", GIT_CONFIG_GLOBAL="NUL", GIT_CONFIG_NOSYSTEM="1")
    subprocess.run(["git", "init", "-q", "--template="], cwd=root, env=env, check=True, timeout=15)
    (root / "sample.txt").write_text("Sample", encoding="utf-8")
    requests = {"original": [], "replacement": [], "auditor": []}
    held, release, sent = (threading.Event() for _ in range(3))

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            packet = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            model = packet["model"]
            requests[model].append(packet)
            number = len(requests[model])
            late = model == "original" and number == 2
            if late:
                held.set()
                if not release.wait(90):
                    raise TimeoutError("driver did not release old reply")
            answer = "DELAYED_OLD_REPLY" if late else f"RESULT_{model}_{number}"
            data = json.dumps({
                "choices": [{"message": {"role": "assistant", "content": answer}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 10}
            }).encode()
            try:
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except ConnectionError:
                if not late:
                    raise
            if late:
                sent.set()

    server = stack.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Provider))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    stack.callback(server.shutdown)
    stack.callback(release.set)
    session, goal, board = seed(root, home, env, server.server_port)
    worker = board + "-source"
    uri = (home / "history.sqlite").as_uri() + "?mode=ro"
    db = stack.enter_context(closing(sqlite3.connect(uri, uri=True)))

    def events(kind):
        return [json.loads(data) for data, in db.execute(
            "SELECT data FROM events WHERE session=? AND type=? ORDER BY seq", (session, kind))]

    def start():
        term = Terminal([NODE, CLI, "resume", session, "--max-steps", "4"], root, env)
        stack.callback(term.proc.close, force=True)
        term.expect()
        term.send("/team team", '"strategy": "team"')
        return term

    def inspect(command="/board"):
        term.send(command, "\n[")
        screen = json.loads("[" + term.expect("\n]") + "]")
        saved = events("runtime.board")[-1]["jobs"]
        priority = next(t["priority"] for t in reversed(events("task.queue")) if t["id"] == goal)
        assert all(j["board"] == board and j["goalId"] == goal for j in saved)
        assert screen == [dict(job, goalPriority=priority) for job in saved], screen
        return {job["key"]: job for job in saved}

    def inspect_owner():
        term.send(f"/agent {worker} log", "\n[")
        log = json.loads("[" + term.expect("\n]") + "]")
        member = [e["data"] for e in log if e["type"] == "runtime.member"][-1]
        assert member["role"] == "critic" and member["profile"] == "replacement"
        assert member["boardAttempt"] == final["source"]["attempt"]
        assert member["summary"] == "RESULT_replacement_1"
        assert member["attempt"] != cancelled["attempt"]
        assert all(e["turnId"] == member["attempt"] for e in log)

    def approve():
        term.expect("y/N")
        term.proc.write("y")
        term.expect("? y")
        term.proc.write("\r")

    def run():
        term.enter("/board run")
        for _ in range(3):
            approve()
        term.expect('"state": "reported"')
        term.expect()
        jobs = inspect()
        assert all(job["state"] == "reported" for job in jobs.values()), jobs
        return jobs

    term = start()
    term.send(f"/tasks priority {goal} 7", '"priority": 7')
    initial = run()
    assert initial["source"]["report"]["summary"] == "RESULT_original_1"
    assert "RESULT_original_1" in str(requests["auditor"][1])
    waiting = inspect("/board retry source reviewer Inspect once more")
    assert waiting["source"]["profile"] == "original"
    for key in ("source", "verify", "follow"):
        assert waiting[key]["state"] == "waiting" and not waiting[key]["attempt"]
        assert "report" not in waiting[key] and waiting[key]["tries"] == 1
    assert waiting["other"] == initial["other"]

    term.enter("/board run")
    approve()
    if not held.wait(15):
        raise TimeoutError("old attempt did not start")
    term.send(f"/agent {worker} stop", '"state": "blocked"')
    term.expect()
    stopped = inspect()
    old = stopped["source"]
    assert old["tries"] == 2 and old["state"] == "blocked" and not old["report"]["ok"]
    assert old["attempt"] != initial["source"]["attempt"]
    cancelled = [m for m in events("runtime.member") if m["id"] == worker][-1]
    assert cancelled["state"] == "cancelled" and cancelled["boardAttempt"] == old["attempt"]
    assert len(requests["auditor"]) == 3 and not sent.is_set()

    term.send(f"/tasks priority {goal} -4", '"priority": -4')
    assigned = inspect("/board retry source critic Check replacement")
    new = assigned["source"]
    assert new["agent"] == "critic" and "profile" not in new and new["tries"] == 2
    assert new["state"] == "waiting" and not new["attempt"] and "report" not in new
    assert new["paths"] == old["paths"] and new["objective"] == old["objective"]
    assert assigned["other"] == initial["other"]
    assert assigned["verify"] == waiting["verify"] and assigned["follow"] == waiting["follow"]
    final = run()
    assert final["source"]["tries"] == 3 and final["source"]["attempt"] != old["attempt"]
    assert final["source"]["report"]["summary"] == "RESULT_replacement_1"
    assert final["other"] == initial["other"]
    assert "Check replacement" in str(requests["replacement"][0])
    assert "RESULT_replacement_1" in str(requests["auditor"][3])
    assert "RESULT_auditor_4" in str(requests["auditor"][4])
    assert "RESULT_original_1" not in str(requests["auditor"][3:])
    assert not sent.is_set()
    before_release = events("runtime.board")
    release.set()
    if not sent.wait(15):
        raise TimeoutError("late response was never attempted")
    assert inspect() == final
    inspect_owner()
    term.finish()
    term = start()
    assert inspect() == final
    inspect_owner()
    term.finish()
    assert events("runtime.board") == before_release
    assert [len(requests[key]) for key in ("original", "replacement", "auditor")] == [2, 1, 5]
    assert not db.execute("SELECT 1 FROM events WHERE data LIKE '%DELAYED_OLD_REPLY%'").fetchone()
    print("PASS F040 ConPTY", worker, "cancelled", old["attempt"], "reported", final["source"]["attempt"])


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    with tempfile.TemporaryDirectory(prefix="dt-team54-") as directory, ExitStack() as cleanup:
        check(Path(directory), cleanup)
