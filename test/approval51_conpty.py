"""F027, F028. ConPTY, private Git copies, loopback Chat Completions and MCP."""
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import tempfile
import threading

from a16_conpty import CLI, NODE, Terminal
from acceptance_conpty import journal
from mail_conpty import Fixture, names, seed, tool


def check(temp, stack):
    root, home = temp / "project", temp / "state"
    root.mkdir()
    home.mkdir()
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR")
           if k in os.environ}
    env.update(TEMP=str(temp), TMP=str(temp), DOVETAIL_HOME=str(home),
               TERM="xterm-256color", GIT_CONFIG_GLOBAL="NUL", GIT_CONFIG_NOSYSTEM="1")
    started = {name: threading.Event() for name in names}
    release = {name: threading.Event() for name in names}
    requests = {name: [] for name in names}
    calls = []

    class Peer(Fixture):
        def mcp(self, body):
            if body["method"] != "tools/call":
                return super().mcp(body)
            assert body["params"]["name"] == "observe"
            args = body["params"]["arguments"]
            calls.append(args)
            self.reply({"jsonrpc": "2.0", "id": body["id"], "result": {
                "content": [{"type": "text", "text": "RELEASE_" + args["text"]}]
            }})

        def do_POST(self):
            if self.path == "/mcp":
                return super().do_POST()
            packet = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            name = packet["model"]
            requests[name].append(packet)
            message = {"role": "assistant", "content": "DONE_" + name}
            if len(requests[name]) == 1:
                started[name].set()
                assert release[name].wait(60), name
                if name == "charlie":
                    self.send_error(503, "RAW_PROVIDER_DETAIL")
                    return
                assert tool in [t["function"]["name"] for t in packet["tools"]]
                message.update(content=None, tool_calls=[{
                    "type": "function", "id": "request_" + name,
                    "function": {"name": tool, "arguments": json.dumps({"text": name})},
                }])
            self.reply({"choices": [{"message": message,
                                     "finish_reason": "tool_calls" if "tool_calls" in message else "stop"}],
                        "usage": {"prompt_tokens": 100, "completion_tokens": 10}})

    server = stack.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Peer))
    threading.Thread(target=server.serve_forever, args=(.05,), daemon=True).start()
    stack.callback(server.shutdown)
    session, board = seed(root, home, env, server.server_port)
    workers = {name: board + "-" + name for name in names}

    def start(narrow=False):
        term = Terminal([NODE, CLI, "resume", session, "--max-steps", "4"], root, env)
        stack.callback(term.proc.close, force=True)
        term.expect()
        if narrow:
            term.proc.setwinsize(30, 80)
        term.send("/permissions workspace", '"permission": "workspace"')
        term.send("/team team", '"strategy": "team"')
        return term

    term = start(narrow=True)
    for event in release.values():
        stack.callback(event.set)

    def reply(value):
        term.proc.write(value)
        term.expect("? " + value)
        term.proc.write("\r")

    term.send("/board run", "y/N")
    reply("y")
    for _ in range(4):
        setup = term.expect("y/N")
        assert any(workers[n] + " (" + n + ")" in setup for n in names[:2]), setup
        reply("y")
    assert all(event.wait(20) for event in started.values()), "three live workers required"
    release["alpha"].set()
    term.expect('"text":"alpha"')
    term.expect("y/N")
    release["bravo"].set()
    term.expect("Разрешения 2")
    queued = term.expect("y/N")
    for name, prefix in [("alpha", "→ "), ("bravo", "  ")]:
        assert prefix + workers[name] + " MCP call " + tool in queued, queued
    assert not calls and not journal(home, "operation.approved")
    assert not [d for d in journal(home, "runtime.approval") if d["name"] == "MCP call"]
    reply("y")
    term.expect('"text":"bravo"')
    # Long labels are printed in full above the live prompt at this width.
    term.expect("Разрешения 1")
    remaining = term.expect("y/N")
    assert "→ " + workers["bravo"] + " MCP call " + tool in remaining, remaining
    reply("n")
    term.expect("RELEASE_alpha")
    term.expect("Разрешения 1")
    review = term.expect("y/N")
    assert "→ " + workers["alpha"] + " MCP result " + tool in review, review
    reply("y")
    release["charlie"].set()
    term.expect("Номера совместимых")
    term.proc.write("\r")
    term.expect("No patch applied")
    term.expect()

    def members():
        return {m["id"]: m for m in journal(home, "runtime.member")}

    def jobs():
        return {j["key"]: j for j in journal(home, "runtime.board")[-1]["jobs"]}

    before = members()
    blocked = jobs()
    decisions = journal(home, "runtime.approval")
    assert len(decisions) == 7 and len({d["batch"] for d in decisions}) == 1, decisions
    assert all(d["attempt"] == before[d["agent"]]["attempt"] for d in decisions)
    assert [(d["agent"], d["decision"]) for d in decisions if d["name"] == "MCP call"] == [
        (workers["alpha"], "approved"), (workers["bravo"], "refused")]
    effect, = journal(home, "operation.approved")
    assert effect["args"] == {"agent": workers["alpha"], "role": "alpha", "name": tool}
    result, = [d for d in decisions if d["name"] == "MCP result"]
    assert result["approved"] and result["operation"] == effect["operationId"]
    finished, = journal(home, "operation.finished")
    assert finished["operationId"] == effect["operationId"]
    assert calls == [{"text": "alpha"}], calls
    assert "RELEASE_alpha" in str(requests["alpha"][1])
    assert "RELEASE_alpha" not in str(requests["bravo"] + requests["charlie"])
    print("PASS F027 80 columns, two owners, two decisions, one tools/call")

    def inspect(name, state, reason, *actions):
        worker = workers[name]
        member = before[worker]
        assert member["state"] == state and reason in member["problem"], member
        assert blocked[name]["state"] == "blocked"
        term.proc.write("\x1b[B")
        term.expect(f"{worker} · {name} / {name} · {state}")
        term.proc.write("\x1b[C")
        term.expect("· card ·")
        card = term.expect("← назад")
        for token in [worker, reason, "Попытка " + member["attempt"], *actions,
                      blocked[name]["attempt"], f"/board retry {name} {name} "]:
            assert token in card, (token, card)
        assert "RAW_PROVIDER_DETAIL" not in card
        term.proc.write("\x1b[D")
        term.expect("Esc назад")

    def problems():
        term.proc.write("\x1b[17~")
        term.expect("Команда 0/3")
        term.expect("Esc назад")
        inspect("bravo", "blocked", "Permission required: " + tool, "/approvals history")
        inspect("charlie", "failed", "HTTP 503 provider request failed", "/cost", "/stats http")
        term.proc.write("\x1b[17~")
        term.expect()

    problems()
    term.finish()
    term = start()
    problems()
    term.send("/approvals history", '"items": [')
    history = term.expect()
    for name in names[:2]:
        assert before[workers[name]]["attempt"] in history and workers[name] in history, history
    assert '"decision": "refused"' in history and '"decision": "approved"' in history, history
    assert "RELEASE_alpha" not in history
    term.send("/stats http", '"latest": [')
    stats = term.expect()
    failed = before[workers["charlie"]]["attempt"]
    assert '"status": 503' in stats and '"state": "http-error"' in stats, stats
    assert failed in stats and workers["charlie"] in stats and "RAW_PROVIDER_DETAIL" not in stats
    term.send("/cost", '"profile": "charlie"')
    held = term.expect()
    assert failed in held and '"actual": null' in held, held
    prior_requests = sum(map(len, requests.values()))

    def still_blocked():
        assert jobs()["bravo"] == blocked["bravo"]
        assert members()[workers["bravo"]] == before[workers["bravo"]]
        assert len(requests["bravo"]) == 1 and calls == [{"text": "alpha"}]
        assert journal(home, "runtime.approval") == decisions

    # Retry the original specialist. A recovered HTTP response without an
    # integrated change cannot turn a build assignment into a success.
    term.send("/board retry charlie charlie Inspect service again", '"feedback": "Inspect service again"')
    term.expect()
    still_blocked()
    term.send("/board run", "y/N")
    reply("y")
    term.expect("DONE_charlie")
    term.expect("Номера совместимых")
    term.proc.write("\r")
    term.expect("No patch applied")
    term.expect()
    second = jobs()["charlie"]
    recovered = members()[workers["charlie"]]
    assert second["tries"] == 2 and second["attempt"] != blocked["charlie"]["attempt"]
    assert second["state"] == "blocked" and second["report"]["risk"] == "No verified integration"
    assert recovered["attempt"] != failed and "503" not in recovered.get("problem", "")
    assert recovered["summary"] == "DONE_charlie" and len(requests["charlie"]) == 2
    still_blocked()

    # Reassign only that key to a reader so a review can be reported.
    term.send("/board retry charlie reviewer Review the service response", '"agent": "reviewer"')
    term.expect()
    still_blocked()
    term.send("/board run", "y/N")
    reply("y")
    term.expect('"state": "reported"')
    term.expect()
    after = jobs()
    assert after["charlie"]["tries"] == 3 and after["charlie"]["attempt"] != second["attempt"]
    assert after["charlie"]["state"] == "reported"
    assert sum(map(len, requests.values())) == prior_requests + 2
    assert members()[workers["charlie"]]["attempt"] != recovered["attempt"]
    still_blocked()
    term.finish()
    print("PASS F028 refusal and HTTP 503 cards survived restart, independent retry reported")


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    with tempfile.TemporaryDirectory(prefix="dt-approval51-") as directory, ExitStack() as cleanup:
        check(Path(directory), cleanup)
