import { PermissionAttempt, type Relay } from "./security/permission-audit.js";
import { referenceName, type ReferenceReader } from "./security/references.js";
import { dependencyAllowed, dependencyTest, dependencyTool, type DependencyReview } from "./dependencies.js";
import { assessRisk } from "./security/risk.js";
import { denialKey } from "./security/denials.js";
import { FileDenied, fileToolAllowed } from "./security/file-rules.js";
import {
  directGit,
  launchesProcess,
  processDecision,
  processToolAllowed,
} from "./security/process-rules.js";
import {
  McpNotDispatched,
  McpSuperseded,
  supersededResult,
} from "./mcp/errors.js";
import { webSearch, searchRequest, parseSearch } from "./security/search.js";
import { JobSupervisor, jobTools } from "./security/jobs.js";
import { canVarySource, type GrantRequest } from "./security/approvals.js";
import { fireHook } from "./extensions/hooks.js";
import { rules } from "./extensions/index.js";
import { revision, suite } from "./evidence.js";
import { checkCommand } from "./core/check-command.js";
import { randomUUID } from "node:crypto";
import { fileTools, FileTools } from "./tools/index.js";
import { gitWrites, gitAllowed, prepareGit } from "./tools/git-operations.js";
import {
  httpTool,
  httpGet,
  httpTarget,
  authorize,
  decide,
  promptsForWorker,
  sandboxStatus,
  sandboxInputs,
  type SandboxInputs,
  fingerprint,
  runProcess,
  processToolNames,
  processSchema,
  type Permission,
  type ProcessSpec,
  type Effect,
} from "./security/index.js";
import {
  type Result,
  type Tool,
  type Mode,
  revisedArguments,
  validateAmendedCall,
  demoTest,
  demoTool,
} from "./core/index.js";
import { type Call } from "./providers/index.js";
import { Store } from "./store/index.js";
import { Config, fail, hash } from "./config.js";
export type ActionEdit = { revised: boolean; update?: string };
class Revision {
  constructor(
    readonly next: Call,
    readonly sandbox: boolean,
    readonly recheck: () => void,
  ) {}
}
function amended(call: Call, update: string, tool: Tool, config: Config): Call {
  if (Buffer.byteLength(update) > 65536 || config.clean(update) !== update)
    fail("Edited fields exceed 64 KiB or include redacted values", 3);
  let changes: unknown;
  try {
    changes = JSON.parse(update);
  } catch {
    fail("Provide a JSON object of replacement fields", 3);
  }
  if (
    !changes ||
    typeof changes !== "object" ||
    Array.isArray(changes) ||
    !Object.keys(changes).length ||
    Object.keys(changes).some((key) =>
      ["__proto__", "constructor", "prototype"].includes(key),
    )
  )
    fail("Invalid argument fields", 3);
  const next = { ...call, arguments: { ...call.arguments, ...changes } };
  const json = JSON.stringify(next.arguments);
  if (json === JSON.stringify(call.arguments) || config.clean(json) !== json)
    fail("Unchanged or redacted action", 3);
  validateAmendedCall(tool, next);
  return next;
}
export type Approval = (
  detail: string,
  scope?: string,
  request?: GrantRequest,
  edit?: ActionEdit,
  denyProject?: () => string,
) => Promise<boolean>;
export type Registration = {
  tool: Tool;
  effect: Effect;
  policy: { mode: Mode; permission: Permission };
  timeoutMs: number;
  maxOutputChars: number;
  handle(call: Call, signal: AbortSignal, waiting: () => void): Promise<Result>;
};
export type Extension = {
  tools: Tool[];
  recipient?: (name: string) => string;
  call: (
    call: Call,
    signal: AbortSignal,
    guard?: () => void,
    operationId?: ReturnType<typeof randomUUID>,
  ) => Promise<string>;
};
function effectOf(name: string): Effect {
  if (name === dependencyTool.name) return "process";
  if (gitWrites.some((tool) => tool.name === name)) return "protected";
  if (
    [
      "move_file",
      "apply_file_diff",
      "delete_file",
      "copy_file",
      "write_file",
      "remove_directory",
    ].includes(name)
  )
    return "protected";
  if (name === demoTool.name || name === referenceName) return "read";
  if (name === httpTool.name || name === webSearch.name) return "network";
  if (name === "process_status") return "read";
  if (
    name === "start_process" ||
    name === "start_pty" ||
    name === "stop_process"
  )
    return "process";
  if (processToolNames.some((n) => n === name)) return "process";
  return fileTools.find((t) => t.name === name)?.effect ?? "external";
}

function approvalPreview(config: Config, call: Call, detail: string) {
  if (call.name === "apply_file_diff" && detail)
    return [config.root, call.name, detail, JSON.stringify(call.arguments)].join("\n");
  return (
    config.root +
    "\n" +
    call.name +
    " " +
    JSON.stringify(call.arguments) +
    "\n" +
    detail
  );
}

// Keep the preview and the actual grant bound to the same command, sandbox,
// project and policy. A preview never reaches the execution or hooks paths.
function grantAction(
  config: Config,
  preview: string,
  permission: Permission,
  grant: string,
  custom: string | undefined,
  mode: Mode,
  launching: boolean,
  binding: string | null = null,
  ruleSnapshot?: string,
) {
  return hash(
    JSON.stringify([
      preview,
      binding,
      permission,
      grant,
      custom,
      ...(ruleSnapshot ? [ruleSnapshot] : []),
      ...(launching
        ? ["processRules", config.delegated, config.processVersion]
        : []),
      mode,
    ]),
  );
}

