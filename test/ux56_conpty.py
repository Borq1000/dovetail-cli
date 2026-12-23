"""Windows ConPTY, pywinpty 3.1.2. Build the CLI first. No remote endpoints."""
from contextlib import ExitStack, closing
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import select
import sqlite3
import subprocess
import tempfile
import threading
import time

from winpty import Backend, PtyProcess
from a16_conpty import CLI, NODE, ANSI, Terminal
from mail_conpty import Fixture
from acceptance_conpty import journal


class View(Terminal):
    def __init__(self, cwd, env, cols):
        self.proc = PtyProcess.spawn(
            [NODE, CLI, "--mode", "build", "--permissions", "workspace"],
            cwd=str(cwd), env=env, dimensions=(9, cols), backend=Backend.ConPTY)
        self.output = ""

    def expect(self, marker="›"):
        until = time.monotonic() + 8
        while marker not in self.output:
            if not select.select([self.proc], [], [], max(0, until - time.monotonic()))[0]:
                raise AssertionError(ascii((marker, self.output[-1400:])))
            self.output = ANSI.sub("", self.output + self.proc.read(8192))
        prefix, _, self.output = self.output.partition(marker)
        return prefix

    def key(self, key):
        self.proc.write(key)
        time.sleep(.14)

    def enter(self, command):
        self.key(command)
        self.expect(command)
        self.key("\r")

    def redraw(self):
        while select.select([self.proc], [], [], .08)[0]:
            self.proc.read(8192)
        self.output = ""
        self.key("\x0c")
        while select.select([self.proc], [], [], .10)[0]:
            self.output += self.proc.read(8192)
        screen, self.output = ANSI.sub("", self.output), ""
        return screen


