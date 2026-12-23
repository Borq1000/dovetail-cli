"""ConPTY delivery and interruption regression, based on the 91d0886 negative control. Uses synthetic loopback replies only."""
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import threading
import time

from winpty import PtyProcess

repo = Path(__file__).resolve().parents[1]
node = repo / "node_modules/node/bin/node.exe"
cli = repo / "dist/src/cli.js"
assert node.is_file() and cli.is_file(), "Build before running"
events = {"left": threading.Event(), "right": threading.Event()}
release = threading.Event()
sent = []
marker = "STEER_AUDIT_812"
direct = "DASHBOARD_PRIVATE_296" if os.getenv("DOVETAIL_TEST_DIRECT") else None
dashboard = direct or os.getenv("DOVETAIL_TEST_DASHBOARD")


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        model = payload["model"]
        sent.append(payload)
        if not events[model].is_set():
            events[model].set()
            if not release.wait(25):
                raise TimeoutError("driver did not release concurrent requests")
            instruction = {"name": "read_file", "arguments": '{"path":"sample.txt"}'}
            message = {"role": "assistant", "content": None, "tool_calls": [
                {"id": "read_" + model, "type": "function", "function": instruction}
            ]}
        else:
            message = {"role": "assistant", "content": "READY_" + model}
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


