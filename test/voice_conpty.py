"""ConPTY + real offline faster-whisper. Uses synthetic speech only, never mic."""

from pathlib import Path
import tempfile
import time
import os
import subprocess
from winpty import PtyProcess

def exercise(temp):
    repo = Path(__file__).resolve().parents[1]
    node = repo / "node_modules/node/bin/node.exe"
    cli = repo / "dist/src/cli.js"
    assert node.is_file() and cli.is_file(), "Build before running"
    root, home = temp / "project", temp / "state"
    home.mkdir()
    root.mkdir()
    sample = root / "synthetic input.wav"
    powershell = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    cmd = """
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Speech
$speech=New-Object System.Speech.Synthesis.SpeechSynthesizer
$format=New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$speech.SetOutputToWaveFile($env:WAVE_SAMPLE,$format)
$speech.Speak('Please run the tests and fix the bug.')
$speech.Dispose()
"""
    subprocess.run([str(powershell),"-NoProfile","-NonInteractive","-Command",cmd],
                   env={**os.environ,"WAVE_SAMPLE":str(sample)},check=True,timeout=25)
    keys = ("PATH","SystemRoot","COMSPEC","PATHEXT","WINDIR","ProgramFiles",
            "LOCALAPPDATA","APPDATA","USERPROFILE","HOME")
    env = {k: os.environ[k] for k in keys if k in os.environ}
    for key in ("DOVETAIL_VOICE_PYTHON","DOVETAIL_VOICE_MODEL"):
        env[key]=os.environ[key]
    env.update(TEMP=str(temp), TMP=str(temp),DOVETAIL_HOME=str(home),
               TERM="xterm-256color",GIT_CONFIG_NOSYSTEM="1",GIT_CONFIG_GLOBAL="NUL")
    process = PtyProcess.spawn([str(node),str(cli),"--mode","build","--permissions","ask","--plain"],
                               cwd=str(root),env=env,dimensions=(42,250))
    process.fileobj.settimeout(90)
    pending = ""
    def enter(value):
        process.write(value)
        time.sleep(0.1)
        process.write("\r")
    def wait(marker):
        nonlocal pending
        try:
            while marker not in pending:
                pending += process.read(8192)
        except Exception as exc:
            raise TimeoutError(ascii((marker,pending[-500:]))) from exc
        pending=pending.split(marker,1)[1]
    try:
        wait("›")
        enter("/voice status")
        wait("faster-whisper")
        enter("/trust on")
        wait("y/N")
        enter("y")
        wait('"trusted": true')
        enter("/build")
        wait('"mode": "build"')
        enter("/voice en file synthetic input.wav")
        wait("y/N")
        enter("n")
        wait("›")
        enter("/voice en file synthetic input.wav")
        wait("y/N")
        enter("y")
        wait("run the tests")
        process.write("\x13")
        wait("demo?")
        wait("y/N")
        enter("n")
        wait("›")
        enter("/exit")
        for _ in range(120):
            if not process.isalive():
                break
            time.sleep(.05)
        assert not process.isalive()
        assert list(root.iterdir()) == [sample]
        for f in home.rglob("*"):
            if f.is_file() and f.stat().st_size < 8*1024*1024:
                assert b"run the tests" not in f.read_bytes().lower()
        print("PASS ConPTY: reject before audio, edit recognized synthetic speech, refuse task, no transcript persisted")
    finally:
        process.close(force=True)

if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as parent:
        exercise(Path(parent))
