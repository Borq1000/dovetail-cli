"""Windows ConPTY cold-process benchmark. Requires pywinpty==3.1.2."""
from pathlib import Path
from tempfile import TemporaryDirectory
import argparse
import json
import math
import os
import platform
import subprocess
import time
from winpty import PtyProcess

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "dist/src/cli.js"


def now():
    return time.perf_counter_ns() / 1e6


def wait_for(child, target):
    text = ""
    deadline = now() + 10000
    while target not in text:
        if now() > deadline:
            raise TimeoutError(ascii(text[-500:]))
        try:
            text += child.read(4096)
        except Exception as error:
            raise RuntimeError(ascii(text[-500:])) from error


def sample(node, root, env, plain):
    argv = [node, str(CLI), "--profile", "demo"]
    if plain:
        argv.append("--plain")
    start = now()
    child = PtyProcess.spawn(argv, cwd=str(root), env=env, dimensions=(40, 120))
    try:
        child.fileobj.settimeout(10)
        wait_for(child, "› ")
        startup = now() - start
        local = []
        for letter in "abdefghijk":
            start = now()
            child.write(letter)
            wait_for(child, letter)
            local.append(round(now() - start, 3))
        child.write("\x03")
        time.sleep(0.05)
        child.write("/exit")
        time.sleep(0.05)
        child.write("\r")
        deadline = now() + 2000
        while child.isalive() and now() < deadline:
            time.sleep(0.01)
        if child.isalive():
            raise TimeoutError("/exit")
        return {"startupMs": round(startup, 3), "echoMs": local}
    finally:
        child.close(force=True)


def p95(values):
    return sorted(values)[math.ceil(len(values) * 0.95) - 1]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--count", type=int, default=20)
    parser.add_argument("--files", type=int, default=1000)
    parser.add_argument("--node", default=str(ROOT / "node_modules/node/bin/node.exe"))
    parser.add_argument("--plain", action="store_true")
    args = parser.parse_args()
    trials = []
    with TemporaryDirectory() as tmp:
        root = Path(tmp) / "Тест кода"
        root.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=root, check=True)
        for i in range(args.files):
            (root / f"пример {i}.ts").write_bytes(
                f"export function multiply{i}(x:number) {{return x * {i}}}\r\n".encode()
            )
        size = sum(p.stat().st_size for p in root.glob("*.ts"))
        env = os.environ.copy()
        env.pop("NO_COLOR", None)
        env.pop("TERM", None)
        for i in range(args.count):
            env["DOVETAIL_HOME"] = str(Path(tmp) / f"state{i}")
            subprocess.run([args.node, str(CLI), "trust", "--root", str(root)],
                           cwd=root, env=env, stdout=subprocess.DEVNULL, check=True)
            trials.append(sample(args.node, root, env, args.plain))
    startup = p95([s["startupMs"] for s in trials])
    latency = p95([ms for s in trials for ms in s["echoMs"]])
    print(json.dumps({
        "platform": platform.platform(),
        "node": subprocess.check_output([args.node, "-v"], text=True).strip(),
        "files": args.files, "bytes": size, "plain": args.plain,
        "startupP95Ms": startup, "echoP95Ms": latency,
        "trials": trials
    }, indent=2))
    if startup > 1500 or latency > 50:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
