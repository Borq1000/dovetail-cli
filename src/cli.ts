#!/usr/bin/env node
import { attachHooks, fireHook } from "./extensions/hooks.js";
import { Transcript } from "./output.js";
import { adapterCommand, registerInstalled } from "./providers/adapter-install.js";
import { rules } from "./extensions/index.js";
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { Config, fail, rootOf, stateDir, hash } from "./config.js";
import { Store, type Session } from "./store/index.js";
import { executionGrant, restoreExec } from "./exec-resume.js";
import { Broker } from "./broker.js";
import { type Goal, type Mode } from "./core/index.js";
import { run, type Budget, type Limits } from "./runner.js";
import type { Permission } from "./security/index.js";
const usage =
  "Dovetail Code\n  dovetail setup [openai|mistral|kimi|ollama|custom]\n  dovetail [--root DIR] [--profile ID] [--plain] [--ephemeral]\n  dovetail trust --root DIR | untrust --root DIR\n  dovetail resume ID | resume --last | --continue | sessions [query]\n  dovetail models [--provider ID] | doctor [--profile ID] [--probe]\n  dovetail adapter install FILE | adapter connect NAME MODEL URL --profile ID\n  dovetail exec --permissions read-only|ask|accept-edits|auto|workspace|custom --mode ask|plan|build|review [--resume SESSION_ID --resume-turn TURN_ID] [--send prompt|context|workspace] [--verify-objective] [--machine-contract] [--schema JSON] [--check COMMAND] [--constraint TEXT] [--json] [--max-steps N] [--max-cost N --currency EUR [--strict-budget]] TASK\n  Offline: --profile demo. --send workspace permits transmission of tool output.";
const bool = { type: "boolean" } as const,
  str = { type: "string" } as const;
const json = process.argv.slice(2).includes("--json");
let db: Store | undefined,
  session: Session | undefined,
  config: Config | undefined,
  temp: string | undefined;
let seq = 0,
  finished = false;
const turnId = randomUUID(),
  startId = randomUUID();
