"""N06 / F036. Real interactive CLI and persistent storage, local synthetic HTTP peers."""
from contextlib import closing, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import argparse
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
import threading
import time

from winpty import Backend, PtyProcess

repo = Path(__file__).resolve().parents[1]
node = repo / "node_modules/node/bin/node.exe"
cli = repo / "dist/src/cli.js"
names = ("alpha", "bravo", "charlie")
marker = "Do not read source.txt STEER_CHARLIE_901"
new_instruction = "STEER_BRAVO_902"
tool = "mcp_lab__observe"
release = {name: threading.Event() for name in names}
started = {name: threading.Event() for name in names}
sent = {name: [] for name in names}
calls = []
dropped = threading.Event()


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, body):
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def mcp(self, body):
        method = body["method"]
        if "id" not in body:
            self.send_response(202)
            self.end_headers()
            return
        if method == "initialize":
            result = {"protocolVersion": body["params"]["protocolVersion"],
                      "serverInfo": {"name": "local", "version": "1"}, "capabilities": {"tools": {}}}
        elif method == "tools/list":
            result = {"tools": [{"name": "observe", "inputSchema": {
                "type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}}]}
        elif method == "tools/call":
            calls.append(body["params"]["arguments"])
            result = {"content": [{"type": "text", "text": "RELEASE_" + calls[-1]["text"]}]}
        else:
            raise AssertionError(method)
        self.reply({"jsonrpc": "2.0", "id": body["id"], "result": result})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/mcp":
            self.mcp(body)
            return
        name = body["model"]
        sent[name].append(body)
        if len(sent[name]) == 1:
            started[name].set()
            assert release[name].wait(90), "driver never released " + name
            call = {"name": tool, "arguments": json.dumps({"text": name})}
            if name == "charlie":
                call = {"name": "read_file", "arguments": '{"path":"source.txt"}'}
            message = {"role": "assistant", "content": None, "tool_calls": [
                {"id": "request_" + name, "type": "function", "function": call}]}
        elif name == "charlie" and len(sent[name]) == 2:
            self.close_connection = True
            dropped.set()
            return
        elif name == "charlie" and len(sent[name]) == 3:
            # Exercise a separate, permitted observation after recovery. Do
            # not rely on an extra turn asking for an irrelevant failing test.
            message = {"role": "assistant", "content": None, "tool_calls": [
                {"id": "request_recovery", "type": "function", "function": {
                    "name": "read_file", "arguments": '{"path":"recovery.txt"}'}}]}
        else:
            message = {"role": "assistant", "content": "DONE_" + name}
        self.reply({"choices": [{"index": 0, "message": message,
                                "finish_reason": "tool_calls" if "tool_calls" in message else "stop"}],
                    "usage": {"prompt_tokens": 100, "completion_tokens": 10}})


def seed(root, home, env, port):
    subprocess.run(["git", "init", "--template=", "-q"], cwd=root, env=env, check=True)
    (root / "source.txt").write_text("STALE_READ", encoding="utf-8")
    (root / "recovery.txt").write_text("POST_RESTART_OBSERVATION", encoding="utf-8")
    (home / "mcp.json").write_text(json.dumps({"version": 1, "servers": {"lab": {
        "url": f"http://127.0.0.1:{port}/mcp", "agents": ["alpha", "bravo"]}}}), encoding="utf-8")
    setup = r"""
import {Config} from "./dist/src/config.js";
import {Store} from "./dist/src/store/index.js";
import {AgentRegistry} from "./dist/src/runtime/registry.js";
import {Board} from "./dist/src/runtime/board.js";
const [root,home,port,...names]=process.argv.slice(1);
const config=new Config(home,root);
config.trust(true);
const registry=new AgentRegistry(config);
for(const model of names){
  config.save(model,{provider:"custom",protocol:"chat-completions",model,
    baseURL:"http://127.0.0.1:"+port+"/"+model,
    capabilities:{tools:"yes",streaming:"no",contextTokens:65536,maxOutputTokens:512},
    tariff:{currency:"USD",input:1,output:1}});
  await registry.command("create "+model+" "+JSON.stringify({
    mode:"build",profile:model,instructions:"Inspect "+model,
    ...(model==="charlie"?{tools:["read_file"]}:{tools:["mcp_lab__observe"],mcp:["lab"]})
  }),async()=>true);
}
const db=new Store(root,home);
const {id}=db.create("alpha","build");
const board=new Board(db,id);
board.plan(names.map(key=>({key,agent:key,objective:"Inspect "+key,after:[],paths:[key+".txt"]})));
console.log(id,board.list()[0].board);
db.close();
"""
    return subprocess.check_output([str(node), "--input-type=module", "-e", setup,
                                    str(root), str(home), str(port), *names],
                                   text=True, cwd=repo, env=env).split()


@contextmanager
def visit(root, env, session):
    proc = PtyProcess.spawn([str(node), str(cli), "resume", session, "--max-steps", "4"],
                            backend=str(Backend.ConPTY),
                            cwd=str(root), env=env, dimensions=(40, 192))
    proc.fileobj.settimeout(30)
    output = ""

    def enter(value):
        if value:
            proc.write(value)
            if value == "\x1b":
                return
            # Enter must arrive as a separate read. When Node is busy, a
            # timed sleep can coalesce the two writes into a literal paste.
            wait("? " + value if value in ("y", "n") else value)
        proc.write("\r")

    def wait(marker):
        nonlocal output
        deadline = time.monotonic() + 35
        try:
            while marker not in output:
                if time.monotonic() > deadline:
                    raise TimeoutError
                output += proc.read(8192)
        except Exception as exc:
            raise TimeoutError(ascii((marker, output[-1500:]))) from exc
        offset = output.index(marker) + len(marker)
        seen, output = output[:offset], output[offset:]
        return seen

    try:
        boot = wait("›")
        enter("/permissions workspace")
        wait('"permission": "workspace"')
        enter("/team team")
        wait('"strategy": "team"')
        yield enter, wait, boot
        enter("/exit")
        for _ in range(120):
            if not proc.isalive():
                break
            time.sleep(.05)
        assert not proc.isalive()
    finally:
        proc.close(force=True)


def check_history(enter, wait, recipient, message_id, expected):
    # Inspect the operator's restored log independently of the SQLite assertions.
    enter("/agent " + recipient + " log")
    wait("\n[")
    history = json.loads("[" + wait("\n]"))
    mail = [item for e in history if e["type"] == "runtime.mail" for item in e["data"]["items"]]
    assert [(item["id"], item["state"]) for item in mail] == [(message_id, "queued")], mail
    receipts = [e["data"] for e in history if e["type"] == "runtime.receipt"]
    assert receipts == [{"ids": [message_id], "state": state} for state in expected], receipts


def wait_receipts(wait, message_id, states):
    for state in states:
        wait('"state": "' + state + '"')
        wait(message_id)


def check(home, board, message_id, recovered, both, supersede):
    with closing(sqlite3.connect(f"file:{home.as_posix()}/history.sqlite?mode=ro", uri=True)) as db:
        events = [(kind, json.loads(data)) for kind, data in
                  db.execute("SELECT type,data FROM events ORDER BY seq")]
        mail = [m for kind, data in events if kind == "runtime.mail" for m in data["items"]]
        assert len(mail) == 1 + supersede and mail[0]["to"] == board + "-charlie" and mail[0]["text"] == marker, mail
        assert mail[0]["id"] == message_id and mail[0]["state"] == "queued", mail
        expected = ["delivered", "dispatched"] + (["delivered", "dispatched", "accepted"] if recovered else [])
        receipts = [data for kind, data in events if kind == "runtime.receipt"]
        assert [data["state"] for data in receipts if data["ids"] == [message_id]] == expected
        results = [data for kind, data in events if kind == "runtime.activity"
                   and data["id"] == mail[0]["to"] and data["type"] == "tool.result"]
        assert len(results) == 1 + recovered, results
        assert "Cancelled by newer user instruction" in results[0]["detail"], results
        if recovered:
            assert json.loads(results[1]["detail"])["path"] == "recovery.txt", results
        if supersede:
            assert mail[1]["to"] == board + "-bravo" and mail[1]["text"] == new_instruction
            assert [data["state"] for data in receipts if data["ids"] == [mail[1]["id"]]] == [
                "delivered", "dispatched", "accepted"]
        assert len(receipts) == len(expected) + 3 * supersede
        effects = {data["operationId"]: data["args"]["agent"] for kind, data in events
                   if kind == "operation.approved"}
        approved = names[:2] if both else names[:1]
        assert list(effects.values()) == [board + "-" + name for name in approved], effects
        decisions = [data for kind, data in events if kind == "runtime.approval"]
        assert len(decisions) == 6 + len(approved)
        assert len({d["batch"] for d in decisions}) == 1
        assert len({d["request"] for d in decisions}) == len(decisions)
        assert [(d["agent"], d["approved"]) for d in decisions if d["name"] == "MCP call"] == [
            (board + "-alpha", True), (board + "-bravo", both)]
        assert [(d["agent"], d["approved"]) for d in decisions if d["name"] == "MCP result"] == [
            (agent, supersede or agent.endswith("-alpha")) for agent in effects.values()]
        for decision in decisions:
            if decision["name"] == "MCP result":
                assert effects[decision["operation"]] == decision["agent"]
        assert "RELEASE_bravo" not in str(events), "withheld result persisted"
        assert "An effect is unknown" not in str(events), "a worker observed a sibling's active effect as unknown"
        assert "Unavailable:" not in str(events), "missing candidate"
        assert db.execute("SELECT count(*) FROM ops WHERE finished IS NULL").fetchone()[0] == 0
        assert db.execute("SELECT profile FROM ledger WHERE actual IS NULL AND reserved>0").fetchall() == [
            ("charlie",)]
    assert calls == [{"text": name} for name in approved], calls
    assert "RELEASE_alpha" in str(sent["alpha"][-1])
    assert "RELEASE_alpha" not in str(sent["bravo"] + sent["charlie"])
    assert "RELEASE_bravo" not in str(sent)
    if supersede:
        assert "Result withheld due to newer instructions" in str(sent["bravo"])
        assert new_instruction in str(sent["bravo"][1])
        assert new_instruction not in str(sent["alpha"] + sent["charlie"] + calls)
    elif both:
        assert "Result withheld by user" in str(sent["bravo"])
    cancelled = [json.loads(m["content"]) for m in sent["charlie"][1]["messages"]
                 if m.get("tool_call_id") == "request_charlie"]
    assert len(cancelled) == 1 and cancelled[0]["ok"] is False, cancelled
    assert cancelled[0]["content"] == results[0]["detail"], cancelled
    assert "STALE_READ" not in str(sent) and "STALE_READ" not in str(events)
    assert marker not in str(sent["alpha"] + sent["bravo"] + calls)
    assert len(sent["charlie"]) == (4 if recovered else 2), len(sent["charlie"])
    assert "POST_RESTART_OBSERVATION" not in str(sent["alpha"] + sent["bravo"] + sent["charlie"][:3])
    if recovered:
        observed = [m for m in sent["charlie"][3]["messages"] if m.get("tool_call_id") == "request_recovery"]
        assert len(observed) == 1 and "POST_RESTART_OBSERVATION" in observed[0]["content"], observed
    # Chat Completions replays prior messages for the follow-up step too.
    for i, packet in enumerate(sent["charlie"]):
        copies = [m["role"] for m in packet["messages"] if marker in str(m)]
        assert copies == (["user"] if i else []), copies
    return {"requests": {name: len(data) for name, data in sent.items()},
            "decisions": len(decisions), "calls": calls,
            "receipts": [r["state"] for r in receipts], "recovered": recovered,
            "byId": {m["id"]: [r["state"] for r in receipts if m["id"] in r["ids"]] for m in mail}}


def exercise(temp, port, both, supersede):
    root, home = temp / "project", temp / "state"
    root.mkdir()
    home.mkdir()
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR")
           if k in os.environ}
    env.update(TEMP=str(temp), TMP=str(temp), DOVETAIL_HOME=str(home),
               TERM="xterm-256color", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="NUL")
    session, board = seed(root, home, env, port)
    recipient = board + "-charlie"
    with visit(root, env, session) as (enter, wait, _):
        enter("/board run")
        wait("y/N")
        enter("y")
        # Confirm both endpoints and their catalogues, after checking the actual owner.
        for _ in range(4):
            preview = wait("y/N")
            assert re.search(board + r"-(alpha|bravo) \(\1\)", preview), ascii(preview)
            enter("y")
        assert all(event.wait(30) for event in started.values()), "three live workers required"
        release["alpha"].set()
        wait(board + "-alpha (alpha)")
        wait('"text":"alpha"')
        wait("y/N")
        release["bravo"].set()
        wait("Разрешения 2")
        enter("/tell " + recipient + " " + marker)
        wait('"queued"')
        wait("[")
        message_id, = json.loads("[" + wait("]"))
        assert message_id.endswith("@" + recipient), message_id
        assert not calls, "a message must not approve or dispatch a call"
        release["charlie"].set()
        wait_receipts(wait, message_id, ("delivered", "dispatched"))
        assert dropped.wait(30)
        enter("y")
        wait(board + "-bravo (bravo)")
        wait('"text":"bravo"')
        wait("y/N")
        enter("y" if both else "n")
        wait(board + "-alpha (alpha)")
        wait("RELEASE_alpha")
        wait("y/N")
        enter("y")
        if both:
            wait(board + "-bravo (bravo)")
            wait("RELEASE_bravo")
            wait("y/N")
            if supersede:
                # The server has replied. A stale yes cannot release that
                # response or turn the completed effect into an unknown one.
                enter("/tell " + board + "-bravo " + new_instruction)
                wait('"queued"')
                enter("y")
            else:
                enter("\x1b")
        wait("Номера совместимых")
        enter("")
        wait("No patch applied")
        wait("неподтверждённые инструкции")
    pending = check(home, board, message_id, False, both, supersede)
    print(json.dumps(pending))
    with visit(root, env, session) as (enter, wait, boot):
        assert '"unconfirmed"' in boot and message_id in boot and '"state": "dispatched"' in boot
        check_history(enter, wait, recipient, message_id, pending["byId"][message_id])
        enter("/approvals history")
        wait('"name": "MCP result"')
        enter("/board retry charlie charlie Resume review")
        wait('"feedback": "Resume review"')
        enter("/board run")
        wait("y/N")
        enter("y")
        wait_receipts(wait, message_id, ("delivered", "dispatched", "accepted"))
        wait("DONE_charlie")
        wait("Номера совместимых")
        enter("")
        wait("No patch applied")
    accepted = check(home, board, message_id, True, both, supersede)
    with visit(root, env, session) as (enter, wait, boot):
        assert '"unconfirmed"' not in boot
        enter("/mail")
        wait("\n[]")
        check_history(enter, wait, recipient, message_id, accepted["byId"][message_id])
    print(json.dumps(accepted))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--both", action="store_true", help="approve both calls but withhold the second result")
    parser.add_argument("--supersede", action="store_true", help="steer Bravo during its own MCP result review")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as temp, ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            exercise(Path(temp), server.server_port, args.both or args.supersede, args.supersede)
        finally:
            for event in release.values():
                event.set()
            server.shutdown()
