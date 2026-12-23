import {
  runProcess,
  localDocker,
  type ConsoleInput,
  processSchema,
  type SandboxInputs,
  type ProcessSpec,
  type sandboxStatus,
} from "./process.js";

import {
  inspectOwned,
  discard,
  checkClaim,
  issuer,
  type Owner,
  type Claim,
  type Attachment,
} from "./ownership.js";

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
  name?: string;
  claim?: Claim;
  leave: AbortController;
  detachOnExit?: boolean;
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

type Receipt = { type: string; data: Record<string, unknown> };
function openClaims(events: Receipt[]) {
  const open = new Map<string, Claim>();
  for (const { type, data } of events) {
    const id = String(data.id);
    if (type === "job.claim") open.set(id, { ...data } as unknown as Claim);
    if (type === "job.detached") {
      const claim = open.get(id);
      if (claim) claim.attachment = data.attachment as Attachment;
    }
    if (type === "job.finished" && !data.cleanupPending) open.delete(id);
    if (type === "job.reconciled") open.delete(id);
  }
  return open;
}

// Deleting the receipt would permanently remove the only safe way to
// identify and stop this service. A missing daemon cannot attest to exit.
export function checkDetachedJobs(session: string, events: Receipt[]) {
  for (const claim of openClaims(events).values()) {
    if (claim.attachment && Date.now() < claim.expires)
      throw Error(
        "Detached job in session " + session + " • /jobs stop " + claim.id,
      );
  }
}

