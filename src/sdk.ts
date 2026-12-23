import { automate, type TeamPlan, type TeamReport } from "./automation.js";
import { Config } from "./config.js";
import { executionGrant } from "./exec-resume.js";
import { parallelRead } from "./core/parallel-reads.js";
export type { TeamJob, TeamPlan, TeamReport, JobReport } from "./automation.js";
import { Ajv } from "ajv";
import { BudgetError, validCeilingExpiry } from "./store/ledger.js";
export { BudgetError };
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
const wire = new Ajv({ strict: false, ownProperties: true }).compile(
  JSON.parse(
    readFileSync(new URL("../../schemas/event.json", import.meta.url), "utf8"),
  ),
);
const modes = ["ask", "plan", "build", "review"] as const;
const permissions = [
  "read-only",
  "ask",
  "workspace",
  "custom",
  "accept-edits",
  "auto",
] as const;
const terminal = [
  "completed",
  "blocked",
  "awaiting_confirmation",
  "failed",
  "cancelled",
  "paused",
] as const;
const states = [
  "idle",
  "planning",
  "generating",
  "validating",
  "awaiting_approval",
  "executing",
  "verifying",
  ...terminal,
];
const eventTypes = [
  "run.started",
  "run.finished",
  "workspace.initial",
  "message.user",
  "message.assistant",
  "state.changed",
  "goal.updated",
  "tool.started",
  "tool.result",
  "tool.rejected",
  "usage.unknown",
  "request.reserved",
  "limits",
  "budget",
  "context.pressure",
  "strategy.pivot",
] as const;
type Dict = Record<string, unknown>;

export const EXEC_PROTOCOL_VERSION = 1 as const;
export interface ExecEvent {
  v: typeof EXEC_PROTOCOL_VERSION;
  seq: number;
  sessionId: string;
  turnId: string;
  time: string;
  type: (typeof eventTypes)[number];
  data: Dict;
}
export interface ExecResult {
  sessionId: string;
  turnId: string;
  status: (typeof terminal)[number];
  code: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 130;
  paths: string[];
  checks: Dict[];
  next: string;
  usage: Dict;
  budget?: Dict;
}
export interface ClientOptions {
  /** IDs map to explicitly trusted root directories. This SDK never grants trust. */
  projects: Record<string, string>;
  home: string;
  /** Shared across all requests of this client, including concurrent requests. */
  budget?: { currency: string; maxMicros: number };
}
export interface ExecOptions {
  project: string;
  task: string;
  mode?: (typeof modes)[number];
  permissions?: (typeof permissions)[number];
  profile?: string;
  consent?: {
    baseURL: string;
    model: string;
    scope: "prompt" | "context" | "workspace";
    maxMicros: number;
  };
  limits?: { steps?: number; actions?: number; minutes?: number };
  checks?: readonly string[];
  constraints?: readonly string[];
  signal?: AbortSignal;
  onEvent?: (event: ExecEvent) => void | Promise<void>;
}
export interface ResumeOptions extends ExecOptions {
  /** Full IDs of the last paused or cancelled exec attempt. */
  sessionId: string;
  turnId: string;
}

function requireValid(
  value: unknown,
  reason = "Invalid Dovetail event",
): asserts value {
  if (!value) throw new Error(reason);
}
const numeric = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const record = (o: unknown): o is Dict =>
  typeof o === "object" && o !== null && !Array.isArray(o);
const strings = (a: unknown): a is string[] =>
  Array.isArray(a) && a.every((s: unknown) => typeof s === "string");
const checks = (a: unknown) =>
  Array.isArray(a) &&
  a.every(
    (c) =>
      record(c) &&
      typeof c.command === "string" &&
      Number.isSafeInteger(c.exitCode) &&
      typeof c.revision === "string" &&
      typeof c.summary === "string",
  );
const oneOf = (s: unknown, list: readonly string[]) =>
  typeof s === "string" && list.includes(s);
