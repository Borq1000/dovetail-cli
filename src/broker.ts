import { rules } from "./extensions/index.js";
import { revision, suite } from "./evidence.js";
import { randomUUID } from "node:crypto";
import { fileTools, FileTools } from "./tools/index.js";
import {
  httpTool,
  httpGet,
  decide,
  sandboxStatus,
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
  demoTest,
  demoTool,
} from "./core/index.js";
import { type Call } from "./providers/index.js";
import { Store } from "./store/index.js";
import { Config, fail, hash } from "./config.js";
export type Approval = (detail: string, scope?: string) => Promise<boolean>;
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
  call: (call: Call, signal: AbortSignal) => Promise<string>;
};
export class Broker {
  files: FileTools;
  extension?: Extension;
  constructor(
    public config: Config,
    public db: Store,
    public id: string,
    public approve: Approval,
    public permission: Permission,
  ) {
    this.files = new FileTools(config.root, config.home, id);
  }
  tools(mode: Mode, demo: boolean): Tool[] {
    if (!this.config.trusted || mode === "ask") return [];
    const write = mode === "build" && this.permission !== "read-only";
    const tools: Tool[] = fileTools.filter((t) => write || t.effect === "read");
    if (write) {
      if (demo) tools.push(demoTool);
      else
        tools.push(
          httpTool,
          ...processToolNames.map((name) => ({
            name,
            parameters: processSchema,
            description:
              "Execute argv in project. Use test for the repository test suite.",
          })),
          ...(this.extension?.tools || []),
        );
    }
    return tools;
  }
  registry(mode: Mode, demo: boolean): Registration[] {
    return this.tools(mode, demo).map((tool) => {
      const { name } = tool;
      const file = fileTools.find((t) => t.name === name);
      const effect: Effect =
        name === "move_file" || name === "delete_file"
          ? "protected"
          : file
            ? file.effect
            : name === demoTool.name
              ? "read"
              : name === httpTool.name
                ? "network"
                : processToolNames.some((n) => n === name)
                  ? "process"
                  : "external";
      // Include startup and cleanup in the outer deadline. The executor also
      // applies narrower limits to network I/O and the actual child process.
      const timeoutMs = effect === "process" ? 720000 : 120000;
      const maxOutputChars = 64000;
      const policy = { mode, permission: this.permission };
      return {
        tool,
        effect,
        timeoutMs,
        maxOutputChars,
        policy,
        handle: async (call, signal, waiting) => {
          if (call.name !== name || this.permission !== policy.permission)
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
    ambiguous = false,
  ) {
    if (this.files.hasPending())
      fail("Pending patch: reconcile before continuing", 3);
    const op = randomUUID();
    this.db.begin(this.id, op, args);
    let result: T;
    try {
      result = await run(op);
    } catch (error) {
      // A file write may already have succeeded. Leave the durable operation
      // open until a human reconciles the journal, including after a restart.
      if (this.files.hasPending())
        fail("Pending patch: reconcile before continuing. " + String(error), 3);
      if (!ambiguous) this.db.finish(this.id, op, { error: String(error) });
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
  ): Promise<Result> {
    const { name, arguments: a } = call,
      { config, permission, files } = this;
    const denied = {
      ok: false,
      content: "Permission required: " + name,
      denied: true,
    };
    const action = fileTools.find((t) => t.name === name);
    const check = async (
      effect: Effect,
      detail = "",
      sandbox = false,
      binding = "",
    ) => {
      const rule = decide({
        mode,
        permission,
        trusted: config.trusted,
        effect,
        sandbox,
        custom: config.settings.custom,
      });
      if (rule !== "ask") return rule === "allow";
      waiting();
      const preview =
        config.root + "\n" + name + " " + JSON.stringify(a) + "\n" + detail;
      const scoped = (effect === "process" && sandbox) || effect === "write";
      const approved = await this.approve(
        preview,
        scoped ? hash(preview + "|" + binding) : undefined,
      );
      this.db.append(this.id, "permission.decision", {
        effect,
        name,
        approved,
        request: hash(preview),
      });
      signal.throwIfAborted();
      return approved && config.trusted;
    };
    signal.throwIfAborted();
    if (action?.effect === "read" || name === "demo_test") {
      if (!(await check("read"))) return denied;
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
      return {
        ok: true,
        content: config.clean(
          [
            "list_files",
            "glob",
            "symbols",
            "search_text",
            "references",
          ].includes(name)
            ? await files.search(name, a, signal)
            : files.read(name, a),
        ),
      };
    }
    if (!config.trusted || mode !== "build" || permission === "read-only")
      return denied;
    if (files.hasPending())
      fail("Pending patch: reconcile before continuing", 3);
    if (action?.effect === "write") {
      if (
        permission === "custom" &&
        (!config.settings.custom?.write ||
          config.settings.custom.write === "deny")
      )
        return denied;
      const patch = files.prepare(name, a);
      if (
        !(await check(
          patch.protected ? "protected" : "write",
          patch.diff,
          false,
          hash(JSON.stringify(a)),
        ))
      )
        return denied;
      return this.effect(
        { name, paths: patch.paths, patch: hash(patch.diff) },
        async () => ({ ok: true, paths: patch.paths, content: patch.apply() }),
      );
    }
    if (name === httpTool.name) {
      if (!(await check("network", "External HTTP GET • no credentials")))
        return denied;
      return this.effect({ name, url: a.url }, async () => ({
        ok: true,
        content: config.clean(await httpGet(String(a.url), signal)),
      }));
    }
    if (processToolNames.some((n) => n === name)) {
      if (
        permission === "custom" &&
        (!config.settings.custom?.process ||
          config.settings.custom.process === "deny")
      )
        return denied;
      const spec = a as unknown as ProcessSpec;
      const sandbox = await sandboxStatus(signal);
      signal.throwIfAborted();
      const key = sandbox.available
        ? undefined
        : fingerprint(config.root, spec);
      const before = revision(config.root);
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
        ))
      )
        return denied;
      if (key && key !== fingerprint(config.root, spec))
        fail("Executable changed", 3);
      if (before !== revision(config.root))
        fail("Project changed after approval", 3);
      return this.effect(
        { name, spec, key, before },
        async (operationId) => {
          const r = await runProcess(
            config.root,
            spec,
            signal,
            sandbox.available,
            sandbox,
            (pid, container) =>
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
              ),
          );
          if ((r.timedOut || r.cancelled) && !sandbox.available)
            throw Error(
              "Host process interrupted. Reconcile effects manually before continuing.",
            );
          const content = config.clean(JSON.stringify(r));
          const command = [spec.executable, ...spec.argv].join(" ");
          const ok = r.code === 0 && !r.cancelled && !r.timedOut;
          const valid = suite(spec, r.stdout + "\n" + r.stderr, ok);
          const unchanged = before === revision(config.root);
          const stable = valid && unchanged;
          return {
            ok,
            content,
            isolatedUnchanged: sandbox.available && unchanged,
            check: stable
              ? {
                  command,
                  exitCode: ok ? 0 : r.code || 1,
                  revision: before,
                  summary: config
                    .clean(r.stdout + "\n" + r.stderr)
                    .slice(-2000),
                }
              : undefined,
          };
        },
        true,
      );
    }
    if (
      this.extension?.tools.some((t) => t.name === name) &&
      (await check("external", "MCP • external side effects"))
    ) {
      return this.effect(
        { name, args: a },
        async () => ({
          ok: true,
          content: config.clean(await this.extension!.call(call, signal)),
        }),
        true,
      );
    }
    return denied;
  }
}
