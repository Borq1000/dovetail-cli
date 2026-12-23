import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { windowsJob } from "./windows-job.js";
import {
  prepareDocker,
  dockerLifetimeMs,
  type DockerServer,
} from "./docker.js";
import { McpDockerFailure } from "./errors.js";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  ReadBuffer,
  serializeMessage,
} from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

const windows = process.platform === "win32";

async function terminate(child: ChildProcess) {
  const pid = child.pid;
  const running = () => child.exitCode === null && child.signalCode === null;
  if (!pid || !running()) return;
  try {
    if (windows) {
      // Kill the sole Job handle owner, including during startup.
      // kill() may return false for an exit still pending in libuv. In
      // either case require the original child handle to signal exit.
      child.kill("SIGKILL");
    } else {
      // Only our detached child is a new process-group leader.
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    if (running()) {
      if (!windows) child.kill("SIGKILL");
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
  private started = false;
  private closing?: Promise<void>;
  private monitor?: NodeJS.Timeout;
  private lifetime?: NodeJS.Timeout;
  private prepared?: ReturnType<typeof prepareDocker>;
  private received = 0;
  private input = new ReadBuffer({ maxBufferSize: 2 ** 20 });

  constructor(
    private server:
      | { docker: DockerServer }
      | {
          command: string;
          args?: string[];
          cwd: string;
          env: Record<string, string>;
        },
    private check: () => void,
  ) {}

  async start() {
    if (this.child || this.closing || this.prepared)
      throw Error("MCP transport already used");
    const launch =
      "docker" in this.server
        ? await (this.prepared = prepareDocker(this.server.docker, () => {
            if (this.closing) throw Error("MCP disconnected");
            this.check();
          }))
        : this.server;
    if (this.closing) throw Error("MCP disconnected");
    this.check();
    const { command, args = [], cwd } = launch;
    const env = this.prepared
      ? launch.env
      : { ...getDefaultEnvironment(), ...launch.env };
    const job = windows ? windowsJob(command, args, cwd, env) : undefined;
    const child =
      job?.child ??
      spawn(command, args, {
        shell: false,
        detached: true,
        cwd,
        stdio: ["pipe", "pipe", "ignore"],
        env,
      });
    this.child = child;
    const stop = () =>
      void this.close().catch((error) => this.onerror?.(error));
    if (this.prepared)
      this.lifetime = setTimeout(stop, dockerLifetimeMs).unref();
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
    if (job) {
      try {
        await job.ready();
        if (this.closing) throw Error("MCP disconnected");
        this.check();
        await job.launch();
        if (this.closing) throw Error("MCP disconnected");
      } catch (error) {
        await this.close();
        throw error;
      }
    }
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.closing) return;
      if (
        this.prepared &&
        (this.received += chunk.byteLength) > 16 * 1024 * 1024
      )
        return fail(
          new McpDockerFailure(
            "MCP Docker stdout exceeded 16 MiB. Check the server before reconnecting.",
          ),
        );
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
    if (!job) await once(child, "spawn");
    this.started = true;
  }

  async send(message: JSONRPCMessage) {
    const input = this.child?.stdin;
    // On Windows stdin initially carries the binary launch packet.
    if (!this.started || this.closing || !input?.writable)
      throw Error("MCP disconnected");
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
    clearTimeout(this.lifetime);
    try {
      try {
        if (this.child) await terminate(this.child);
      } finally {
        // A disconnect can arrive during image inspection or docker create.
        // Failed preparation performs its own cleanup before rejecting.
        if (this.prepared) {
          const prepared = await this.prepared.catch(() => undefined);
          await prepared?.cleanup();
        }
      }
    } catch (error) {
      if (!this.prepared || !this.onerror) throw error;
      // The SDK may close a failed initialization without awaiting close().
      // Report through the client so disconnect can surface the same failure
      // without creating an unhandled rejection in that background task.
      this.onerror(
        error instanceof McpDockerFailure
          ? error
          : new McpDockerFailure(
              "MCP Docker cleanup unverified. Check the Docker CLI and daemon.",
            ),
      );
    } finally {
      this.child?.stdin?.destroy();
      this.child?.stdout?.destroy();
      this.input.clear();
      this.onclose?.();
    }
  }
}
