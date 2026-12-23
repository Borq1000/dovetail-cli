"""Run after tsc on Windows with pywinpty 3.1.2. Only a loopback contract server."""
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import zlib

from winpty import PtyProcess

repo = Path(__file__).resolve().parents[1]
node = str(repo / "node_modules/node/bin/node.exe")
cli = str(repo / "dist/src/cli.js")
# Same fixture as test/vision.test.ts, including a private ancillary chunk.
sample = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAFXRFWHRDb29raWUAcHJpdmF0ZS1tYXJrZXKGkkanAAAAEUlEQVR4nGP4z8j0P5+HiwEADwMChz1jhiQAAAAASUVORK5CYII="
requests = []


def green_frame():
    original = base64.b64decode(sample)
    block = b"IDAT" + zlib.compress(bytes([0, 0, 255, 0, 255, 0, 0, 0, 0]))
    return (original[:33] + (len(block) - 4).to_bytes(4, "big") + block +
            zlib.crc32(block).to_bytes(4, "big") + original[-12:])


def colors(body):
    values = []
    for part in body["input"][0]["content"][1:]:
        frame = base64.b64decode(part["image_url"].split(",")[1])
        assert b"private-marker" not in frame
        assert int.from_bytes(frame[16:20], "big") == 1
        assert int.from_bytes(frame[20:24], "big") == 1
        size = int.from_bytes(frame[33:37], "big")
        values.append(zlib.decompress(frame[41:41 + size])[1:].hex())
    return "PIXELS_" + "_".join(values)


class Probe(BaseHTTPRequestHandler):
    def do_POST(self):
        requests.append(json.loads(self.rfile.read(int(self.headers["content-length"]))))
        reply = "SCREEN_OK" if len(requests) == 1 else colors(requests[-1])
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({
            "status": "completed",
            "output": [{"type": "message", "content": [{"text": reply}]}],
            "usage": {"input_tokens": 15, "output_tokens": 2}
        }).encode())


with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Probe) as http:
    home = Path(tmp) / "state"
    root = Path(tmp) / "root"
    home.mkdir()
    root.mkdir()
    endpoint = "http://127.0.0.1:" + str(http.server_port)
    (root / "screen.png").write_bytes(base64.b64decode(sample))
    (root / "after.png").write_bytes(green_frame())
    (home / "profiles.json").write_text(json.dumps({
        "version": 1, "defaultProfile": "loop",
        "profiles": {"loop": {"provider": "custom", "protocol": "responses",
                                "model": "local", "baseURL": endpoint,
                                "capabilities": {"images": "yes"}}}
    }), encoding="utf-8")
    threading.Thread(target=http.serve_forever, daemon=True).start()
    env = dict(os.environ, DOVETAIL_HOME=str(home), TERM="xterm-256color")
    proc = PtyProcess.spawn([node, cli, "--profile", "loop"], cwd=str(root),
                            env=env, dimensions=(40, 120))
    proc.fileobj.settimeout(8)

    def wait(text):
        seen = ""
        try:
            while text not in seen:
                seen += proc.read(8192)
        except Exception as exc:
            raise TimeoutError(ascii((text, seen[-600:]))) from exc
        return seen

    def send(text):
        proc.write(text)
        time.sleep(0.13)
        proc.write("\r")
        time.sleep(0.2)

    try:
        wait("›")
        send("/trust on")
        wait("y/N")
        send("y")
        wait('"trusted": true')
        for answer in ["n", "y"]:
            send("/image screen.png colors?")
            review = wait("y/N")
            assert endpoint in review and "2x1" in review and "iVBOR" not in review
            assert not requests
            send(answer)
            wait("declined" if answer == "n" else "SCREEN_OK")
        assert len(requests) == 1
        data = requests[0]["input"][0]["content"][1]["image_url"].split(",")[1]
        assert b"private-marker" not in base64.b64decode(data)
        pair = "--compare --crop 0,0,1,1 screen.png after.png"
        send("/image --inspect " + pair)
        preview = wait('"changedPixels": 1')
        assert 'thumbnail' in preview and "iVBOR" not in preview
        for answer in ["n", "y"]:
            send("/image " + pair + " marker?")
            review = wait("y/N")
            assert endpoint in review and "1x1" in review and 'thumbnail' in review
            assert '"changedPixels": 1' in review and "iVBOR" not in review
            assert len(requests) == 1
            send(answer)
            wait("declined" if answer == "n" else "PIXELS_ff0102_00ff00")
        assert len(requests) == 2
        pair_data = [part["image_url"].split(",")[1].encode()
                     for part in requests[1]["input"][0]["content"][1:]]
        send("/exit")
        for _ in range(60):
            if not proc.isalive():
                break
            time.sleep(0.1)
        assert not proc.isalive()
        for file in home.rglob("*"):
            if file.is_file():
                assert not any(term in file.read_bytes() for term in
                               [sample.encode(), data.encode(), b"private-marker", b"SCREEN_OK",
                                *pair_data, b"PIXELS_ff0102_00ff00"])
        print("PASS ConPTY /image, local diff, deny and approve single and paired uploads, local state")
    finally:
        if proc.isalive():
            proc.terminate(force=True)
        proc.close()
        http.shutdown()