export class JobSupervisor {
  private jobs = new Map<string, Job>();
  private watched = new Map<string, Claim>();
  private watcher?: NodeJS.Timeout;
  private stopping?: Promise<void>;
  constructor(
    private owner: () => Owner,
    private ledger: () => Receipt[],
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
      ...(job.name ? { name: job.name } : {}),
      ...(job.detachOnExit && !ended ? { detachOnExit: true } : {}),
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
    if (
      !job.authorized() ||
      job.status !== "running" ||
      !job.input ||
      !job.claim ||
      Date.now() >= job.claim.expires
    )
      throw Error("PTY not writable");
    job.input(text);
  }
  has(id: string) {
    return this.jobs.has(id);
  }
  private names() {
    const names = new Map<string, string>();
    for (const { type, data } of this.ledger())
      if (type === "job.named") names.set(String(data.name), String(data.id));
    return names;
  }
  validateName(name: string) {
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(name))
      throw Error(
        "Use a job name beginning with a letter, up to 32 ASCII letters, digits, _ or -",
      );
    if (this.names().has(name))
      throw Error("Job name already used in this session");
  }
  name(id: string, name: string) {
    const job = this.find(id);
    this.validateName(name);
    this.report("job.named", { id, name });
    job.name = name;
  }
  resolve(key: string) {
    return this.names().get(key) ?? key;
  }
  async detach(id: string, signal: AbortSignal) {
    const job = this.find(id);
    if (!job.name || !job.claim || !job.authorized() || job.ended)
      throw Error("Detach requires a live /background --name job");
    const local = await localDocker(signal);
    const guard = () => {
      signal.throwIfAborted();
      if (!job.authorized() || job.ended || job.controller.signal.aborted)
        throw Error("Job access revoked or ended");
    };
    const result = await inspectOwned(
      this.owner(),
      job.claim,
      local,
      "detach",
      guard,
    );
    guard();
    if (!result.attachment) throw Error("No running job to detach");
    this.report("job.detached", { id, attachment: result.attachment });
    job.detachOnExit = true;
    return {
      id,
      name: job.name,
      status: result.status,
      expires: job.claim.expires,
    };
  }
  private outstanding() {
    const open = openClaims(this.ledger());
    for (const job of this.jobs.values())
      if (!job.ended || !job.cleanupPending) open.delete(job.id);
    return open;
  }
  async recover(
    action: "stop" | "log" | "status" | "input",
    id: string,
    signal: AbortSignal,
    line?: string,
  ) {
    const claim = this.outstanding().get(id);
    if (!claim) throw Error("No orphaned job receipt");
    const owner = this.owner();
    const local = await localDocker(signal);
    const guard = () => {
      signal.throwIfAborted();
      if (
        (action === "log" || action === "input") &&
        (owner.generation !== this.owner().generation ||
          owner.policy !== this.owner().policy)
      )
        throw Error("Trust changed");
    };
    const result = await inspectOwned(owner, claim, local, action, guard, line);
    guard();
    if (action === "stop") {
      this.report("job.reconciled", result);
      this.watched.delete(id);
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
  // Only private named jobs have user aliases. Do not expose archived
  // metadata or output through the model-facing process_status tool.
  private history() {
    const ids = new Set(this.names().values());
    return this.ledger()
      .filter(
        ({ type, data }) =>
          type === "job.finished" &&
          !data.cleanupPending &&
          ids.has(String(data.id)) &&
          !this.has(String(data.id)),
      )
      .slice(-20)
      .map(({ data }) => data);
  }
  async overview(signal: AbortSignal) {
    const byId = new Map([...this.names()].map(([key, id]) => [id, key]));
    const previous = this.history().map(
      ({ id, status, pty, started, elapsedMs, code, truncated }) => ({
        id,
        status,
        pty,
        started,
        elapsedMs,
        code,
        truncated,
      }),
    );
    const lost = (await this.lost(signal)).filter((item) => !this.has(item.id));
    return [...this.list(), ...lost, ...previous].map((item) => ({
      ...item,
      name: byId.get(String(item.id)),
    }));
  }
  async read(id: string, signal: AbortSignal) {
    if (this.has(id)) return this.log(id);
    const done = this.history().find((item) => item.id === id);
    if (!done) return this.recover("log", id, signal);
    if (!done.archive) throw Error("No retained output for this job");
    const claim = this.ledger().find(
      (e) => e.type === "job.claim" && e.data.id === id,
    );
    if (!claim) throw Error("Missing job receipt");
    const owner = this.owner();
    const local = await localDocker(signal);
    signal.throwIfAborted();
    checkClaim(this.owner(), claim.data as unknown as Claim, local, "log");
    if (owner.generation !== this.owner().generation)
      throw Error("Trust changed");
    const { archive, ...summary } = done;
    const { stdout, stderr } = archive as { stdout: string; stderr: string };
    return {
      ...summary,
      stdout: this.clean(stdout),
      stderr: this.clean(stderr),
    };
  }
  watchDetached() {
    if (this.watcher) return;
    for (const [id, claim] of this.outstanding())
      if (claim.attachment) this.watched.set(id, claim);
    if (!this.watched.size) return;
    const check = () => {
      if (!this.watched.size) {
        clearInterval(this.watcher);
        this.watcher = undefined;
        return;
      }
      if (this.stopping) return;
      this.stopping = this.stopWatched(false).finally(() => {
        this.stopping = undefined;
      });
    };
    this.watcher = setInterval(check, 500);
    this.watcher.unref();
    check();
  }
  private async stopWatched(all: boolean) {
    for (const claim of this.watched.values()) {
      try {
        const owner = this.owner();
        if (
          !all &&
          owner.generation &&
          claim.issuer === issuer(owner) &&
          owner.policy === claim.attachment?.policy &&
          Date.now() < claim.expires
        )
          continue;
        await this.recover("stop", claim.id, AbortSignal.timeout(20000));
      } catch {
        // Never repeatedly attempt to control a possible replacement.
        // /jobs lost still shows the receipt for an operator to check.
        this.watched.delete(claim.id);
      }
    }
  }
  private find(id: string) {
    const job = this.jobs.get(id);
    if (!job) throw Error("Unknown background job");
    return job;
  }
  log(id: string, forModel = false) {
    const job = this.find(id);
    if (forModel && job.pty) throw Error("Private user PTY");
    if (!job.authorized() || (job.claim && Date.now() >= job.claim.expires))
      throw Error("Job access revoked or expired");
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
  async close(exit = false) {
    clearInterval(this.watcher);
    this.watcher = undefined;
    await Promise.all(
      [...this.jobs.values()].map((j) => {
        if (exit && j.detachOnExit && j.authorized() && !j.ended)
          j.leave.abort();
        else j.controller.abort();
        return j.finished;
      }),
    );
    await this.stopping;
    await this.stopWatched(!exit);
    this.watched.clear();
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
    const recovered = [...this.outstanding().values()].filter(
      (c) => Date.now() < c.expires,
    );
    if (this.active + recovered.length >= 4 || this.jobs.has(id))
      throw Error("Job limit reached");
    while (this.jobs.size >= 20) {
      const prior = [...this.jobs.values()].find((j) => j.ended);
      if (!prior) throw Error("Job limit reached");
      this.jobs.delete(prior.id);
    }
    const job: Job = {
      id,
      leave: new AbortController(),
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
    let detached = false;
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
        detach: job.leave.signal,
        onClaim: (claim) => {
          this.report("job.claim", { ...claim });
          job.claim = claim;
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
        if (result.detached && !result.cancelled && !result.timedOut) {
          detached = true;
          return;
        }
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
        if (detached) return;
        job.ended = Date.now();
        if (!job.pid)
          started.reject(Error("Background job failed before launch"));
        try {
          this.report("job.finished", {
            ...this.describe(job),
            ...(job.name && !job.pty && !job.cleanupPending && authorized()
              ? { archive: { stdout: job.stdout, stderr: job.stderr } }
              : {}),
          });
        } catch {
          job.status = "failed";
        }
      });
    return started.promise;
  }
}
