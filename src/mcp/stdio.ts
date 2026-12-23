import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { promisify } from "node:util";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  ReadBuffer,
  serializeMessage,
} from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

const windows = process.platform === "win32";
const run = promisify(execFile);

// Keep stdin open until the tree is targeted. Otherwise a well-behaved server
// can exit on EOF, leaving taskkill without the parent of its descendants.
async function terminate(child: ChildProcess) {
  const pid = child.pid;
  const running = () => child.exitCode === null && child.signalCode === null;
  if (!pid || !running()) return;
  try {
    if (windows) {
      await run(
        join(process.env.SystemRoot!, "System32", "taskkill.exe"),
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 5000, env: getDefaultEnvironment() },
      );
    } else {
      // Only our detached child is a new process-group leader.
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    if (running()) {
      child.kill("SIGKILL");
      throw Error("MCP process tree cleanup could not be verified");
    }
  }
  if (running()) {
    try {
      await once(child, "exit", { signal: AbortSignal.timeout(2000) });
    } catch {
      throw Error("MCP process exit could not be verified");
    }
  }
}

// The SDK's StdioClientTransport owns only the direct process and does not
// provide a detached spawn option. Keep SDK framing and its environment policy.
export class ManagedStdio implements Transport {
  onmessage?: Transport["onmessage"];
  onclose?: Transport["onclose"];
  onerror?: Transport["onerror"];
  private child?: ChildProcess;
  private closing?: Promise<void>;
  private monitor?: NodeJS.Timeout;
  private input = new ReadBuffer({ maxBufferSize: 2 ** 20 });

  constructor(
    private server: {
      command: string;
      args?: string[];
      cwd: string;
      env: Record<string, string>;
    },
    private check: () => void,
  ) {}

  async start() {
    if (this.child || this.closing) throw Error("MCP transport already used");
    this.check();
    const child = spawn(this.server.command, this.server.args ?? [], {
      shell: false,
      windowsHide: true,
      detached: !windows,
      cwd: this.server.cwd,
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...getDefaultEnvironment(), ...this.server.env },
    });
    this.child = child;
    const stop = () =>
      void this.close().catch((error) => this.onerror?.(error));
    const fail = (error: Error) => {
      if (this.closing) return;
      this.onerror?.(error);
      stop();
    };
    child.once("exit", stop);
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stdout.once("end", stop);
    child.stdout.on("error", fail);
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.closing) return;
      try {
        this.input.append(chunk);
        while (!this.closing) {
          const message = this.input.readMessage();
          if (!message) break;
          this.onmessage?.(message);
        }
      } catch {
        fail(Error("Invalid MCP stdio response"));
      }
    });
    // Idle servers can retain host access after another session revokes them.
    // Dispatch and result release still check synchronously.
    this.monitor = setInterval(() => {
      try {
        this.check();
      } catch {
        stop();
      }
    }, 500).unref();
    await once(child, "spawn");
  }

  async send(message: JSONRPCMessage) {
    const input = this.child?.stdin;
    if (this.closing || !input?.writable) throw Error("MCP disconnected");
    this.check();
    await new Promise<void>((resolve, reject) =>
      input.write(serializeMessage(message), (error) =>
        error ? reject(error) : resolve(),
      ),
    );
  }

  close() {
    return (this.closing ??= this.shutdown());
  }

  private async shutdown() {
    clearInterval(this.monitor);
    try {
      if (this.child) await terminate(this.child);
    } finally {
      this.child?.stdin?.destroy();
      this.child?.stdout?.destroy();
      this.input.clear();
      this.onclose?.();
    }
  }
}
