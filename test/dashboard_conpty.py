"""Windows pywinpty probe of F016–F022 and F029 against a local Terminal/Team."""
import os
from pathlib import Path
import tempfile
import time

from winpty import PtyProcess


repo = Path(__file__).resolve().parents[1]
node = repo / "node_modules/node/bin/node.exe"
probe = repo / "dist/test/dashboard_probe.js"
assert node.is_file() and probe.is_file(), "Build before running"


def run(temp):
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "WINDIR", "PATHEXT")
           if k in os.environ}
    env.update(TEMP=temp, TMP=temp, DOVETAIL_HOME=temp, TERM="xterm-256color")
    proc = PtyProcess.spawn([str(node), str(probe)], cwd=temp, env=env, dimensions=(32, 140))
    proc.fileobj.settimeout(8)
    output = ""

    def wait(value):
        nonlocal output
        deadline = time.monotonic() + 10
        try:
            while value not in output:
                if time.monotonic() > deadline:
                    raise TimeoutError()
                output += proc.read(8192)
        except Exception as exc:
            raise TimeoutError(ascii((value, output[-800:]))) from exc
        before, output = output.split(value, 1)
        return before

    def press(key):
        proc.write(key)
        time.sleep(0.10)

    try:
        wait("›")
        press("start")
        press("\r")
        press("\x1b[17~")
        wait("Team 36/36")
        wait("alpha ● awaiting_approval shell")
        wait("consult ● running")
        wait("beta ● running read_file")
        press("\x1b[B")
        wait("left / model-alpha")
        press("\x1b[D")
        wait("▸ alpha")
        press("\x1b[B")
        wait("right / model-beta")
        press("\x1b[A")
        press("\x1b[C")
        press("\x1b[B")
        wait("Parent alpha")
        proc.setwinsize(24, 70)
        wait("Parent alpha")
        press("\x1b[B")
        wait("right / model-beta")
        press("\x1b[C")
        wait("card")
        press("\x1b[F")
        wait("TAIL_RIGHT")
        press("\x1b[D")
        press("\r")
        wait("To beta")
        press("FOR_BETA")
        press("\r")
        wait("Team 34/36")
        wait("alpha ○ blocked")
        wait("beta ● paused read_file")
        wait("Paused 0:01")
        press("\x1b")
        time.sleep(0.12)
        press("\x1b[H")
        press("\r")
        wait("To main")
        press("FOR_MAIN")
        press("\r")
        wait("ROUTING_AND_REPLAY_OK")
        print("ConPTY 36 channels, 140/70 columns, branch folding, task, tools, pause, mail and replay OK")
    finally:
        proc.close(force=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp:
        run(temp)