export class Broker {
  files: FileTools;
  // Returning to the same mode cannot revive a pending decision or a tool
  // registration from before a permission change.
  private permissionEpoch = Symbol();
  private readonly workerConfig?: Config;
  get permissionVersion() {
    return this.permissionEpoch;
  }
  get permission() {
    return this.activePermission;
  }
  set permission(value: Permission) {
    if (value !== this.activePermission) this.permissionEpoch = Symbol();
    this.activePermission = value;
  }
  relayPermission?: Relay;
  auditAgent = "main";
  extension?: Extension;
  approveExtension?: Approval;
  approveFile?: Approval;
  reference?: { reader: ReferenceReader; approve: Approval; verify():void };
  approveProcess?: Approval;
  dependencyReview?: DependencyReview;
  approveGit?: Approval;
  // Only an explicitly scoped build specialist may ask its parent to send
  // a public request. Generic approval callbacks cannot grant this route.
  network?: {
    tools: readonly string[];
    approve: Approval;
    verify: () => void;
  };
  // A private worker journal is discarded with the checkout. Forward only
  // the decision receipt to the issuing project, never the arguments.
  onProjectDenial?: (receipt: Record<string, unknown>) => void;
  // A worker's private journal disappears with its checkout. Publication
  // survives it, so serialize that write through the parent's durable store.
  publishGit?: (
    publish: (journal: Broker, agent: string) => Promise<Result>,
  ) => Promise<Result>;
  jobs?: JobSupervisor;
  enableJobs() {
    this.jobs ??= new JobSupervisor(
      () => ({
        home: this.config.home,
        root: this.config.root,
        session: this.id,
        generation: this.config.trustVersion,
        policy: hash(JSON.stringify([this.config.processRules, this.config.settings.custom])),
      }),
      () => this.db.jobEvents(this.id),
      (value) => this.config.clean(value),
      (kind, data) => {
        this.db.append(this.id, kind, data);
      },
    );
  }
  previewDiff?: (event: {
    callId: string;
    name: string;
    paths: string[];
    content: string;
  }) => void;
  commandStarted?: (event: {
    callId: string;
    name: string;
    content: string;
  }) => void;
  constructor(
    public config: Config,
    public db: Store,
    public id: string,
    public approve: Approval,
    private activePermission: Permission,
    // Only the interactive parent can review a one-off host warning.
    // Headless callers must stop before resolving a container command locally.
    private readonly hostPrompt = false,
  ) {
    if (config.delegated) this.workerConfig = config;
    this.files = new FileTools(
      config.root,
      config.home,
      id,
      () => config.fileRules,
      () => config.gitBoundaries,
    );
  }
  private gitRouteAvailable(name: string) {
    return (
      !this.config.delegated ||
      (!!this.approveGit && (name !== "git_push_local" || !!this.publishGit))
    );
  }
  private fileDiffAvailable() {
    return process.env.DOVETAIL_FILE_DIFF === "1" && !this.config.delegated;
  }
  private networkAvailable(name: string) {
    return (
      (!this.config.delegated ||
        (["ask", "workspace"].includes(this.permission) &&
          !!this.network?.tools.includes(name))) &&
      (name !== webSearch.name || !!process.env.DOVETAIL_SEARCH_URL)
    );
  }
  private extensionAvailable() {
    return !this.config.delegated || ["ask", "workspace"].includes(this.permission);
  }
  private matchesRole() {
    // The parent and its copies share a trust generation. They cannot share
    // the file journal or exchange already issued worker leases.
    return this.config.root === this.files.root &&
      (this.workerConfig ? this.workerConfig === this.config : !this.config.delegated);
  }
  tools(mode: Mode, demo: boolean): Tool[] {
    if (!this.matchesRole() || !this.config.trusted || mode === "ask") return [];
    const write = mode === "build" && this.permission !== "read-only";
    const fileRules = this.config.fileRules;
    const processRules = this.config.processRules;
    const tools: Tool[] = fileTools.filter(
      (t) =>
        t.effect === "read" ||
        (write &&
          fileToolAllowed(fileRules, t.name) &&
          (t.name !== "apply_file_diff" || this.fileDiffAvailable())),
    );
    if (
      write && !demo && ["ask", "workspace"].includes(this.permission) &&
      this.reference?.reader.active(this.config)
    )
      tools.push(this.reference.reader.tool);
    if (write) {
      const gitPolicy = this.config.gitPolicy();
      if (!demo)
        tools.push(
          ...gitWrites.filter(
            (tool) =>
              gitAllowed(gitPolicy, tool.name) &&
              this.gitRouteAvailable(tool.name) &&
              (tool.name !== "git_push_local" ||
                this.permission !== "custom" ||
                ["allow", "ask"].includes(
                  this.config.settings.custom?.external ?? "",
                )),
          ),
        );
      if (demo) tools.push(demoTool);
      else
        tools.push(
          ...(this.dependencyReview && process.env.DOVETAIL_DEPS_TEST === "1" &&
            dependencyAllowed(this.config) ? [dependencyTool] : []),
          ...[httpTool, webSearch].filter((t) => this.networkAvailable(t.name)),
          ...(this.jobs ? jobTools : []),
          ...processToolNames.map((name) => ({
            name,
            parameters: processSchema,
            description:
              "Execute argv in project. Use test for the repository test suite.",
          })),
          ...(this.extensionAvailable() ? this.extension?.tools ?? [] : []),
        );
    }
    return tools.filter(
      (tool) =>
        processToolAllowed(processRules, this.config.delegated, tool.name) &&
        authorize({
          mode,
          permission: this.permission,
          trusted: true,
          effect: effectOf(tool.name),
          sandbox: true,
          custom: this.config.settings.custom,
        }) !== "deny",
    );
  }
  registry(
    mode: Mode,
    demo: boolean,
    stillRequested?: () => boolean,
  ): Registration[] {
    return this.tools(mode, demo).map((tool) => {
      const { name } = tool;
      const effect = effectOf(name);
      const review = this.dependencyReview;
      const grant = this.config.trustVersion;
      const reference = this.reference;
      const network = this.network;
      const endpoint = process.env.DOVETAIL_SEARCH_URL;
      // Include startup and cleanup in the outer deadline. The executor also
      // applies narrower limits to network I/O and the actual child process.
      const timeoutMs = effect === "process" ? 720000 : 120000;
      const maxOutputChars = 64000;
      const version = this.permissionVersion;
      const owner = this.config;
      const policy = Object.freeze({ mode, permission: this.permission });
      return {
        tool,
        effect,
        timeoutMs,
        maxOutputChars,
        policy,
        handle: async (call, signal, waiting) => {
          if (
            call.name !== name ||
            (name === referenceName && this.reference !== reference) ||
            (effect === "network" && this.network !== network) ||
            (name === webSearch.name && process.env.DOVETAIL_SEARCH_URL !== endpoint) ||
            (name === dependencyTool.name && review !== this.dependencyReview) ||
            (effect === "external" && !this.extension?.tools.includes(tool)) ||
            this.config !== owner ||
            this.permissionVersion !== version ||
            this.config.trustVersion !== grant
          )
            fail("Tool registration changed", 3);
          const bounded = AbortSignal.any([
            signal,
            AbortSignal.timeout(timeoutMs),
          ]);
          const result = await this.execute(
            call,
            policy.mode,
            bounded,
            waiting,
            false,
            stillRequested,
          );
          if (result.content.length <= maxOutputChars) return result;
          const marker = "\n[truncated]";
          return {
            ...result,
            content:
              result.content.slice(0, maxOutputChars - marker.length) + marker,
          };
        },
      };
    });
  }
  async effect<T>(
    args: unknown,
    run: (operationId: string) => Promise<T>,
    ambiguous: boolean | "mcp" | (() => boolean) = false,
    op = randomUUID(),
  ) {
    if (this.files.hasPending())
      fail("Pending patch: reconcile before continuing", 3);
    if (!this.config.trusted) fail("Trust revoked", 3);
    this.db.begin(this.id, op, args);
    let result: T;
    try {
      result = await run(op);
    } catch (error) {
      // A file write may already have succeeded. Leave the durable operation
      // open until a human reconciles the journal, including after a restart.
      if (this.files.hasPending())
        fail("Pending patch: reconcile before continuing. " + String(error), 3);
      if (
        (ambiguous === "mcp" && error instanceof McpNotDispatched) ||
        (typeof ambiguous === "function" && !ambiguous())
      )
        this.db.finish(this.id, op, {
          dispatched: false,
          error: error instanceof Error ? error.message : String(error),
        });
      else if (!ambiguous)
        this.db.finish(this.id, op, { error: String(error) });
      throw error;
    }
    this.db.finish(this.id, op, result);
    return result;
  }
  async execute(
    call: Call,
    mode: Mode,
    signal: AbortSignal,
    waiting = () => {},
    requireIsolation = false,
    stillRequested?: () => boolean,
  ): Promise<Result> {
    const info = {
      tool: call.name,
      callId: call.id,
      agent: this.auditAgent,
      invocationId: randomUUID(),
    };
    fireHook(this.db, this.id, "PreToolUse", info);
    const start = performance.now();
    let receipt: ReturnType<PermissionAttempt["finish"]> | undefined;
    let operationId: string | undefined;
    let summary;
    try {
      for (let attempt = 0; ; attempt++) {
        const audit = new PermissionAttempt(this.db, this.id, {
          attempt, ...(this.auditAgent !== "main" ? {agent: this.auditAgent} : {}), mode, permission: this.permission,
          effect: effectOf(call.name), name: call.name,
          request: hash(JSON.stringify([call.name, call.arguments])),
        }, this.relayPermission);
        operationId = audit.id;
        receipt = undefined;
        let outcome = "error", reason: string | undefined;
        try {
          const result = await this.executeChecked(
            call,
            mode,
            signal,
            waiting,
            requireIsolation,
            stillRequested,
            attempt, audit,
          );
          outcome = result.ok ? "ok" : result.denied ? "denied" : "failed";
          audit.revision ??= result.check?.revision;
          summary = {
            outputBytes: Buffer.byteLength(result.content),
            changedPaths: result.paths?.length ?? 0,
            exitCode: audit.exitCode ?? result.check?.exitCode,
          };
          reason = result.processDenial;
          if (attempt && !result.denied)
            result[revisedArguments] = call.arguments;
          return result;
        } catch (error) {
          if (!(error instanceof Revision)) throw error;
          error.recheck();
          outcome = "revised";
          call = error.next;
          requireIsolation ||= error.sandbox;
        } finally {
          receipt = audit.finish(
            outcome,
            signal,
            Math.round(performance.now() - start),
            reason,
          );
        }
      }
    } finally {
      fireHook(this.db, this.id, "PostToolUse", {
        ...info,
        operationId,
        version: receipt?.version ?? 1,
        status: receipt?.outcome ?? "unknown",
        aborted: signal.aborted,
        durationMs: receipt?.durationMs ?? Math.round(performance.now() - start),
        revision: receipt?.revision,
        summary,
      });
    }
  }
  async previewTestGrant(
    argv: string[],
    mode: Mode,
    signal: AbortSignal,
  ): Promise<GrantRequest | undefined> {
    const { config, permission, permissionVersion } = this;
    const grant = config.trustVersion;
    const custom = JSON.stringify(config.settings.custom);
    const spec = { executable: argv[0], argv: argv.slice(1) };
    const call = { name: "test", arguments: spec, id: "preview" };
    const policy = {
      mode,
      permission,
      custom: config.settings.custom,
      trusted: !!grant,
      sandbox: true,
    };
    const eligible = () =>
      grant &&
      this.matchesRole() &&
      config === this.config &&
      grant === config.trustVersion &&
      permissionVersion === this.permissionVersion &&
      custom === JSON.stringify(config.settings.custom) &&
      !config.delegated &&
      !this.approveProcess &&
      !process.env.DOVETAIL_SANDBOX_RUNTIME &&
      decide({ ...policy, effect: "read" }) === "allow" &&
      authorize({ ...policy, effect: "process" }) === "ask" &&
      !(config.directGitReserved && directGit(spec.executable)) &&
      processDecision(config.processRules, false, "test", spec) === "allow" &&
      !config.denials.find(denialKey(call, config.root, "process")) &&
      !(
        permission === "auto" &&
        assessRisk(call, "process", true).level === "high"
      );
    if (!eligible()) return;
    const sandbox = await sandboxStatus(signal);
    if (!sandbox.available) return;
    const recheck = () => {
      signal.throwIfAborted();
      if (!eligible()) fail("Test preview no longer permitted", 3);
    };
    const inputs = await sandboxInputs(config.root, signal, recheck);
    recheck();
    return {
      name: call.name,
      action: grantAction(
        config,
        approvalPreview(config, call, sandbox.reason),
        permission,
        grant,
        custom,
        mode,
        true,
      ),
      inputs,
      allowSourceChanges: canVarySource(spec),
    };
  }
  private async executeChecked(
    call: Call,
    mode: Mode,
    signal: AbortSignal,
    waiting: () => void,
    requireIsolation: boolean,
    stillRequested: (() => boolean) | undefined,
    attempt: number,
    audit: PermissionAttempt,
  ): Promise<Result> {
    // Do not let an async consent callback substitute different arguments.
    call = structuredClone(call);
    const { name, arguments: a } = call,
      { config, permission, permissionVersion, files } = this;
    const effect = effectOf(name);
    // Include a conservative rating on early refusals too. At the consent
    // boundary we know the actual sandbox and the prepared file operation.
    if (permission === "auto") audit.risk = assessRisk(call, effect, undefined);
    const denied: Result = {
      ok: false,
      content: "Permission required: " + name,
      denied: true,
    };
    if (!this.matchesRole()) return denied;
    const action = fileTools.find((t) => t.name === name);
    if (name === "apply_file_diff" && !this.fileDiffAvailable()) return denied;
    const gitWrite = gitWrites.find((t) => t.name === name);
    const gitPolicy = gitWrite && config.gitPolicy();
    const { approveGit, publishGit } = this;
    const network = config.delegated ? this.network : undefined;
    const endpoint = process.env.DOVETAIL_SEARCH_URL;
    const outbound = name === webSearch.name || name === httpTool.name;
    if (outbound && !this.networkAvailable(name)) return denied;
    if (effect === "external" && !this.extensionAvailable()) return denied;
    const reference = name === referenceName ? this.reference : undefined;
    const gitSnapshot =
      gitWrite && JSON.stringify([gitPolicy, config.fileRules]);
    const writing = action?.effect === "write";
    const rulesAtStart = writing ? config.fileRules : undefined;
    const ruleSnapshot = JSON.stringify(rulesAtStart);
    const launching = launchesProcess(name);
    const operation = denialKey(
      call,
      config.root,
      action ? "file" : launching ? "process" : "other",
    );
    const blocked = () => {
      if (denied.projectDenial) return true;
      const rule = config.denials.find(operation);
      if (!rule) return false;
      denied.projectDenial = rule;
      denied.content = "Denied by project rule " + rule + " • " + name;
      const receipt = {
        name,
        effect: effectOf(name),
        decision: "deny",
        approved: false,
        reason: "project-deny",
        rule,
        attempt,
        request: operation,
      };
      const saved = audit.decision({ ...receipt, source: "project-deny", scope: "project" });
      this.onProjectDenial?.(saved);
      return true;
    };
    const commands = launching ? config.processRules : undefined;
    const processSnapshot = JSON.stringify(commands);
    const spec = a as unknown as ProcessSpec;
    const gitBlocked =
      launching &&
      (commands || config.directGitReserved) &&
      typeof spec.executable === "string" &&
      directGit(spec.executable);
    const commandDecision = launching
      ? processDecision(commands, config.delegated, name, spec)
      : "allow";
    const grant = config.trustVersion;
    const custom = JSON.stringify(config.settings.custom);
    const extension = this.extension;
    const authorized = () =>
      !!grant &&
      config === this.config &&
      grant === config.trustVersion &&
      permissionVersion === this.permissionVersion &&
      (name !== "apply_file_diff" || this.fileDiffAvailable()) &&
      custom === JSON.stringify(config.settings.custom) &&
      (!reference || (this.reference === reference && reference.reader.active(config))) &&
      (!outbound ||
        (this.networkAvailable(name) &&
          (!config.delegated || network === this.network) &&
          (name !== webSearch.name || endpoint === process.env.DOVETAIL_SEARCH_URL))) &&
      (!gitWrite ||
        (approveGit === this.approveGit &&
          publishGit === this.publishGit &&
          gitSnapshot ===
            JSON.stringify([config.gitPolicy(), config.fileRules]))) &&
      (!writing || ruleSnapshot === JSON.stringify(config.fileRules)) &&
      (!launching || processSnapshot === JSON.stringify(config.processRules)) &&
      extension === this.extension;
    const current = () => {
      if (stillRequested && !stillRequested()) return false;
      if (authorized()) return true;
      audit.revoked = true;
      return false;
    };
    const requireCurrent = () => {
      signal.throwIfAborted();
      if (!current()) fail("Permission changed or trust revoked", 3);
    };
    const guard = () => {
      requireCurrent();
      if (outbound) network?.verify();
      reference?.verify();
      if (blocked()) fail(denied.content, 3);
    };
    const policy = (effect: Effect, sandbox = false) => ({
      mode,
      permission,
      trusted: current(),
      effect,
      sandbox,
      custom: config.settings.custom,
    });
    let request: GrantRequest | undefined;
    const beforeStart = () => {
      try { request?.beforeStart?.(); }
      catch (error) {
        audit.revoked = true;
        throw error;
      }
    };
    const check = async (
      effect: Effect,
      detail = "",
      sandbox = false,
      binding = "",
      inputs?: SandboxInputs,
      askOnce = false,
    ) => {
      const base = authorize(policy(effect, sandbox));
      if (audit.risk && (effect === "process" || effect !== effectOf(name)))
        audit.risk = assessRisk(call, effect, sandbox);
      const risk = audit.risk;
      // Elevated reads point to sensitive or non-local paths. Consent
      // cannot widen the set of paths accepted by the file tools.
      const rule =
        effect === "read" && risk?.level === "high"
          ? "deny"
          : askOnce && base === "allow" ? "ask" : base;
      if (
        rule === "deny" ||
        (rule === "allow" && name !== "start_pty" && !attempt)
      ) {
        audit.decision({
            name,
            effect,
            decision: rule,
            approved: rule === "allow",
            attempt,
            request: hash(JSON.stringify([name, a])),
            source: permission === "custom" ? "custom" : "policy",
            sandbox,
          }, !!risk);
        return rule === "allow";
      }
      waiting();
      const preview = approvalPreview(config, call, detail);
      const scoped =
        !config.delegated &&
        !(effect === "process" && this.approveProcess) &&
        !askOnce &&
        !attempt &&
        risk?.level !== "high" &&
        ((effect === "process" &&
          sandbox &&
          name !== "start_pty" &&
          !!inputs &&
          !process.env.DOVETAIL_SANDBOX_RUNTIME) ||
          effect === "write");
      const action = grantAction(
        config,
        preview,
        permission,
        grant,
        custom,
        mode,
        launching,
        effect === "write" ? binding : null,
        ruleSnapshot,
      );
      request = scoped
        ? {
            action,
            name,
            inputs,
            allowSourceChanges:
              !!inputs &&
              name === "test" &&
              canVarySource(a as unknown as ProcessSpec),
          }
        : undefined;
      const recommendation =
        (attempt
          ? "Revised action • explicit one-time approval required\n"
          : "") +
        (risk
          ? "Auto • " + risk.level + " • " + risk.reasons.join(", ") + "\n"
          : "");
      // Internal replays and delegated extension calls never get an editor.
      const fixed =
        !!gitWrite ||
        (effect === "network" && !!network) ||
        effect === "read" ||
        requireIsolation ||
        !!this.approveFile ||
        !!this.approveProcess ||
        !!this.approveExtension ||
        attempt >= 3;
      const edit: ActionEdit | undefined = fixed
        ? undefined
        : { revised: !!attempt };
      const approval =
        reference ? reference.approve : gitWrite && this.approveGit
          ? this.approveGit
          : effect === "external" && this.approveExtension
            ? this.approveExtension
            : effect === "process" && this.approveProcess
              ? this.approveProcess
            : writing &&
                (effect === "write" || effect === "protected") &&
                (rulesAtStart || (promptsForWorker(permission) && config.delegated)) &&
                this.approveFile
              ? this.approveFile
              : effect === "network" && network
                ? network.approve
                : this.approve;
      const approved = await approval(
        recommendation + preview,
        scoped ? hash(JSON.stringify([action, binding, inputs])) : undefined,
        request,
        edit,
        () => {
          guard();
          return config.denials.save(name, operation);
        },
      ).catch((error) => {
        audit.revoked = !authorized();
        audit.decision({
          source: "prompt", scope: "once", ...request?.audit, effect,
          decision: audit.revoked ? "revoked" : signal.aborted ? "cancelled" : "incomplete",
          approved: false, request: hash(preview),
        }, false);
        throw error;
      });
      if (blocked()) return false;
      const update = edit?.update;
      const eligible = current() && !signal.aborted;
      audit.decision({
        source: "prompt", scope: "once", ...request?.audit, sandbox,
        effect,
        name,
        attempt,
        approved: approved && eligible && update === undefined,
        decision: !eligible
          ? "revoked"
          : update !== undefined
            ? "revise"
            : approved
              ? "approved"
              : "refused",
        request: hash(preview),
      });
      if (update !== undefined) {
        guard();
        if (approved)
          fail("An edit cannot also approve the original action", 3);
        const tool = this.tools(mode, false).find((t) => t.name === name);
        if (!tool) fail("Tool no longer available", 3);
        throw new Revision(amended(call, update, tool, config), sandbox, guard);
      }
      signal.throwIfAborted();
      if (approved && stillRequested && !stillRequested())
        fail(
          "Cancelled by newer user instruction. Read it before retrying.",
          3,
        );
      return approved && current();
    };
    signal.throwIfAborted();
    if (grant && blocked()) return denied;
    if (
      gitWrite &&
      (!gitAllowed(gitPolicy, name) ||
        !this.gitRouteAvailable(name) ||
        (name === "git_push_local" && authorize(policy("external")) === "deny"))
    ) {
      audit.decision({
        name,
        effect,
        decision: "deny",
        approved: false,
        reason: "gitOperations",
        request: hash(JSON.stringify([name, a])),
      });
      return denied;
    }
    const fileBlocked = writing && !fileToolAllowed(rulesAtStart, name);
    const commandBlocked = gitBlocked || commandDecision === "deny";
    if (
      authorize(policy(effect, true)) === "deny" ||
      fileBlocked ||
      commandBlocked
    ) {
      audit.decision({
          name,
          effect,
          decision: "deny",
          approved: false,
          attempt,
          request: hash(JSON.stringify([name, a])),
          reason: fileBlocked
            ? "fileRules"
            : gitBlocked
              ? "gitOperations"
              : commandBlocked
                ? "processRules"
                : undefined,
        }, permission === "auto" || fileBlocked || commandBlocked);
      if (commandBlocked)
        return {
          ...denied,
          processDenial: gitBlocked ? "gitOperations" : "processRules",
          content: gitBlocked
            ? "Use the dedicated Git tools"
            : "Command denied by processRules",
        };
      return fileBlocked
        ? { ...denied, content: new FileDenied().message }
        : denied;
    }
    if (name === dependencyTool.name) {
      const review = this.dependencyReview;
      if (mode !== "build" || !review || process.env.DOVETAIL_DEPS_TEST !== "1" ||
          !dependencyAllowed(config)) return denied;
      validateAmendedCall(dependencyTool, call);
      const session = review.session();
      return dependencyTest(this, session, signal, {
        audit, review, waiting,
        guard: () => {
          guard();
          if (review !== this.dependencyReview || process.env.DOVETAIL_DEPS_TEST !== "1" ||
              review.session() !== session)
            fail("Dependency review changed", 3);
          review.verify();
        },
      });
    }
    // Both the read and external prompts below can yield to a reconnect.
    // Pin the registration before either prompt, even for an unchanged name.
    const external =
      effect === "external"
        ? extension?.tools.find((t) => t.name === name)
        : undefined;
    // Preparation (including fingerprints, diffs and revision hashes) itself
    // consumes workspace inputs. Get explicit permission before reading any.
    if (
      ["write", "protected", "external", "process"].includes(effect) &&
      decide(policy("read")) === "ask" &&
      !(await check(
        "read",
        "Allow access to workspace inputs for " + name + "?",
      ))
    )
      return denied;
    guard();
    if (name === "process_status" || name === "stop_process") {
      if (
        !this.jobs ||
        !(await check(effect, "Background process in this session", true))
      )
        return denied;
      guard();
      const result =
        name === "stop_process"
          ? await this.jobs.stop(String(a.id), true)
          : a.id
            ? this.jobs.log(String(a.id), true)
            : this.jobs.list(true);
      guard();
      return { ok: true, content: config.clean(JSON.stringify(result)) };
    }
    if (name === referenceName) {
      if (!reference || mode !== "build" || !["ask", "workspace"].includes(permission)) return denied;
      validateAmendedCall(reference.reader.tool, call);
      const file = reference.reader.prepare(String(a.root), String(a.path));
      if (!(await check("read", file.detail, false, "", undefined, true))) return denied;
      guard();
      const content = file.read(guard);
      guard();
      return {ok:true, content};
    }
    if (action?.effect === "read" || name === "demo_test") {
      if (!(await check("read"))) return denied;
      guard();
      if (name === "read_file") {
        const content = files.read(name, a, {
          callId: call.id,
          clean: (text) => config.clean(text),
          untrustedRules: rules(config.root, [String(a.path)]),
        });
        return { ok: true, content };
      }
      if (name === "demo_test") {
        const result = demoTest((path) => files.read("read_file", { path }));
        if (result.check) result.check.revision = revision(config.root);
        return result;
      }
      const content = [
        "list_files",
        "grep",
        "code_search",
        "semantic_search",
        "read_document",
        "definition",
        "glob",
        "symbols",
        "search_text",
        "references",
      ].includes(name)
        ? await files.search(
            name,
            a,
            signal,
            () => current() && !signal.aborted,
          )
        : files.read(name, a);
      guard();
      return { ok: true, content: config.clean(content) };
    }
    if (!config.trusted || mode !== "build" || permission === "read-only")
      return denied;
    if (files.hasPending())
      fail("Pending patch: reconcile before continuing", 3);
    if (gitWrite) {
      validateAmendedCall(gitWrite, call);
      const prepared = prepareGit(config, name, a);
      const witness = JSON.stringify([prepared.binding, prepared.detail]);
      const preview = JSON.stringify(a) + prepared.detail;
      if (config.clean(preview) !== preview)
        fail("Unreviewable Git operation", 3);
      guard();
      if (
        !(await check("protected", prepared.detail, false, "", undefined, true))
      )
        return denied;
      const publish = async (journal: Broker, agent: string) => {
        guard();
        if (
          name === "git_push_local" &&
          config.delegated &&
          (!config.gitIssuedBy(journal.config) ||
            journal.db.root !== journal.config.root ||
            journal.permission !== "workspace")
        )
          fail("Git publication requires the approving parent journal", 3);
        const verified = prepareGit(config, name, a);
        if (witness !== JSON.stringify([verified.binding, verified.detail]))
          fail("Git inputs changed during approval", 3);
        guard();
        return journal.effect(
          { name, agent, binding: hash(witness) },
          async () => {
            guard();
            return { ok: true, content: verified.apply(guard) };
          },
          true, audit.id,
        );
      };
      return name === "git_push_local" && config.delegated
        ? publishGit!(publish)
        : publish(this, this.id);
    }
    if (writing) {
      let patch;
      try {
        patch = files.prepare(name, a, true, (text) => config.clean(text));
      } catch (error) {
        if (!(error instanceof FileDenied)) throw error;
        audit.decision({
          name,
          effect,
          decision: "deny",
          approved: false,
          reason: "fileRules",
          request: hash(JSON.stringify([name, a])),
        });
        return { ...denied, content: error.message };
      }
      if (name === "apply_file_diff") {
        const preview = approvalPreview(config, call, patch.diff);
        const source = String(a.patch).replace(/\r\n/g, "\n");
        if (config.clean(preview) !== preview || config.clean(source) !== source)
          fail("Cannot approve a partially redacted file diff", 3);
      }
      this.previewDiff?.({
        callId: call.id,
        name,
        paths: patch.paths.map((path) => config.clean(path)),
        content: config.clean(patch.diff),
      });
      if (
        !(await check(
          patch.protected ? "protected" : "write",
          patch.diff,
          false,
          patch.binding,
          undefined,
          patch.askOnce,
        ))
      )
        return denied;
      guard();
      return this.effect(
        { name, paths: patch.paths, patch: hash(patch.diff) },
        async () => {
          guard();
          beforeStart();
          guard();
          return { ok: true, paths: patch.paths, content: patch.apply() };
        },
        false, audit.id,
      );
    }
    if (outbound) {
      validateAmendedCall(name === webSearch.name ? webSearch : httpTool, call);
      const args = JSON.stringify(a);
      if (config.clean(args) !== args) fail("Unreviewable HTTP request", 3);
      const url = httpTarget(
        name === webSearch.name
          ? searchRequest(endpoint!, String(a.query))
          : String(a.url),
        (text) => config.clean(text),
      ).href;
      if (
        !(await check("network", "External HTTP GET • no credentials • " + url))
      )
        return denied;
      guard();
      return this.effect({ name, request: hash(url) }, async () => {
        const raw = await httpGet(url, signal, guard);
        const content = name === webSearch.name ? parseSearch(raw) : raw;
        guard();
        return { ok: true, content: config.clean(content) };
      }, false, audit.id);
    }
    const background = name === "start_process" || name === "start_pty";
    if (launching) {
      if (background && !this.jobs) return denied;
      const sandbox = await sandboxStatus(signal);
      guard();
      if (requireIsolation && !sandbox.available)
        throw Error(
          "Required script isolation unavailable. Check /sandbox and DOVETAIL_SANDBOX_IMAGE.",
        );
      if (
        !sandbox.available &&
        (!this.hostPrompt ||
          commands ||
          config.delegated ||
          permission === "custom" ||
          background)
      )
        return {
          ...denied,
          processDenial: "isolation",
          content:
            name + " requires verified isolation. Check /sandbox and DOVETAIL_SANDBOX_IMAGE.",
        };
      signal.throwIfAborted();
      const key = sandbox.available
        ? undefined
        : fingerprint(config.root, spec);
      const before = revision(config.root);
      audit.revision = before;
      const inputs =
        sandbox.available &&
        (commands ||
          name === "start_pty" ||
          authorize(policy("process", true)) === "ask")
          ? await sandboxInputs(config.root, signal, guard)
          : undefined;
      if (
        !(await check(
          "process",
          sandbox.available
            ? sandbox.reason
            : "БЕЗ ИЗОЛЯЦИИ • сеть и файлы пользователя доступны • " +
                sandbox.reason +
                " • SHA256 " +
                key,
          sandbox.available,
          before,
          inputs,
          commandDecision === "ask",
        ))
      )
        return denied;
      guard();
      if (key && key !== fingerprint(config.root, spec))
        fail("Executable changed", 3);
      if (before !== revision(config.root))
        fail("Project changed after approval", 3);
      // Only report the approved vector once the executor has a child PID.
      // An operator may have revised the proposal, or refused it entirely.
      const reportCommand = () => {
        const { executable, argv, cwd = "." } = spec;
        this.commandStarted?.({
          callId: call.id,
          name,
          content: JSON.stringify({ executable, argv, cwd }, (_, value) =>
            typeof value === "string" ? config.clean(value) : value,
          ),
        });
      };
      if (background) {
        const jobs = this.jobs!;
        return this.effect({ name, spec, before }, async (operationId) => {
          const info = await jobs.start(
            operationId,
            config.root,
            spec,
            signal,
            sandbox,
            current,
            guard,
            inputs,
            request?.beforeStart && beforeStart,
            name === "start_pty",
          );
          reportCommand();
          return { ok: true, content: JSON.stringify(info) };
        }, false, audit.id);
      }
      // The isolated executor always checks beforeStart after preparing
      // its copy and before spawning Docker. A refusal up to that point
      // cannot have run user code. For a host call, conservatively keep
      // errors ambiguous once we hand off to the executor.
      let dispatchPossible = false;
      return this.effect(
        { name, callId: call.id, spec, key, before },
        async (operationId) => {
          guard();
          dispatchPossible = !sandbox.available;
          const r = await runProcess(
            config.root,
            spec,
            signal,
            sandbox.available,
            sandbox,
            (pid, container) => {
              this.db.append(
                this.id,
                "operation.process",
                {
                  operationId,
                  pid,
                  container,
                  createdAt: Date.now(),
                  fingerprint: key || sandbox.reason,
                },
                operationId,
              );
              reportCommand();
            },
            guard,
            inputs,
            () => {
              beforeStart();
              guard();
              dispatchPossible = true;
            },
          );
          audit.exitCode = r.code;
          if ((r.timedOut || r.cancelled) && !sandbox.available)
            throw Error(
              "Host process interrupted. Reconcile effects manually before continuing.",
            );
          if (!current()) return denied;
          const content = config.clean(JSON.stringify(r));
          // Manual /test and the durable process receipt need the same
          // argument, environment and cwd identity as a model-initiated test.
          const command = checkCommand(
            spec,
            [spec.executable, ...spec.argv].join(" "),
          );
          const ok = r.code === 0 && !r.cancelled && !r.timedOut;
          const valid = suite(spec, r.stdout + "\n" + r.stderr, ok);
          const unchanged = before === revision(config.root);
          const stable = valid && unchanged;
          return {
            ok,
            content,
            processStatus: { exitCode: r.code, truncated: r.truncated },
            isolatedUnchanged: sandbox.available && unchanged,
            check: stable
              ? {
                  command,
                  exitCode: ok ? 0 : r.code || 1,
                  ...(r.cancelled || r.timedOut ? { blockingOnly: true } : {}),
                  revision: before,
                  summary: config
                    .clean(r.stdout + "\n" + r.stderr)
                    .slice(-2000),
                }
              : undefined,
          };
        },
        () => dispatchPossible, audit.id,
      );
    }
    if (external && (await check("external", [
      "MCP • external side effects",
      extension!.recipient?.(name),
      Buffer.byteLength(JSON.stringify(call.arguments)) + " bytes (JSON arguments)",
    ].filter(Boolean).join("\n")))) {
      guard();
      if (!extension!.tools.includes(external))
        fail("Tool registration changed", 3);
      return this.effect(
        { name, args: a },
        async () => {
          // A revocation while opening the journal is still a local refusal.
          // Never classify errors from extension.call itself this way.
          try {
            guard();
          } catch (error) {
            throw new McpNotDispatched(
              error instanceof Error ? error.message : "MCP access revoked",
            );
          }
          const content = await extension!.call(call, signal, () => {
            signal.throwIfAborted();
            if (!authorized()) {
              audit.revoked = true;
              fail("Permission changed or trust revoked", 3);
            }
            // The MCP client knows whether the request is still queued or
            // the response was confirmed. A new denial supersedes consent,
            // just like new mail. It cannot undo an effect already performed.
            if (blocked()) throw new McpSuperseded(denied.content);
            if (stillRequested && !stillRequested())
              throw new McpSuperseded("MCP request superseded");
          }, audit.id);
          if (!authorized() || signal.aborted) return denied;
          // A confirmed effect must be journalled even when its output is
          // stale. Leave the channel live to consume the new instruction.
          return {
            ok: true,
            content:
              stillRequested && !stillRequested()
                ? supersededResult
                : config.clean(content),
          };
        },
        "mcp", audit.id,
      ).catch((error) => {
        // Only a local pre-dispatch receipt can turn this into a refusal.
        // Never hide ambiguous transport or journal failures.
        if (error instanceof McpNotDispatched && denied.projectDenial)
          return denied;
        throw error;
      });
    }
    return denied;
  }
}