const uuid = (s: string) =>
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(s);
const maxLine = 16 * 1024 * 1024;

// A stalled observer must not retain the project lock after cancellation.
// Leave stdout connected while the CLI journals the outcome and shuts down.
async function observe(
  onEvent: ExecOptions["onEvent"],
  event: ExecEvent,
  signal?: AbortSignal,
) {
  const pending = onEvent?.(event);
  if (!pending || !signal) return pending;
  let release!: () => void;
  const interrupted = new Promise<void>((resolve) => {
    release = resolve;
  });
  if (signal.aborted) release();
  else signal.addEventListener("abort", release, { once: true });
  try {
    await Promise.race([pending, interrupted]);
  } finally {
    signal.removeEventListener("abort", release);
  }
}

/** Validate a single CLI JSONL stream, including its process exit code. */
export class ExecProtocol {
  #sequence = 0;
  #session = "";
  #turn = "";
  #end?: ExecResult;
  #pending: { step: string; call: string; name: string }[] = [];
  #started = false;
  push(line: string): ExecEvent {
    requireValid(!this.#end && line.length > 0 && line.length <= maxLine);
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw Error("Malformed Dovetail JSONL");
    }
    requireValid(wire(raw));
    const e = raw as unknown as ExecEvent,
      d = e.data;
    requireValid(
      e.seq === this.#sequence + 1 &&
        numeric(e.seq) &&
        uuid(e.sessionId) &&
        uuid(e.turnId) &&
        oneOf(e.type, eventTypes),
    );
    requireValid(
      Number.isFinite(Date.parse(e.time)) &&
        new Date(e.time).toISOString() === e.time,
    );
    if (this.#sequence)
      requireValid(
        e.sessionId === this.#session &&
          e.turnId === this.#turn &&
          e.type !== "run.started",
      );
    else
      requireValid(
        e.type === "run.started" || (e.type === "run.finished" && d.code !== 0),
      );
    switch (e.type) {
      case "run.started":
        requireValid(
          typeof d.root === "string" &&
            isAbsolute(d.root) &&
            typeof d.profile === "string" &&
            oneOf(d.mode, modes) &&
            oneOf(d.permission, permissions),
        );
        this.#started = true;
        break;
      case "run.finished":
        requireValid(
          oneOf(d.status, terminal) &&
            (d.status === "cancelled") === (d.code === 130) &&
            (d.status === "completed") === (d.code === 0) &&
            strings(d.paths) &&
            checks(d.checks) &&
            record(d.usage),
        );
        if (d.code === 0)
          requireValid(
            !this.#pending.length && this.#started && numeric(d.usage.calls),
          );
        for (const key of [
          "calls",
          "pending",
          "unpriced",
          "input",
          "output",
          "cached",
          "reasoning",
        ]) {
          const n = d.usage[key];
          requireValid(n === undefined || n === null || numeric(n));
        }
        this.#end = structuredClone({
          ...d,
          sessionId: e.sessionId,
          turnId: e.turnId,
        }) as ExecResult;
        break;
      case "state.changed":
        requireValid(
          oneOf(d.state, states) &&
            oneOf(d.from, states) &&
            numeric(d.actions) &&
            numeric(d.step) &&
            typeof d.reason === "string",
        );
        break;
      case "message.user":
      case "message.assistant":
        requireValid(typeof d.content === "string");
        break;
      case "goal.updated":
        requireValid(
          typeof d.objective === "string" &&
            strings(d.acceptanceChecks) &&
            strings(d.constraints) &&
            strings(d.artifacts) &&
            strings(d.plan) &&
            checks(d.doneEvidence),
        );
        break;
      case "tool.started": {
        // The runtime starts up to two independent reads, then journals
        // their observations in dispatch order, even if the second wins.
        const first = this.#pending[0];
        requireValid(
          this.#pending.length < 2 &&
            typeof d.name === "string" &&
            (!first ||
              (first.step === d.stepId &&
                first.call !== d.callId &&
                parallelRead(first.name) &&
                parallelRead(d.name))) &&
            typeof d.callId === "string" &&
            typeof d.stepId === "string",
        );
        this.#pending.push({ name: d.name, call: d.callId, step: d.stepId });
        break;
      }
      case "tool.result":
        requireValid(
          (d.check === undefined || checks([d.check])) &&
            (d.paths === undefined || strings(d.paths)) &&
            this.#pending.length > 0 &&
            this.#pending[0].step === d.stepId &&
            this.#pending[0].call === d.callId &&
            this.#pending[0].name === d.name &&
            typeof d.ok === "boolean" &&
            typeof d.content === "string" &&
            d.untrusted === true,
        );
        this.#pending.shift();
        break;
      case "tool.rejected":
        requireValid(
          d.executed === false &&
            typeof d.name === "string" &&
            typeof d.stepId === "string",
        );
        break;
      case "limits":
        requireValid(
          numeric(d.maxSteps) && numeric(d.maxActions) && numeric(d.timeoutMs),
        );
        break;
      case "budget":
        requireValid(
          typeof d.maxCost === "number" &&
            d.maxCost >= 0 &&
            typeof d.currency === "string" &&
            /^[A-Z]{3}$/.test(d.currency),
        );
        break;
      case "request.reserved":
        requireValid(
          typeof d.recipient === "string" &&
            typeof d.stepId === "string" &&
            numeric(d.size),
        );
        break;
      case "usage.unknown":
        requireValid(
          typeof d.stepId === "string" && typeof d.recipient === "string",
        );
        break;
      case "workspace.initial":
        requireValid(d.git === false || Object.hasOwn(d, "status"));
        break;
      case "strategy.pivot":
        requireValid(
          typeof d.stepId === "string" &&
            typeof d.repeated === "string" &&
            strings(d.alternatives) &&
            d.alternatives.length > 0 &&
            !d.alternatives.includes(d.repeated),
        );
        break;
      case "context.pressure":
        requireValid(
          numeric(d.before) && numeric(d.after) && numeric(d.folded),
        );
        break;
    }
    this.#sequence = e.seq;
    this.#session = e.sessionId;
    this.#turn = e.turnId;
    return e;
  }
  finish(code: number | null): ExecResult {
    requireValid(
      this.#end && this.#end.code === code,
      "Missing terminal event or inconsistent Dovetail exit code",
    );
    return structuredClone(this.#end);
  }
}

