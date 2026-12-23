import { spawn } from "node:child_process";
import { once } from "node:events";
import { isAbsolute, join } from "node:path";

// The helper is the sole holder of an unnamed, non-inheritable Job handle.
// It joins the Job *before* starting the approved server. Killing the helper
// by its original process handle or losing the server closes the whole Job.
// No process enumeration, PID lookup, shell expansion or fallback launch.
const launcher = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading.Tasks;

public static class McpJob {
    [DllImport("kernel32.dll")] static extern IntPtr CreateJobObject(IntPtr sa, string name);
    [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int cls, byte[] info, int len);
    [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    static void Bind() {
        var job = CreateJobObject(IntPtr.Zero, null);
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION. BasicLimitInformation.LimitFlags
        // follows two LARGE_INTEGERs. JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000.
        byte[] limits = new byte[IntPtr.Size == 8 ? 144 : 112];
        BitConverter.GetBytes(0x2000).CopyTo(limits, 16);
        if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, limits, limits.Length) ||
            !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle)) throw new Exception();
    }

    static string Field(BinaryReader r) {
        int n = r.ReadInt32();
        var data = r.ReadBytes(n);
        if (data.Length != n) throw new EndOfStreamException();
        return System.Text.Encoding.Unicode.GetString(data);
    }

    static void Copy(Stream from, Stream to) {
        byte[] buf = new byte[16384];
        int n;
        while ((n = from.Read(buf, 0, buf.Length)) > 0) {
            to.Write(buf, 0, n);
            to.Flush();
        }
    }

    public static void Run() {
        Bind();
        var input = Console.OpenStandardInput();
        var output = Console.OpenStandardOutput();
        output.WriteByte(1);
        output.Flush();
        var r = new BinaryReader(input);
        var p = new ProcessStartInfo {
            FileName = Field(r), WorkingDirectory = Field(r), Arguments = Field(r),
            UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        p.EnvironmentVariables.Clear();
        for (int n = r.ReadInt32(); n > 0; --n) p.EnvironmentVariables[Field(r)] = Field(r);
        var child = Process.Start(p);
        output.WriteByte(2);
        output.Flush();
        Task.Run(() => Copy(child.StandardError.BaseStream, Stream.Null));
        Task.WaitAny(
            Task.Run(() => Copy(input, child.StandardInput.BaseStream)),
            Task.Run(() => Copy(child.StandardOutput.BaseStream, output)),
            Task.Run(() => child.WaitForExit())
        );
    }
}
'@
[McpJob]::Run()
`;

// Quote one argv element using Windows CRT backslash and double-quote rules.
function quote(arg: string) {
  // Match each run once, even if it is followed by an ordinary character.
  const escaped = arg.replace(/\\+|"/g, (token, offset: number) => {
    if (token === '"') return '\\"';
    const next = arg[offset + token.length];
    return next === undefined || next === '"' ? token + token : token;
  });
  return '"' + escaped + '"';
}

function int(value: number) {
  const b = Buffer.alloc(4);
  b.writeInt32LE(value);
  return b;
}

function fields(...values: string[]) {
  return values.flatMap((v) => {
    if (v.includes("\0")) throw Error("Invalid MCP process argument");
    const bytes = Buffer.from(v, "utf16le");
    return [int(bytes.length), bytes];
  });
}

export function windowsJob(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
) {
  if (
    !isAbsolute(command) ||
    command !== command.trim() ||
    /"|[.]$|[.](cmd|bat)$/i.test(command)
  )
    throw Error("Invalid MCP executable");
  const entries = Object.entries(env);
  const packet = Buffer.concat([
    ...fields(command, cwd, args.map(quote).join(" ")),
    int(entries.length),
    ...entries.flatMap(([k, v]) => fields(k, v)),
  ]);
  const root = process.env.SystemRoot!;
  const system = join(root, "System32");
  const child = spawn(
    join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", launcher],
    {
      windowsHide: true,
      cwd: system,
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        SystemRoot: root,
        WINDIR: root,
        PATH: system,
        TEMP: process.env.TEMP,
        TMP: process.env.TEMP,
      },
    },
  );
  const deadline = AbortSignal.timeout(15000);
  async function acknowledge(stage: 1 | 2) {
    const ended = new AbortController();
    const abort = () => ended.abort();
    child.once("exit", abort).once("error", abort);
    try {
      // Read only the marker. Server output may share a pipe read with
      // the launch acknowledgement or arrive before start() resumes.
      if (!child.stdout.readableLength)
        await once(child.stdout, "readable", {
          signal: AbortSignal.any([ended.signal, deadline]),
        });
      if (child.stdout.read(1)?.[0] !== stage)
        throw Error("Invalid MCP job response");
    } catch {
      throw Error(
        stage === 1
          ? "MCP Windows Job unavailable"
          : "MCP Windows server launch failed",
      );
    } finally {
      child.off("exit", abort).off("error", abort);
    }
  }
  // Keep all user data including credentials out of PowerShell code,
  // command-line arguments and the helper's environment.
  return {
    child,
    ready: () => acknowledge(1),
    launch: () => {
      child.stdin.write(packet);
      return acknowledge(2);
    },
  };
}
