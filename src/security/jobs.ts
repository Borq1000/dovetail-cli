import {
  runProcess,
  localDocker,
  type ConsoleInput,
  processSchema,
  type SandboxInputs,
  type ProcessSpec,
  type sandboxStatus,
} from "./process.js";

import { inspectOwned, discard, type Owner, type Claim } from "./ownership.js";

const identifier = { type: "string", minLength: 1, maxLength: 64 };
export const jobTools = [
  {
    name: "start_process",
    description:
      "Start a background process in an isolated disposable Docker copy, no network. Returns job ID, not completion. Monitor with process_status.",
    parameters: processSchema,
  },
  {
    name: "process_status",
    description: "List jobs or read bounded untrusted output of one job.",
    parameters: {
      type: "object",
      properties: { id: identifier },
      additionalProperties: false,
    },
  },
  {
    name: "stop_process",
    description: "Stop a background job in this session.",
    parameters: {
      type: "object",
      required: ["id"],
      properties: { id: identifier },
      additionalProperties: false,
    },
  },
];

type Job = {
  id: string;
  pid?: number;
  container?: string;
  status:
    "starting" | "running" | "completed" | "failed" | "cancelled" | "timeout";
  started: number;
  ended?: number;
  code?: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  controller: AbortController;
  finished: Promise<void>;
  authorized: () => boolean;
  input?: ConsoleInput;
  pty: boolean;
  cleanupPending: boolean;
};