function absolute(path: string) {
  requireValid(
    typeof path === "string" && isAbsolute(path),
    "Expected absolute directory",
  );
  const canonical = realpathSync.native(path);
  requireValid(statSync(canonical).isDirectory(), "Expected directory");
  return canonical;
}
function contains(a: string, b: string) {
  const rel = relative(a, b);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}
function profileFor(
  home: string,
  id: string,
  consent: ExecOptions["consent"],
  currency?: string,
) {
  if (id === "demo") {
    requireValid(!consent, "Demo never requires transmission consent");
    return null;
  }
  requireValid(
    consent && oneOf(consent.scope, ["prompt", "context", "workspace"]),
    "Explicit transmission consent required",
  );
  requireValid(
    currency && numeric(consent.maxMicros) && consent.maxMicros > 0,
    "A strict budget is required",
  );
  let data: unknown;
  try {
    data = JSON.parse(
      readFileSync(join(home, "profiles.json"), "utf8").replace(/^\uFEFF/, ""),
    );
  } catch {
    throw Error("Cannot read SDK profile");
  }
  requireValid(
    record(data) && record(data.profiles) && Object.hasOwn(data.profiles, id),
    "Unknown SDK profile",
  );
  const p = data.profiles[id];
  requireValid(
    record(p) &&
      typeof p.model === "string" &&
      typeof p.baseURL === "string" &&
      p.model === consent.model &&
      p.baseURL === consent.baseURL,
    "SDK recipient changed",
  );
  const tariff = p.tariff;
  requireValid(
    record(tariff) && tariff.currency === currency && record(tariff.ceiling),
    "Missing provider ceiling for strict budget",
  );
  const ceiling = tariff.ceiling;
  requireValid(
    ceiling.baseURL === p.baseURL &&
      ceiling.model === p.model &&
      ceiling.protocol === p.protocol &&
      numeric(ceiling.maxRequestMicros) &&
      ceiling.maxRequestMicros <= consent.maxMicros &&
      typeof tariff.source === "string" &&
      tariff.source.trim() &&
      typeof tariff.version === "string" &&
      tariff.version.trim() &&
      validCeilingExpiry(ceiling.expiresAt),
    "Invalid strict budget ceiling",
  );
  return p;
}