def run(server, temp):
    root = temp / "Проект с пробелами"
    home = temp / "state"
    root.mkdir()
    home.mkdir()
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR")
           if k in os.environ}
    env.update(TEMP=str(temp), TMP=str(temp), DOVETAIL_HOME=str(home),
               TERM="xterm-256color", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="NUL")
    # Pure decoder + one visible row. No model or terminal I/O in this timing.
    subprocess.run([str(node), "--input-type=module", "-e", r"""
import { Decoder, BufferLine } from "./dist/src/tui/input.js";
import { statusLine } from "./dist/src/tui/menu.js";
import assert from "node:assert/strict";
const status = {model:"review-profile", mode:"build", step:"idle", context:"31000 B",
                usage:"11 calls", isolation:"Docker", background:"2 workers"};
for (const n of [60,70,71,80,96,112,140])
  console.log(n, statusLine(status, n-1));
const body = "/exit\n" + "const x=1;\n".repeat(24000) + "конец";
const input = "\x1b[200~" + body + "\x1b[201~";
const times = [];
for (let i=0; i<20; i++){
  const decoder = new Decoder(), line = new BufferLine();
  const started = performance.now();
  let emitted = 0;
  for (let j=0; j<input.length; j+=4096) {
    for (const key of decoder.feed(input.slice(j, j+4096))){
      assert.equal(key.name, "paste");
      line.insert(key.text, true);
      emitted++;
    }
  }
  assert.equal(emitted, 1);
  assert.equal(line.value(), "/" + body);
  assert(line.view(110).text.endsWith("конец"));
  times.push(performance.now()-started);
}
times.sort((a,b)=>a-b);
console.log("decoder-only",JSON.stringify({
  bytes:Buffer.byteLength(body), samples:times.length,p95ms:times[18],maxMs:times[19]
}));
"""], cwd=repo, env=env, check=True)
    subprocess.run(["git", "init", "-q", "--template="], cwd=root, env=env, check=True)
    (root / "sample.txt").write_text("VISIBLE_SAMPLE_54", encoding="utf-8")
    profiles = {name: {
        "provider": "custom", "model": name, "protocol": "chat-completions",
        "baseURL": f"http://127.0.0.1:{server.server_port}/{name}",
        "capabilities": {"tools": "yes", "streaming": "no", "contextTokens": 65536,
                         "maxOutputTokens": 4096},
        "tariff": {"currency": "USD", "input": 1, "output": 1}
    } for name in events}
    (home / "profiles.json").write_text(json.dumps({
        "version": 1, "defaultProfile": "left", "profiles": profiles
    }), encoding="utf-8")
    proc = PtyProcess.spawn([str(node), str(cli), "--mode", "build",
                             "--permissions", "workspace", "--max-steps", "4"],
                            cwd=str(root), env=env, dimensions=(32, 112))
    proc.fileobj.settimeout(12)
    output = ""

    def send(value):
        proc.write(value)
        time.sleep(0.13)

    def enter(value):
        send(value)
        send("\r")

    def wait(value):
        nonlocal output
        try:
            while value not in output:
                output += proc.read(8192)
        except Exception as exc:
            raise TimeoutError(ascii((value, output[-500:]))) from exc
        match = output.index(value) + len(value)
        seen, output = output[:match], output[match:]
        return seen

    try:
        wait("›")
        enter("/trust on")
        wait("y/N")
        enter("y")
        wait('"trusted": true')
        enter("/build")
        wait('"mode": "build"')
        enter("/permissions workspace")
        wait('"permission": "workspace"')
        enter("/compare left,right Inspect sample")
        wait("y/N")
        enter("y")
        assert all(event.wait(12) for event in events.values()), "missing overlap"
        enter("/agents")
        busy = wait('"agents":')
        send("\x15")  # clear restored /agents text
        if dashboard:
            send("\x1b[17~")
            wait("Команда 2/2")
            send("\x1b[B")
            send("\r")
            wait("✎")
            send("Проверка черновика")
            wait("Проверка черновика")
            if direct:
                send("\x15")
                enter(direct)
                wait('"queued"')
            send("\x1b[17~")
            send("\x15")
            enter("/agent all")
            wait('"focus": "all"')
            enter("/dashboard")
            wait("Команда 2/2")
            send("\t")
            wait("feed")
            send("\t")
            wait("diff")
            send("\x1b[17~")
            wait("all ›")
        enter(marker)
        wait(marker)
        if dashboard:
            wait('"queued"')
            send("/log")
            wait("/log")
            send("\r")
        else:
            enter("/log")
            wait("/log")
        wait(marker)
        release.set()
        preview = wait("Номера совместимых")
        send("\r")
        wait("No patch applied")
        time.sleep(0.15)
        enter("/agents")
        wait('"background": ""')
        enter("/usage")
        wait('"calls":')
        enter("/exit")
        for _ in range(120):
            if not proc.isalive():
                break
            time.sleep(.05)
        assert not proc.isalive()
    finally:
        release.set()
        proc.close(force=True)

    with closing(sqlite3.connect(f"file:{home.as_posix()}/history.sqlite?mode=ro", uri=True)) as db:
        rows = db.execute("SELECT type, data FROM events ORDER BY seq").fetchall()
        accepted = [value for kind,value in rows if kind=="runtime.receipt" and json.loads(value)["state"]=="accepted"]
        assert len(accepted)==2,rows[-10:]
        assert {r["model"] for r in sent if marker in str(r)}==set(events),sent
        assert any(marker in data for kind,data in rows if kind=="runtime.mail")
        assert not any("VISIBLE_SAMPLE_54" in str(r) for r in sent), "stale tool calls must be suppressed"
        assert all("READY_"+name in preview for name in events),preview
        # No tool was executed, so no empty verification round is needed.
        # Each worker gets exactly one copy in its replacement user turn.
        for model in events:
            packets = [r for r in sent if r["model"] == model]
            assert len(packets) == 2 and marker not in str(packets[0])
            assert str(packets[1]).count(marker) == 1
            assert [m["role"] for m in packets[1]["messages"] if marker in str(m)] == ["user"]
        assert [k for k,d in rows if marker in d] == ["runtime.mail"]
        if direct:
            private = [item for kind, data in rows if kind == "runtime.mail"
                       for item in json.loads(data)["items"] if item["text"] == direct]
            assert len(private) == 1 and private[0]["to"].endswith("-2"), private
            addressed = [r for r in sent if direct in str(r)]
            assert len(addressed) == 1 and addressed[0]["model"] == private[0]["profile"], addressed
            assert str(addressed[0]).count(direct) == 1
            assert [m["role"] for m in addressed[0]["messages"] if direct in str(m)] == ["user"]
        print(json.dumps({
            "profilesStarted": sorted({r["model"] for r in sent}),
            "requests": len(sent),
            "resultsContainingSample": sum("VISIBLE_SAMPLE_54" in str(r) for r in sent),
            "liveInspector": "agents" in busy,
            "markerEchoAndLog": True,
            "workersCountInPTY": "2 workers" in busy + preview,
            "steeringInRequests": sum(marker in str(r) for r in sent),
            "steeringInHistory": sum(marker in data for _, data in rows),
            **({"directRecipient": private[0]["profile"]} if direct else {}),
            "persistentSessions": db.execute("SELECT count(*) FROM sessions").fetchone()[0],
            "parentWorkerResults": sum(kind == "worker.result" for kind, _ in rows),
            "parentToolStarts": sum(kind == "tool.started" for kind, _ in rows),
            "previewBoth": all("READY_" + name in preview for name in events)
        }, ensure_ascii=False))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder, ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            run(server, Path(folder))
        finally:
            server.shutdown()