const abort = new AbortController();
const stream = new Transcript(
  (t) => config?.clean(t) || t,
  (t) => console.log(t),
);
function emit(type: string, data: Record<string, unknown>) {
  if (type === "text.delta") {
    if (!json) stream.push(String(data.text));
    return;
  }
  const clean = JSON.parse(
    JSON.stringify(data, (_, v) =>
      typeof v === "string" ? (config?.clean(v) ?? v) : v,
    ),
  );
  if (db && session && !session.readOnly)
    db.append(session.id, type, clean, turnId);
  presentEvent(type, clean);
}
function presentEvent(type: string, clean: Record<string, any>) {
  if (json)
    console.log(
      JSON.stringify({
        v: 1,
        seq: ++seq,
        sessionId: session?.id || startId,
        turnId,
        type,
        time: new Date().toISOString(),
        data: clean,
      }),
    );
  else if (type === "message.assistant") stream.finish(clean.content);
  else if (type === "tool.rejected") stream.reject();
  else if (type === "tool.result")
    console.log(
      clean.name,
      clean.ok ? "✓" : "×",
      clean.check?.summary || clean.paths || "",
    );
  else if (type === "run.finished") {
    if (clean.paths?.length) console.log("/diff", clean.paths.join(", "));
    if (clean.budget) console.log("/budget", JSON.stringify(clean.budget));
    if (clean.usage?.pending)
      console.log("/cost", clean.usage.pending, "pending");
    console.log(clean.status, clean.next);
  }
}
function end(
  code: number,
  next: string,
  status = code ? "blocked" : "completed",
  paths: string[] = [],
  checks: unknown[] = [],
) {
  process.exitCode = code;
  const data = {
    status,
    code,
    paths,
    checks,
    usage: session && db ? db.usage(session.id) : {},
    budget: session && db ? db.budgetStatus(session.id) : undefined,
    next,
  };
  emit("run.finished", data);
  finished = true;
}
async function main() {
  const {
    values: v,
    positionals: [command, ...args],
  } = parseArgs({
    allowPositionals: true,
    options: {
      root: str,
      profile: str,
      provider: str,
      mode: str,
      permissions: str,
      "max-steps": str,
      "max-actions": str,
      "max-minutes": str,
      "max-cost": str,
      "strict-budget": bool,
      currency: str,
      send: str,
      plain: bool,
      ephemeral: bool,
      json: bool,
      last: bool,
      resume: str,
      "resume-turn": str,
      continue: bool,
      probe: bool,
      "verify-objective": bool,
      "machine-contract": bool,
      schema: str,
      check: { ...str, multiple: true },
      constraint: { ...str, multiple: true },
      help: { ...bool, short: "h" },
      version: bool,
    },
  });
  if (command === "setup" && (args.length > 1 || v.ephemeral || v.provider || v.profile))
    fail("Use dovetail setup [provider] in a persistent interactive terminal");
  if (v.continue && command) fail("Use --continue alone");
  const cmd = v.continue ? "resume" : command;
  const resuming = v.resume !== undefined || v["resume-turn"] !== undefined;
  if (resuming && (cmd !== "exec" || !v.resume || !v["resume-turn"] || v.ephemeral))
    fail("Use exec --resume SESSION_ID --resume-turn TURN_ID with persistent state");
  if (v.help || cmd === "help" || v.version) {
    if (json) end(0, usage);
    else console.log(v.version ? JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version : usage);
    return;
  }
  if (v.schema !== undefined && (cmd !== "exec" || !v.schema.trim()))
    fail("--schema requires exec and an inline JSON schema");
  if (json && cmd !== "exec") fail("--json requires exec");
  if (
    (v.last && command !== "resume") ||
    (cmd === "resume" && (args.length > (v.last ? 0 : 1) || args[0] === ""))
  )
    fail("Use resume [ID | --last] or --continue");
  if (
    cmd &&
    ![
      "resume",
      "sessions",
      "setup",
      "exec",
      "trust",
      "untrust",
      "doctor",
      "models",
      "adapter",
    ].includes(cmd)
  )
    fail(usage);
  if (
    v.ephemeral &&
    cmd &&
    ["trust", "untrust", "resume", "sessions", "adapter"].includes(cmd)
  )
    fail("Persistent trust, adapters or resume cannot use --ephemeral");
  const root = rootOf(v.root),
    persistent = stateDir(root, false),
    home = v.ephemeral ? stateDir(root, true) : persistent;
  if (v.ephemeral) temp = home;
  config = new Config(home, root);
  if (v.ephemeral) config.inheritConfiguration(new Config(persistent, root));
  if (cmd === "adapter") {
    console.log(JSON.stringify(adapterCommand(config, args, v.profile)));
    return;
  }
  registerInstalled(persistent, config.profiles);
  if (cmd === "trust" || cmd === "untrust") {
    if (!v.root) fail("Specify --root DIR");
    config.trust(cmd === "trust");
    if (cmd === "untrust") {
      db = new Store(root, home);
      db.knowledge.revoke();
    }
    console.log(cmd, root);
    return;
  }
  const id = v.profile || config.profiles?.defaultProfile || "demo";
  if (process.platform === "win32" && !["resume","sessions","setup"].includes(cmd ?? "") && id !== "demo") {
    const { restoreKey } = await import("./providers/setup.js");
    await restoreKey(config, config.profile(id));
  }
  const p =
    cmd === "resume" || cmd === "sessions" ? undefined : config.profile(id);
  if (
    cmd === "exec" &&
    process.env.DOVETAIL_EXPECT_PROFILE_SHA256 &&
    hash(JSON.stringify(p ?? null)) !==
      process.env.DOVETAIL_EXPECT_PROFILE_SHA256
  )
    fail("SDK profile changed; consent required again", 3);
  const mode = (v.mode || "plan") as Mode,
    permission = (v.permissions || "ask") as Permission;
  if (
    !["ask", "build", "plan", "review"].includes(mode) ||
    ![
      "workspace",
      "ask",
      "accept-edits",
      "auto",
      "custom",
      "read-only",
    ].includes(permission) ||
    (v.send && !["prompt", "context", "workspace"].includes(v.send))
  )
    fail(usage);
  if ((v.check || v.constraint) && cmd !== "exec")
    fail("Checks and constraints require exec");
  if (v["machine-contract"] && (!v.check?.length || cmd !== "exec" || !p))
    fail("--machine-contract requires exec with explicit --check and a model profile");
  if (v.check && mode !== "build") fail("Checks require build mode");
  if ([...(v.check || []), ...(v.constraint || [])].some((x) => !x.trim()))
    fail("Empty check or constraint");
  // Interactive projects can span several implementation and review waves.
  // Keep the unattended exec contract and explicit session overrides intact.
  const interactiveRun = !cmd || cmd === "resume" || cmd === "setup";
  const limits: Limits = {
    maxSteps: Number(v["max-steps"] ?? (interactiveRun ? 120 : 30)),
    maxActions: Number(v["max-actions"] ?? (interactiveRun ? 360 : 80)),
    timeoutMs: Number(v["max-minutes"] ?? (interactiveRun ? 120 : 30)) * 60000,
  };
  if (
    !Object.values(limits).every((x) => Number.isSafeInteger(x) && x > 0) ||
    limits.timeoutMs > 2147483647
  )
    fail("Invalid run limits");
  if (v["strict-budget"] && v["max-cost"] === undefined)
    fail("--strict-budget requires --max-cost and --currency");
  const budget: Budget | undefined =
    v["max-cost"] === undefined
      ? undefined
      : {
          maxCost: Number(v["max-cost"]),
          currency: v.currency || "",
          ...(v["strict-budget"] ? { strict: true } : {}),
        };
  if (
    budget &&
    (!/^[A-Z]{3}$/.test(budget.currency) ||
      !(budget.maxCost >= 0 && isFinite(budget.maxCost)))
  )
    fail("Invalid max-cost/currency");
  db = new Store(root, home, (s) => config!.clean(s));
  if (cmd === "sessions") {
    console.log(JSON.stringify(db.search(args.join(" ")), null, 2));
    return;
  }
  if (v.ephemeral) {
    const persistentStore = new Store(root, persistent);
    try {
      persistentStore.assertResolved();
    } finally {
      persistentStore.close();
    }
  }
  if (!resuming)
    session =
      cmd === "resume"
        ? db.resume(v.last ? "--last" : args[0])
        : db.create(id, mode);
  if (cmd !== "resume" && cmd !== "exec") {
    db.append(session!.id, "limits", limits, turnId);
    if (budget) db.append(session!.id, "budget", budget, turnId);
  }
  if (cmd === "exec") {
    process.once("SIGINT", () => abort.abort());
    if (process.channel) {
      process.on("message", (message) => {
        if (message === "cancel") abort.abort();
      });
      process.once("disconnect", () => abort.abort());
      process.channel.unref();
    }
    if (!config.trusted || !v.permissions)
      fail("Preconfigure trust and specify --permissions", 3);
    let task = args.join(" ");
    if (!task && !process.stdin.isTTY) {
      process.stdin.setEncoding("utf8");
      for await (const s of process.stdin) task += s;
    }
    if (!task.trim()) fail("Task required");
    const generation = config.trustVersion;
    if (!generation) fail("Project trust revoked", 3);
    const grant = executionGrant(config, id, generation);
    if (process.env.DOVETAIL_EXPECT_GRANT && grant !== process.env.DOVETAIL_EXPECT_GRANT)
      fail("Team execution grant changed", 3);
    const policy = hash(JSON.stringify([
      grant, mode, permission, v.send, budget, v.schema,
      v["verify-objective"], v["machine-contract"],
    ]));
    let restored: Goal | undefined;
    if (resuming) {
      // Only bind the writer after validation. A refused attempt must not
      // append a terminal event to the previous, still resumable turn.
      const previous = restoreExec(db, v.resume!, v["resume-turn"]!, {
        policy, profile: id, mode, task,
        checks: v.check ?? [], constraints: v.constraint ?? [],
      });
      session = previous.session;
      restored = previous.goal;
    }
    if (!session) fail("Missing execution session");
    if (generation !== config.trustVersion) fail("Project trust changed", 3);
    const broker = new Broker(
      config,
      db,
      session.id,
      async () => false,
      permission,
    );
    attachHooks(config, db, session.id);
    fireHook(db, session.id, "SessionStart", { kind: "exec" });
    emit("run.started", {
      root, mode, permission, profile: id, policy, resumedFrom: v["resume-turn"],
    });
    emit("limits", { ...limits });
    if (budget) {
      if (resuming) presentEvent("budget", budget);
      else emit("budget", budget);
    }
    if (
      mode !== "ask" &&
      (permission !== "custom" || config.settings.custom?.read === "allow")
    ) {
      try {
        emit("workspace.initial", { status: broker.files.gitSummary() });
      } catch {
        emit("workspace.initial", { git: false });
      }
    }
    const execStore = db,
      execSession = session.id;
    const out = await run({
      broker,
      verifyScope: () => {
        if (generation !== broker.config.trustVersion)
          fail("Project trust changed during execution", 3);
      },
      accounting: mode === "build" ? { taskId: turnId } : undefined,
      profile: p,
      profileId: id,
      mode,
      task: restored
        ? "Continue after rechecking current state. Do not duplicate prior effects.\n" + task
        : task,
      signal: abort.signal,
      emitStep(result, goal) {
        const {observation,snapshot}=execStore.appendStep(execSession, turnId, result, goal);
        presentEvent(observation.type, observation.data);
        presentEvent(snapshot.type, snapshot.data);
      },
      emit(type, data) {
        if (
          type !== "state.changed" ||
          data.state !== "completed" ||
          mode !== "build" ||
          (!p && !v.check?.length)
        )
          return emit(type, data);
        const event = execStore.appendCompletion(
          execSession,
          {
            type,
            data,
            turn: turnId,
            machineContract: v["machine-contract"],
          },
          () =>
            !abort.signal.aborted &&
            !!generation &&
            generation === broker.config.trustVersion &&
            (broker.permission !== "custom" ||
              broker.config.settings.custom?.read === "allow"),
        );
        presentEvent(type, event.data);
      },
      limits,
      budget,
      send: v.send,
      outputSchema: v.schema ? JSON.parse(v.schema) : undefined,
      unattended: true,
      verifyObjective: v["verify-objective"],
      machineContract: v["machine-contract"],
      goal: restored ?? {
        constraints: v.constraint || [],
        acceptanceChecks: v.check || [],
      },
      context:
        v.send === "workspace" &&
        mode !== "ask" &&
        (permission !== "custom" || config.settings.custom?.read === "allow")
          ? rules(root, [])
          : "",
    }).finally(() =>
      fireHook(execStore, execSession, "SessionEnd", { kind: "exec" }),
    );
    end(out.code, out.next, out.status, out.paths, out.checks);
    return;
  }
  const { interactive } = await import("./interactive.js");
  if (!session) fail("Missing session");
  await interactive({
    db,
    session,
    config,
    permission,
    limits,
    budget,
    overrides: {
      ...(v["max-steps"] ? { maxSteps: limits.maxSteps } : {}),
      ...(v["max-actions"] ? { maxActions: limits.maxActions } : {}),
      ...(v["max-minutes"] ? { timeoutMs: limits.timeoutMs } : {}),
    },
    plain: v.plain,
    cmd,
    provider: cmd === "setup" ? args[0] : v.provider,
    verifyObjective: v["verify-objective"],
    probe: v.probe,
  });
}
try {
  await main();
} catch (e) {
  const code = abort.signal.aborted
    ? 130
    : typeof (e as any)?.code === "number"
      ? (e as any).code
      : 2;
  const msg = config?.clean(String(e)) || String(e);
  console.error(msg);
  if (!finished) {
    try {
      end(code, msg, code === 130 ? "cancelled" : "blocked");
    } catch {
      db = undefined;
      end(code, msg, code === 130 ? "cancelled" : "blocked");
    }
  }
} finally {
  db?.close();
  if (temp) rmSync(temp, { recursive: true, force: true });
}