function environment(home: string, profile: Dict | null) {
  const env: NodeJS.ProcessEnv = {
    DOVETAIL_HOME: home,
    DOVETAIL_EXPECT_PROFILE_SHA256: createHash("sha256")
      .update(JSON.stringify(profile))
      .digest("hex"),
  };
  for (const k of [
    "PATH",
    "SystemRoot",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "HOME",
    "TMP",
    "TEMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "PATHEXT",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "DOVETAIL_SANDBOX_IMAGE",
    "DOVETAIL_SANDBOX_RUNTIME",
  ]) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  const key = profile?.apiKeyEnv;
  if (key !== undefined) {
    requireValid(
      typeof key === "string" &&
        /^[A-Za-z_][A-Za-z_0-9]*$/.test(key) &&
        !/^(?:NODE_|DOVETAIL_|LD_|DYLD_|GIT_|PATH$|HOME$|USERPROFILE$|SYSTEMROOT$|COMSPEC$|TEMP$|TMP$)/i.test(
          key,
        ),
      "Unsupported credential variable",
    );
    requireValid(process.env[key], "Missing profile credential");
    env[key] = process.env[key];
  }
  return env;
}

/** One client may run independent projects concurrently. A per-operation cap
 * is fully allocated before spawn. No automatic refund, even on cancellation. */