export class JobSupervisor {
  private jobs = new Map<string, Job>();
  constructor(
    private owner: () => Owner,
    private ledger: () => { type: string; data: Record<string, unknown> }[],
    private clean: (value: string) => string,
    private report: (kind: string, data: Record<string, unknown>) => void,
  ) {}
  get active() {
    return [...this.jobs.values()].filter((job) => !job.ended).length;
  }
  private describe(job: Job, logs = false) {
    const { id, status, started, ended, code, pid, container, truncated } = job;
    return {
      id,
      status,
      pid,
      container,
      started,
      pty: job.pty,
      cleanupPending: !!ended && job.cleanupPending,
      elapsedMs: (ended ?? Date.now()) - started,
      code,
      truncated,
      ...(logs ? { stdout: job.stdout, stderr: job.stderr } : {}),
    };
  }
  list(forModel = false) {
    return [...this.jobs.values()]
      .filter((job) => !forModel || !job.pty)
      .map((job) => this.describe(job));
  }
  input(id: string, text: string) {
    const job = this.find(id);
    if (!job.authorized() || job.status !== "running" || !job.input)
      throw Error("PTY not writable");
    job.input(text);
  }
  has(id: string) {
    return this.jobs.has(id);
  }
  private outstanding() {
    const open = new Map<string, Claim>();
    for (const { type, data } of this.ledger()) {
      if (type === "job.claim")
        open.set(String(data.id), data as unknown as Claim);
      if (type === "job.finished" && !data.cleanupPending)
        open.delete(String(data.id));
      if (type === "job.reconciled") open.delete(String(data.id));
    }
    for (const job of this.jobs.values())
      if (!job.ended || !job.cleanupPending) open.delete(job.id);
    return open;
  }
  async recover(
    action: "stop" | "log" | "status",
    id: string,
    signal: AbortSignal,
  ) {
    const claim = this.outstanding().get(id);
    if (!claim) throw Error("No orphaned job receipt");
    const owner = this.owner();
    const local = await localDocker(signal);
    const guard = () => {
      signal.throwIfAborted();
      if (action === "log" && owner.generation !== this.owner().generation)
        throw Error("Trust changed");
    };
    const result = await inspectOwned(owner, claim, local, action, guard);
    guard();
    if (action === "stop") {
      this.report("job.reconciled", result);
      const job = this.jobs.get(id);
      if (job) job.cleanupPending = false;
      discard(owner.home, claim);
    }
    if ("stdout" in result)
      return {
        ...result,
        stdout: this.clean(result.stdout ?? "").slice(-16000),
        stderr: this.clean(result.stderr ?? "").slice(-16000),
      };
    return result;
  }
  async lost(signal: AbortSignal) {
    const items = [];
    for (const id of this.outstanding().keys()) {
      signal.throwIfAborted();
      try {
        items.push(await this.recover("status", id, signal));
      } catch {
        items.push({ id, status: "unverified" });
      }
    }
    return items;
  }
  private find(id: string) {
    const job = this.jobs.get(id);
    if (!job) throw Error("Unknown background job");
    return job;
  }
  log(id: string, forModel = false) {
    const job = this.find(id);
    if (forModel && job.pty) throw Error("Private user PTY");
    if (!job.authorized()) throw Error("Job access revoked");
    return this.describe(job, true);
  }
  async stop(id: string, forModel = false) {
    const job = this.find(id);
    if (forModel && job.pty) throw Error("Private user PTY");
    job.controller.abort();
    await job.finished;
    if (!forModel && job.cleanupPending)
      await this.recover("stop", id, AbortSignal.timeout(20000));
    return this.describe(job);
  }
  async close() {
    await Promise.all(
      [...this.jobs.values()].map((j) => {
        j.controller.abort();
        return j.finished;
      }),
    );
    this.jobs.clear();
  }
  async start(
    id: string,
    root: string,
    spec: ProcessSpec,
    signal: AbortSignal,
    sandbox: Awaited<ReturnType<typeof sandboxStatus>>,
    authorized: () => boolean,
    guard: () => void,
    inputs?: SandboxInputs,
    beforeStart?: () => void,
    pty = false,
  ) {
    // Adding an abort listener below cannot observe a past cancellation.
    signal.throwIfAborted();
    if (!authorized()) throw Error("Job access revoked");
    if (!sandbox.available) throw Error("Background tasks require Docker");
    if (this.active >= 4 || this.jobs.has(id)) throw Error("Job limit reached");
    while (this.jobs.size >= 20) {
      const prior = [...this.jobs.values()].find((j) => j.ended);
      if (!prior) throw Error("Job limit reached");
      this.jobs.delete(prior.id);
    }
    const job: Job = {
      id,
      pty,
      cleanupPending: false,
      status: "starting",
      started: Date.now(),
      stdout: "",
      stderr: "",
      truncated: false,
      controller: new AbortController(),
      finished: Promise.resolve(),
      authorized,
    };
    this.jobs.set(id, job);
    const monitor = setInterval(() => {
      try {
        if (!authorized()) job.controller.abort();
      } catch {
        job.controller.abort();
      }
    }, 200);
    monitor.unref();
    type Info = ReturnType<JobSupervisor["describe"]>;
    let resolve!: (info: Info) => void, reject!: (reason: unknown) => void;
    const promise = new Promise<Info>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    const started = { promise, resolve, reject };
    const stop = () => job.controller.abort();
    signal.addEventListener("abort", stop, { once: true });
    const bounded = {
      ...spec,
      maxOutput: Math.min(spec.maxOutput ?? 65536, 65536),
      timeout: spec.timeout ?? 600000,
    };
    job.finished = runProcess(
      root,
      bounded,
      job.controller.signal,
      true,
      sandbox,
      (pid, container) => {
        job.pid = pid;
        job.container = container;
        job.status = "running";
        const info = this.describe(job);
        this.report("job.started", info);
        started.resolve(info);
      },
      guard,
      inputs,
      beforeStart,
      (key, content, truncated) => {
        // Only reveal complete lines. Redact the entire prefix, never a partial token.
        const end = content.lastIndexOf("\n");
        if (end >= 0)
          job[key] = this.clean(content.slice(0, end + 1)).slice(-16000);
        job.truncated ||= truncated || end >= 16000;
      },
      {
        id,
        owner: this.owner(),
        onClaim: (claim) => {
          this.report("job.claim", { ...claim });
          job.cleanupPending = true;
        },
        input: pty
          ? (write) => {
              job.input = write;
            }
          : undefined,
      },
    )
      .then((result) => {
        job.cleanupPending = false;
        job.code = result.code;
        job.status = result.cancelled
          ? "cancelled"
          : result.timedOut
            ? "timeout"
            : result.code
              ? "failed"
              : "completed";
        if (authorized()) {
          job.stdout = this.clean(result.stdout).slice(-16000);
          job.stderr = this.clean(result.stderr).slice(-16000);
          job.truncated ||=
            result.truncated ||
            result.stdout.length > 16000 ||
            result.stderr.length > 16000;
        }
      })
      .catch((error) => {
        job.status = "failed";
        job.stderr = this.clean(String(error)).slice(-2000);
        started.reject(error);
      })
      .finally(() => {
        signal.removeEventListener("abort", stop);
        clearInterval(monitor);
        job.ended = Date.now();
        if (!job.pid)
          started.reject(Error("Background job failed before launch"));
        try {
          this.report("job.finished", this.describe(job));
        } catch {
          job.status = "failed";
        }
      });
    return started.promise;
  }
}
