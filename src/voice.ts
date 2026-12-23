import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { readChecked, redact, safePath } from "./security/path.js";

interface Request {
  language: "ru" | "en";
  file?: string;
}
export function voiceRequest(
  arg: string,
  language: "ru" | "en" = "ru",
): Request {
  const match = arg
    .trim()
    .match(/^(?:(ru(?:-RU)?|en(?:-US)?)(?:\s+|$))?(?:file\s+(.+\.wav))?$/i);
  if (
    !match ||
    (match[2] &&
      (/^[/\\]|[:\x00-\x1f"]/.test(match[2]) ||
        match[2].split(/[/\\]/).includes("..")))
  )
    throw Error("Use /voice [ru|en] [file relative-path.wav]");
  return {
    language: match[1]
      ? (match[1].slice(0, 2).toLowerCase() as "ru" | "en")
      : language,
    ...(match[2] ? { file: match[2] } : {}),
  };
}
export function voiceStatus() {
  const python = !!process.env.DOVETAIL_VOICE_PYTHON,
    model = !!process.env.DOVETAIL_VOICE_MODEL;
  return {
    mode: "local only",
    backend:
      python || model
        ? python && model
          ? "faster-whisper"
          : "incomplete configuration"
        : process.platform === "win32"
          ? "Windows Speech"
          : "not configured",
    readiness: "Unverified. No recognizer or device opened.",
    microphone: "explicit approval per utterance",
    file: "PCM mono 16 kHz 16 bit, 30 s maximum",
  };
}

// Support canonical PCM and the zero-length WAVEFORMATEX extension produced
// by Windows Speech. Never send a filename or WAV metadata to the helper.
export function audioSamples(input: Buffer) {
  const u32 = (i: number) => input.readUInt32LE(i);
  const u16 = (i: number) => input.readUInt16LE(i);
  const str = (i: number, len: number) => input.toString("latin1", i, i + len);
  const n = input.length < 44 ? 0 : u32(16);
  const offset = 28 + n;
  const bytes = input.length - offset;
  if (
    (n !== 16 && n !== 18) ||
    input.length < offset ||
    str(0, 4) !== "RIFF" ||
    u32(4) !== input.length - 8 ||
    str(8, 8) !== "WAVEfmt " ||
    u16(20) !== 1 ||
    u16(22) !== 1 ||
    u32(24) !== 16000 ||
    u32(28) !== 32000 ||
    u16(32) !== 2 ||
    u16(34) !== 16 ||
    (n === 18 && u16(36) !== 0) ||
    str(offset - 8, 4) !== "data" ||
    u32(offset - 4) !== bytes ||
    bytes < 2 ||
    bytes % 2 !== 0 ||
    bytes > 32000 * 30
  )
    throw Error(
      "Expected a PCM WAV file, mono 16 kHz 16 bit, at most 30 seconds",
    );
  return input.subarray(offset);
}

const python = String.raw`
import os,sys,json
import numpy as np
if os.environ["DT_INPUT"]=="mic":
    import threading
    def watch_parent():
        try: os.read(0,1)
        finally: os._exit(4)
    threading.Thread(target=watch_parent,daemon=True).start()
    import sounddevice as sd
    deadline=threading.Timer(12,lambda: os._exit(3))
    deadline.daemon=True
    deadline.start()
    with sd.RawInputStream(samplerate=16000,channels=1,dtype="int16") as mic:
        raw,overflow=mic.read(8*16000)
        if overflow: raise RuntimeError("Audio overflow")
        raw=bytes(raw)
    deadline.cancel()
else:
    raw=sys.stdin.buffer.read()
samples=np.frombuffer(raw,dtype="<i2").astype("float32")/32768
if len(samples)==0 or abs(samples).max()<0.001: raise RuntimeError("No audio")
from faster_whisper import WhisperModel
model=WhisperModel(sys.argv[1],device="cpu",compute_type="int8",cpu_threads=2,local_files_only=True)
segments,_=model.transcribe(samples,language=os.environ["DT_LANG"],beam_size=2,condition_on_previous_text=False)
print(json.dumps("".join(s.text for s in segments),ensure_ascii=True))
`;

const windows = String.raw`
$ErrorActionPreference="Stop"
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Speech
$lang=if($env:DT_LANG -eq "ru"){"ru-RU"}else{"en-US"}
$engine=[System.Speech.Recognition.SpeechRecognitionEngine]::new([Globalization.CultureInfo]::GetCultureInfo($lang))
try {
  $engine.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())
  if ($env:DT_INPUT -eq "mic") { $engine.SetInputToDefaultAudioDevice() }
  else {
    $stream=[IO.MemoryStream]::new()
    [Console]::OpenStandardInput().CopyTo($stream)
    $stream.Position=0
    $fmt=[System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000,[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono)
    $engine.SetInputToAudioStream($stream,$fmt)
  }
  $result=$engine.Recognize([TimeSpan]::FromSeconds(8))
  [Console]::Write((ConvertTo-Json -InputObject ([string]$result.Text) -Compress))
} finally { $engine.Dispose() }
`;

function backend(root: string) {
  const external = (value?: string) => {
    if (!value || !isAbsolute(value) || /^[/\\]{2}|[\x00-\x1f]/.test(value))
      throw Error("Provide absolute trusted voice paths");
    for (const path of [value, realpathSync.native(value)]) {
      const rel = relative(root, path);
      if (
        /^[/\\]{2}/.test(path) ||
        (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))
      )
        throw Error("Voice runtime must be outside the project");
    }
    // Preserve Unix venv executables (symlinks to a system interpreter).
    return value;
  };
  if (process.env.DOVETAIL_VOICE_MODEL || process.env.DOVETAIL_VOICE_PYTHON) {
    const program = external(process.env.DOVETAIL_VOICE_PYTHON);
    const model = external(process.env.DOVETAIL_VOICE_MODEL);
    if (
      !statSync(program).isFile() ||
      !/^.*[/\\]python(?:\d+(?:\.\d+)?)?(?:\.exe)?$/i.test(program)
    )
      throw Error("Expected a Python interpreter");
    for (const f of ["model.bin", "config.json", "tokenizer.json"]) {
      if (!statSync(external(join(model, f))).isFile())
        throw Error("Incomplete local voice model");
    }
    return {
      program,
      args: ["-I", "-B", "-c", python, model],
      label: "faster-whisper • " + program + " • " + model,
    };
  }
  if (process.platform !== "win32")
    throw Error("Configure DOVETAIL_VOICE_PYTHON and DOVETAIL_VOICE_MODEL");
  const program = external(
    join(
      process.env.SystemRoot!,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
  );
  return {
    program,
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(windows, "utf16le").toString("base64"),
    ],
    label: "Windows Speech • " + program,
  };
}
interface VoiceOptions {
  root: string;
  request: Request;
  signal: AbortSignal;
  authorized: () => boolean;
  approve: (message: string) => Promise<boolean>;
}
export async function voiceDraft({
  root,
  request,
  authorized,
  approve,
  signal,
}: VoiceOptions) {
  const guard = () => {
    signal.throwIfAborted();
    if (!authorized()) throw Error("Voice access denied");
  };
  guard();
  const input = request.file
    ? "WAV " + request.file
    : "Микрофон • до 15 с • не произносите секреты";
  const config = [
    process.env.DOVETAIL_VOICE_PYTHON,
    process.env.DOVETAIL_VOICE_MODEL,
  ];
  const target = [voiceStatus().backend, ...config].filter(Boolean).join(" • ");
  const message =
    request.language === "en"
      ? "Local transcription • " +
        (request.file
          ? "WAV " + request.file
          : "Microphone • up to 15 seconds • avoid secrets") +
        " • " +
        target +
        "\nRuns on the host with your privileges. Audio is not sent to the language model."
      : "Локальная расшифровка • " +
        input +
        " • " +
        request.language +
        " • " +
        target +
        "\nДля проверки и запуска используется процесс ОС с вашими правами. Аудио не отправляется языковой модели.";
  if (!(await approve(message))) return;
  if (
    config[0] !== process.env.DOVETAIL_VOICE_PYTHON ||
    config[1] !== process.env.DOVETAIL_VOICE_MODEL
  )
    throw Error("Voice settings changed");
  guard();
  const samples = request.file
    ? audioSamples(readChecked(safePath(root, request.file), 32000 * 30 + 46))
    : undefined;
  const { program, args, label } = backend(root);
  const env: NodeJS.ProcessEnv = {
    DT_INPUT: samples ? "file" : "mic",
    DT_LANG: request.language,
    HF_HUB_OFFLINE: "1",
    HF_HUB_DISABLE_TELEMETRY: "1",
    OPENBLAS_NUM_THREADS: "1",
  };
  for (const name of [
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LOCALAPPDATA",
    "USERPROFILE",
    "HOME",
    "XDG_RUNTIME_DIR",
  ])
    if (process.env[name]) env[name] = process.env[name];
  guard();
  const text = await new Promise<string>((resolve, reject) => {
    const child = spawn(program, args, {
      cwd: tmpdir(),
      env,
      shell: false,
      windowsHide: true,
      stdio: "pipe",
      signal,
      killSignal: "SIGKILL",
      timeout: args.includes("-I") ? 65000 : 15000,
    });
    const monitor = setInterval(() => {
      try {
        guard();
      } catch {
        child.kill("SIGKILL");
      }
    }, 150);
    monitor.unref();
    const close = () => {
      clearInterval(monitor);
      child.stdin.destroy();
    };
    child.once("exit", close);
    const err = () =>
      new Error(
        "Voice recognition unavailable. Check local runtime, language, microphone access and audio. " +
          label,
      );
    child.once("error", () => {
      close();
      reject(signal.aborted ? signal.reason : err());
    });
    child.stdin.on("error", () => child.stdin.destroy());
    // Keep an empty pipe open in microphone mode so the Python helper
    // can notice a disappearing CLI even behind a venv launcher on Windows.
    if (samples) child.stdin.end(samples);
    child.stderr.resume();
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (out.length + chunk.length > 16384) {
        child.kill("SIGKILL");
        reject(err());
        return;
      }
      out += chunk;
    });
    child.once("close", (code) => {
      close();
      try {
        guard();
        if (code !== 0) throw err();
        const value: unknown = JSON.parse(out);
        if (typeof value !== "string" || value.length > 4096) throw err();
        const draft = redact(value).replace(/\s+/g, " ").trim();
        if (!draft) throw err();
        resolve(draft);
      } catch {
        reject(signal.aborted ? signal.reason : err());
      }
    });
  });
  guard();
  return text;
}