export class DovetailClient {
  #home: string;
  #projects = new Map<string, string>();
  #busy = new Set<string>();
  #available = 0;
  #currency?: string;
  constructor(options: ClientOptions) {
    this.#home = absolute(options.home);
    for (const [id, path] of Object.entries(options.projects)) {
      const root = absolute(path);
      requireValid(
        id && !contains(root, this.#home) && !contains(this.#home, root),
        "Separate state and project directories",
      );
      this.#projects.set(id, root);
    }
    if (options.budget) {
      const { currency, maxMicros } = options.budget;
      requireValid(
        typeof currency === "string" &&
          /^[A-Z]{3}$/.test(currency) &&
          numeric(maxMicros),
        "Invalid client budget",
      );
      this.#currency = currency;
      this.#available = maxMicros;
    }
  }
  get availableMicros() {
    return this.#available;
  }
  #teamActive = false;
  async runTeam(plan: TeamPlan): Promise<TeamReport> {
    requireValid(
      !this.#teamActive && !this.#busy.size,
      "Client already active",
    );
    this.#teamActive = true;
    const signatures = new Map<string, string>();
    const grants = new Map<string, string>();
    const key = (o: ExecOptions) =>
      JSON.stringify([o.project, o.profile ?? "demo"]);
    try {
      return await automate(plan, {
        available: this.#available,
        prepare: (options) => {
          const { root, env } = this.#prepare(options);
          const config = new Config(this.#home, root);
          const lease = config.trustVersion;
          const signature = env.DOVETAIL_EXPECT_PROFILE_SHA256!;
          const profile = options.profile ?? "demo";
          const grant = executionGrant(config, profile, lease);
          requireValid(
            !signatures.has(profile) || signatures.get(profile) === signature,
            "Profile changed during scheduling",
          );
          signatures.set(profile, signature);
          requireValid(
            !grants.has(key(options)) || grants.get(key(options)) === grant,
            "Team grant changed during scheduling",
          );
          grants.set(key(options), grant);
          return {
            root,
            trusted: () => {
              if (
                !lease ||
                config.trustVersion !== lease ||
                executionGrant(new Config(this.#home, root), profile, lease) !==
                  grant
              )
                return false;
              const p = profileFor(
                this.#home,
                options.profile ?? "demo",
                options.consent,
                this.#currency,
              );
              return (
                createHash("sha256").update(JSON.stringify(p)).digest("hex") ===
                signature
              );
            },
          };
        },
        exec: (options) =>
          this.#exec(options, {
            signature: signatures.get(options.profile ?? "demo")!,
            grant: grants.get(key(options))!,
          }),
      });
    } finally {
      this.#teamActive = false;
    }
  }
  async exec(options: ExecOptions): Promise<ExecResult> {
    requireValid(!this.#teamActive, "Team active");
    return this.#exec(options);
  }
  async resume(options: ResumeOptions): Promise<ExecResult> {
    requireValid(!this.#teamActive, "Team active");
    const { sessionId, turnId } = options;
    requireValid(
      typeof sessionId === "string" &&
        uuid(sessionId) &&
        typeof turnId === "string" &&
        uuid(turnId),
      "Expected full session and turn IDs",
    );
    return this.#exec(options, undefined, { sessionId, turnId });
  }
  #prepare(options: ExecOptions) {
    const {
      project,
      task,
      mode = "ask",
      profile = "demo",
      permissions: permission = "read-only",
      signal,
      onEvent,
    } = options;
    // Snapshot the complete grant before consuming potentially mutable arrays.
    const consent = options.consent
      ? structuredClone(options.consent)
      : undefined;
    signal?.throwIfAborted();
    const root = this.#projects.get(project);
    requireValid(
      root && absolute(root) === root && absolute(this.#home) === this.#home,
      "Unknown or changed project",
    );
    requireValid(
      ![...this.#busy].some(
        (active) => contains(active, root) || contains(root, active),
      ),
      "Project already active",
    );
    requireValid(
      typeof task === "string" &&
        task.trim() &&
        Buffer.byteLength(task) <= 4 * 1024 * 1024,
      "Expected a task up to 4 MiB",
    );
    requireValid(
      oneOf(mode, modes) &&
        oneOf(permission, permissions) &&
        typeof profile === "string" &&
        /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(profile),
      "Invalid mode, permissions or profile",
    );
    const p = profileFor(this.#home, profile, consent, this.#currency);
    const env = environment(this.#home, p);
    const args = [
      cli,
      "exec",
      "--root",
      root,
      "--profile",
      profile,
      "--mode",
      mode,
      "--permissions",
      permission,
      "--json",
    ];
    for (const key of ["steps", "actions", "minutes"] as const) {
      const value = options.limits?.[key];
      if (value === undefined) continue;
      requireValid(numeric(value) && value > 0, "Invalid run limit");
      args.push("--max-" + key, String(value));
    }
    for (const [flag, entries] of [
      ["check", options.checks],
      ["constraint", options.constraints],
    ] as const) {
      if (entries === undefined) continue;
      requireValid(
        strings(entries) && entries.every((x) => x.trim() && !x.includes("\0")),
        "Invalid verification criteria",
      );
      for (const value of entries) args.push("--" + flag + "=" + value);
    }
    if (mode === "build") args.push("--verify-objective");
    signal?.throwIfAborted();
    if (p && consent) {
      if (consent.maxMicros > this.#available)
        throw new BudgetError("Client budget exhausted");
      const amount = consent.maxMicros / 1000000;
      requireValid(
        Math.round(amount * 1000000) === consent.maxMicros && amount < 1e8,
        "Invalid budget precision",
      );
      args.push(
        "--send",
        consent.scope,
        "--strict-budget",
        "--max-cost",
        String(amount),
        "--currency",
        this.#currency!,
      );
    }
    return {
      root,
      task,
      mode,
      profile,
      permission,
      signal,
      onEvent,
      consent,
      args,
      env,
    };
  }
  async #exec(
    options: ExecOptions,
    team?: { signature: string; grant: string },
    previous?: Pick<ResumeOptions, "sessionId" | "turnId">,
  ): Promise<ExecResult> {
    const {
      root,
      task,
      mode,
      profile,
      permission,
      signal,
      onEvent,
      consent,
      args,
      env,
    } = this.#prepare(options);
    if (previous)
      args.push(
        "--resume",
        previous.sessionId,
        "--resume-turn",
        previous.turnId,
      );
    if (team) {
      requireValid(
        team.grant && env.DOVETAIL_EXPECT_PROFILE_SHA256 === team.signature,
        "SDK profile changed",
      );
      env.DOVETAIL_EXPECT_GRANT = team.grant;
    }
    if (consent) this.#available -= consent.maxMicros;
    this.#busy.add(root);
    try {
      const child = spawn(process.execPath, args, {
        cwd: root,
        env,
        windowsHide: true,
        shell: false,
        stdio: ["pipe", "pipe", "ignore", "ipc"],
      });
      let spawnFailed = false;
      const closed = new Promise<number | null>((resolve) => {
        child.once("error", () => {
          spawnFailed = true;
        });
        child.once("close", (code) => resolve(code));
      });
      let watchdog: NodeJS.Timeout | undefined;
      const stop = () => {
        if (child.exitCode !== null || child.signalCode !== null || watchdog)
          return;
        // SIGINT terminates a Windows child immediately. Use Node IPC so the
        // same CLI can release locks and journal cancellation on all platforms.
        if (child.connected) child.send("cancel", () => {});
        else child.kill("SIGINT");
        watchdog = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null)
            child.kill("SIGKILL");
        }, 5000);
        watchdog.unref();
      };
      signal?.addEventListener("abort", stop, { once: true });
      const validator = new ExecProtocol();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let pending = "";
      child.stdin!.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") {
          spawnFailed = true;
          stop();
        }
      });
      try {
        signal?.throwIfAborted();
        child.stdin!.end(task);
        for await (const part of child.stdout!) {
          if (signal?.aborted) continue;
          pending += decoder.decode(part, { stream: true });
          let end = 0;
          while ((end = pending.indexOf("\n")) >= 0) {
            const event = validator.push(pending.slice(0, end));
            pending = pending.slice(end + 1);
            if (event.type === "run.started")
              requireValid(
                (!previous ||
                  (event.sessionId === previous.sessionId &&
                    event.turnId !== previous.turnId &&
                    event.data.resumedFrom === previous.turnId)) &&
                  event.data.root === root &&
                  event.data.permission === permission &&
                  event.data.mode === mode &&
                  event.data.profile === profile,
                "Unexpected execution policy",
              );
            await observe(onEvent, event, signal);
            if (signal?.aborted) break;
          }
          requireValid(pending.length <= maxLine, "Oversized JSONL record");
        }
        const code = await closed;
        signal?.throwIfAborted();
        requireValid(!spawnFailed, "Cannot start Dovetail CLI");
        requireValid(!(pending + decoder.decode()), "Truncated CLI event");
        const result = validator.finish(code);
        if (consent && result.code === 0) {
          requireValid(
            result.budget?.strict === true &&
              result.budget.currency === this.#currency &&
              result.budget.maxCost === consent.maxMicros / 1000000 &&
              numeric(result.budget.spentMicros) &&
              numeric(result.budget.reservedMicros) &&
              result.budget.spentMicros + result.budget.reservedMicros <=
                consent.maxMicros,
            "Missing or inconsistent strict budget receipt",
          );
        }
        return result;
      } finally {
        signal?.removeEventListener("abort", stop);
        stop();
        await closed;
        clearTimeout(watchdog);
      }
    } finally {
      this.#busy.delete(root);
    }
  }
}