def check(tmp, stack):
    root, home = tmp / "book", tmp / "home"
    root.mkdir()
    home.mkdir()
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "WINDIR", "PATHEXT")
           if k in os.environ}
    env.update(TEMP=str(tmp), TMP=str(tmp), DOVETAIL_HOME=str(home), TERM="xterm-256color",
               GIT_CONFIG_GLOBAL="NUL", GIT_CONFIG_NOSYSTEM="1")
    subprocess.run(["git", "init", "-q", "--template="], cwd=root, env=env, check=True)
    (root / "alpha.txt").write_text("Alpha")
    (root / "bravo.txt").write_text("Bravo")
    sent, calls = [], []
    ready, release = threading.Event(), threading.Event()
    waiting, next_request = threading.Event(), threading.Event()

    class Endpoint(Fixture):
        def do_POST(self):
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            packet = json.loads(raw)
            if self.path == "/mcp":
                if packet["method"] == "tools/call":
                    calls.append(packet["params"])
                    return self.reply({"jsonrpc": "2.0", "id": packet["id"], "result": {
                        "content": [{"type": "text", "text": "SERVER_RESULT"}]}})
                return self.mcp(packet)
            sent.append((self.path, packet, len(raw)))
            message = {"role": "assistant", "content": "DONE"}
            user = packet["messages"][-1]
            if user["role"] == "user" and "CHECK_TRUST" in str(user):
                waiting.set()
                assert next_request.wait(50)
            if user["role"] == "user" and "CHECK_MCP" in str(user):
                ready.set()
                assert release.wait(50)
                message.update(content=None, tool_calls=[{
                    "type": "function", "id": "request_lab",
                    "function": {"name": "mcp_lab__observe", "arguments": '{"text":"sample"}'},
                }])
            self.reply({"choices": [{"message": message,
                       "finish_reason": "tool_calls" if "tool_calls" in message else "stop"}],
                       "usage": {"prompt_tokens": 154, "completion_tokens": 23}})

    server = stack.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Endpoint))
    threading.Thread(target=server.serve_forever, args=(.05,), daemon=True).start()
    stack.callback(server.shutdown)
    base = f"http://127.0.0.1:{server.server_port}"
    profiles = {name: {
        "provider": "custom", "model": name, "protocol": "chat-completions",
        "baseURL": base + "/" + name,
        "capabilities": {"tools": "yes", "streaming": "no", "contextTokens": 65536,
                         "maxOutputTokens": 4096},
    } for name in ("left", "right")}
    (home / "profiles.json").write_text(json.dumps({
        "version": 1, "defaultProfile": "left", "profiles": profiles}))
    (home / "mcp.json").write_text(json.dumps({
        "version": 1, "servers": {"lab": {"url": base + "/mcp"}}}))

    for columns in [160, 60]:
        term = View(root, env, columns)
        stack.callback(term.proc.close, force=True)
        screen = term.expect().rsplit("Dovetail", 1)[-1]
        assert len(screen.splitlines()) <= 8, screen
        for word in ("book", "нет доверия", "Профиль left", "build", "no sandbox",
                     "main", base + "/left", "Ctrl+P"):
            assert word in screen, (word, screen)
        if columns == 160:
            term.send("/ask", '"mode": "ask"')
            term.send("/statusline mode model", '"statusline"')
            term.send("CHECK_TRUST", "workspace все")
            term.enter("y")
            stack.callback(next_request.set)
            assert waiting.wait(8)
            term.proc.setwinsize(8, 24)
            term.key("\x1b[17~")
            term.expect("Команда 0/0")
            term.expect("/trust · ask · left")
            term.key("\x1b[17~")
            next_request.set()
            term.expect('"status":')
            term.expect()
            term.finish()
            sent.clear()
    print("PASS F275 initial 160x9 and 60x9", flush=True)
    term.send("/trust on", "y/N")
    term.send("y", '"trusted": true')
    term.send("/permissions workspace", '"permission": "workspace"')
    term.send("/tasks add Sunflower", '"objective": "Sunflower"')
    term.expect()
    term.send("/palette", "@файл")
    term.key("#sun")
    term.expect("Sunflower")
    term.key("\r")
    term.expect("/goal status ")
    assert not sent
    term.key("\r")
    term.expect('"objective": "Sunflower"')
    term.expect()
    term.key("DRFT")
    term.key("\x1b[D")
    term.key("\x10")
    term.key("@txt")
    term.expect("bravo.txt")
    term.key("\x1b[B")
    term.key("\r")
    term.expect("@bravo.txt")
    term.key("\x1b")
    term.key("!")
    assert "DRF!T" in term.redraw()
    term.key("\x03")
    term.key("\x10")
    term.key(">architect")
    term.key("\r")
    term.expect("/roster get architect")
    term.key("\x1b")
    term.key("\x10")
    term.key("session and permissions")
    term.key("\r")
    term.expect("/status")
    term.key("\x1b")
    assert not sent
    print("PASS F276 task, file, specialist, description, no dispatch, Esc cursor", flush=True)

    term.proc.setwinsize(32, 160)
    term.send("/route build right", '"build": "right"')
    for command, expected in [("/compare left,right", ["left", "right"]),
                              ("/delegate build", ["right"])]:
        task = "Inspect bravo.txt"
        before = len(sent)
        preview = term.send(command + " " + task, "[y/N]")
        assert len(sent) == before
        for name in expected:
            assert base + "/" + name in preview, preview
        assert preview.count('"taskBytes": ' + str(len(task))) == len(expected), preview
        term.send("y", "Номера совместимых")
        term.key("\r")
        term.expect("No patch applied")
        term.expect()
        assert sorted(body["model"] for _, body, _ in sent[before:]) == expected
        for path, body, _ in sent[before:]:
            assert path == "/" + body["model"] + "/chat/completions"
            assert any(m["role"] == "user" and m["content"] == task for m in body["messages"])
    before = len(sent)
    term.send("/delegate build REFUSED", "[y/N]")
    term.send("n")
    term.send("/model right", "[y/N]")
    term.send("n")
    assert len(sent) == before
    print("PASS F277 compare, routed delegation, denial", flush=True)

    term.send("/mcp connect lab", "[y/N]")
    term.send("y", "[y/N]")
    term.send("y", "mcp_lab__observe")
    term.expect()
    term.send("/statusline step usage context", '"statusline"')
    preview = term.send("CHECK_MCP", "workspace все")
    assert base + "/left" in preview
    term.enter("workspace")
    stack.callback(release.set)
    assert ready.wait(8)
    # Built-in protocol margin (64) and runner reservation (512).
    assert str(sent[-1][2] + 64 + 512) + " bytes" in preview, sent[-1][2]
    metrics = journal(home, "runtime.metrics")[-1]["metrics"]
    step = journal(home, "state.changed")[-1]["step"]
    with closing(sqlite3.connect((home / "history.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
        def events():
            return db.execute("SELECT COUNT(*) FROM events").fetchone()[0]
        before_review = events()
        term.proc.setwinsize(10, 60)
        term.key("\x1b[17~")
        term.key("\x1b[C")
        pages = [term.redraw()]
        for _ in range(5):
            term.key("\x1b[6~")
            pages.append(term.redraw())
        display = "\n".join(pages)
        assert f"Шаг {step}" in display, display
        assert f'Порог сжатия {metrics["threshold"]} B' in display, display
        assert f'~{metrics["size"]} / 65536 tok' in display, display
        assert events() == before_review
        term.key("\x1b[17~")
    print("PASS F284 live 60x10, step, threshold, window and unchanged journal", flush=True)
    release.set()
    term.expect("MCP → lab")
    term.expect("17 bytes (JSON arguments)")
    term.expect("PgDn")
    assert not calls
    term.key("\x1b[6~")
    screen = term.redraw()
    assert "mcp_lab__observe" in screen and "N отказ" in screen, screen
    term.key("\x1b[6~")
    assert base + "/mcp" in term.redraw()
    term.send("y", "SERVER_RESULT")
    assert len(calls) == 1 and calls[0]["arguments"] == {"text": "sample"}
    term.send("n", '"status":')
    term.expect()
    assert "SERVER_RESULT" not in str(sent)
    usage = journal(home, "runtime.metrics")[-1]["metrics"]
    assert usage["input"] == 308
    term.proc.setwinsize(24, 80)
    term.key("\x1b[17~")
    term.key("\x1b[C")
    assert f'{usage["input"]}↑ {usage["output"]}↓' in term.redraw()
    term.key("\x1b[17~")
    term.send("/model right", "empty | edit")
    term.send("empty", "[y/N]")
    term.send("y", '"profile": "right"')
    before = len(sent)
    preview = term.send("PRIVATE", "workspace все")
    assert base + "/right" in preview
    term.send("n", '"status":')
    assert len(sent) == before
    term.finish()
    print("PASS F277 MCP recipient, JSON bytes, withheld result, fresh profile consent", flush=True)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
        check(Path(folder), stack)
