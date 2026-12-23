import { fileTools } from "../tools/schema.js";
import { ownsPath } from "./board.js";
import { sensitive } from "../security/path.js";
import { workspaceKey } from "../security/workspace.js";
import { DatabaseSync } from "node:sqlite";
import { lstatSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, isAbsolute, sep } from "node:path";
import { Config, hash } from "../config.js";
import { capabilities } from "../providers/index.js";

export type Specialist = {
  name: string;
  role: string;
  description: string;
  instructions: string;
  mode: "plan" | "review" | "build";
  profile?: string;
  effort?: string;
  tools?: string[];
  skills?: string[];
  mcp?: string[];
  maxSteps?: number;
  timeoutMs?: number;
  maxTokens?: number;
  maxCost?: number;
  criteria?: string[];
  /** A case-sensitive subtree allowlist for a private snapshot. */
  readPaths?: string[];
};
type Team = { name: string; members: string[] };
type Roster = { version: 1; agents: Specialist[]; teams: Team[] };
type Snapshot = { revision: number; roster: Roster };

const roles: [string, Specialist["mode"], string, string][] = [
  [
    "architect",
    "plan",
    "Architecture and interfaces",
    "Map dependencies and invariants. Compare alternatives, propose contracts, migration steps and rollback.",
  ],
  [
    "researcher",
    "plan",
    "Focused repository research",
    "Trace the requested behaviour through code and tests. Cite paths, separate facts from hypotheses and note gaps.",
  ],
  [
    "backend",
    "build",
    "Server and data implementation",
    "Respect API compatibility, migrations and transactions. Reproduce the issue and verify the smallest change.",
  ],
  [
    "frontend",
    "build",
    "Interface implementation",
    "Preserve accessibility, responsive layouts and keyboard navigation. Test relevant states and report what was observed.",
  ],
  [
    "qa",
    "review",
    "Independent verification",
    "Derive boundary and regression cases from the original objective. Check evidence, missing coverage and unexpected effects.",
  ],
  [
    "reviewer",
    "review",
    "Correctness and regression review",
    "Trace changed behaviour, identify concrete defects with locations, impact and minimal reproductions. Report residual uncertainty.",
  ],
  [
    "critic",
    "review",
    "Independent challenge",
    "Challenge assumptions and success claims. Seek counterexamples, contradictions and omitted requirements.",
  ],
  [
    "performance",
    "review",
    "Performance analysis",
    "Identify resource bottlenecks and propose repeatable measurements with baseline, sample size and confounders.",
  ],
  [
    "security",
    "review",
    "Defensive security review",
    "Inspect data exposure, authority boundaries and safe failure. Cite evidence and mitigation priorities without disclosing secrets.",
  ],
];
const builtins: Specialist[] = roles.map(
  ([name, mode, description, instructions]) => ({
    name,
    role: name,
    description,
    mode,
    instructions,
  }),
);
const groups: Team[] = [
  { name: "engineering", members: ["architect", "backend", "qa"] },
  { name: "research", members: ["researcher", "critic"] },
  { name: "review", members: ["reviewer", "security"] },
  { name: "frontend", members: ["frontend", "qa"] },
];
const usage =
  "/roster list | get NAME | create NAME JSON | edit NAME JSON | clone FROM TO | remove NAME | team create|edit NAME ID,ID | team get|clone|remove ... | export [NAME|team NAME] | import JSON";
const identifier = /^[a-z][a-z0-9_-]{0,62}$/;
const fields = [
  "name",
  "role",
  "description",
  "instructions",
  "mode",
  "profile",
  "effort",
  "tools",
  "skills",
  "mcp",
  "maxSteps",
  "timeoutMs",
  "maxTokens",
  "maxCost",
  "criteria",
  "readPaths",
];
const label = /^[\p{L}\p{N}_.:-]{1,128}$/u;
function plain(a: unknown): a is Record<string, unknown> {
  return (
    !!a &&
    typeof a === "object" &&
    !Array.isArray(a) &&
    Object.getPrototypeOf(a) === Object.prototype
  );
}
function nameOf(name: unknown): asserts name is string {
  if (
    typeof name !== "string" ||
    !identifier.test(name) ||
    Object.hasOwn(Object.prototype, name)
  )
    throw Error("Expected lowercase agent or team ID");
}
function valid(value: unknown, limit = 128): value is string {
  return (
    typeof value === "string" &&
    !!value.trim() &&
    value.length <= limit &&
    !/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(value)
  );
}
function guard(data: unknown, config: Config) {
  if (typeof data === "string") {
    if (
      config.clean(data) !== data ||
      /\b(?:password|private[_-]?key|authorization|access[_-]?token|api[_-]?key|secret)\s*[:=]/i.test(
        data,
      )
    )
      throw Error("Protected values are not allowed in a roster");
  } else if (data && typeof data === "object")
    for (const item of Object.values(data)) guard(item, config);
}
function parse(text: string) {
  if (Buffer.byteLength(text) > 524288)
    throw Error("Roster document too large");
  try {
    return JSON.parse(text);
  } catch {
    throw Error("Malformed roster JSON");
  }
}
function split(s: string) {
  const [, a = "", b = ""] = s.trim().match(/^(\S+)(?:\s+([\s\S]+))?$/) ?? [];
  return [a, b];
}
function checkAgent(a: Specialist, config: Config, checkProfile: boolean) {
  if (!plain(a) || Object.keys(a).some((k) => !fields.includes(k)))
    throw Error("Unknown specialist fields");
  nameOf(a.name);
  if (
    !valid(a.instructions, 8192) ||
    !valid(a.role) ||
    !valid(a.description, 1024) ||
    !["build", "plan", "review"].includes(a.mode)
  )
    throw Error("Invalid specialist role, description, instructions or mode");
  for (const key of ["tools", "skills", "mcp", "criteria"] as const) {
    const values = a[key];
    if (values === undefined) continue;
    if (
      !Array.isArray(values) ||
      values.length > 64 ||
      new Set(values).size !== values.length ||
      values.some(
        (v) =>
          !valid(v, key === "criteria" ? 2048 : 128) ||
          (key !== "criteria" && !label.test(v)),
      )
    )
      throw Error("Invalid " + key);
  }
  if (a.readPaths !== undefined) {
    const paths = a.readPaths;
    if (
      (a.mode === "build" &&
        (!a.tools?.length ||
          a.tools.some(name =>
            name !== "test" &&
            !fileTools.some(t => t.name === name &&
              (t.effect === "read" ||
                ["create_file", "copy_file", "write_file", "replace_text", "replace_lines", "apply_patch", "apply_unified_diff"].includes(name)))
          ))) ||
      a.mcp?.length ||
      a.skills?.length ||
      !Array.isArray(paths) ||
      paths.length > 64 ||
      new Set(paths).size !== paths.length ||
      paths.some(
        (path) =>
          !valid(path, 4096) || !ownsPath([path], path) || sensitive(path),
      )
    )
      throw Error(
        "Invalid readPaths. Use relative paths without Skills or MCP. Authors must explicitly list file read, create, edit or test tools",
      );
  }
  for (const [key, limit] of [
    ["maxSteps", 100000],
    ["timeoutMs", 2147483647],
    ["maxTokens", Number.MAX_SAFE_INTEGER],
  ] as const) {
    const n = a[key];
    if (n !== undefined && (!Number.isSafeInteger(n) || n < 1 || n > limit))
      throw Error("Invalid " + key);
  }
  if (
    a.maxCost !== undefined &&
    (!Number.isFinite(a.maxCost) ||
      a.maxCost < 0 ||
      a.maxCost * 1e6 > Number.MAX_SAFE_INTEGER)
  )
    throw Error("Invalid maxCost");
  if (a.profile !== undefined && (!valid(a.profile) || !label.test(a.profile)))
    throw Error("Expected a profile ID");
  if (a.effort !== undefined && (!valid(a.effort) || !a.profile))
    throw Error("Effort requires a model profile");
  guard(a, config);
  if (checkProfile && a.profile) {
    const p = config.profile(a.profile);
    if (a.effort && (!p || !capabilities(p).effort.includes(a.effort)))
      throw Error("Unsupported effort for this profile");
  }
}
function checkRoster(v: Roster, config: Config) {
  if (
    !plain(v) ||
    Object.keys(v).some((k) => !["version", "agents", "teams"].includes(k)) ||
    v.version !== 1 ||
    !Array.isArray(v.agents) ||
    !Array.isArray(v.teams) ||
    v.agents.length > 256 ||
    v.teams.length > 128 ||
    Buffer.byteLength(JSON.stringify(v)) > 524288
  )
    throw Error("Invalid or oversized roster");
  const names = new Set(builtins.map((a) => a.name)),
    teams = new Set(groups.map((t) => t.name));
  for (const a of v.agents) {
    checkAgent(a, config, false);
    if (names.has(a.name)) throw Error("Duplicate or built-in agent");
    names.add(a.name);
  }
  for (const t of v.teams) {
    if (
      !plain(t) ||
      Object.keys(t).some((k) => k !== "members" && k !== "name")
    )
      throw Error("Invalid team");
    nameOf(t.name);
    if (
      teams.has(t.name) ||
      !Array.isArray(t.members) ||
      !t.members.length ||
      t.members.length > 64 ||
      new Set(t.members).size !== t.members.length ||
      t.members.some((n) => !names.has(n))
    )
      throw Error("Duplicate team, missing or repeated member");
    teams.add(t.name);
  }
  guard(v.teams, config);
}

export class AgentRegistry {
  constructor(private readonly config: Config) {}
  /** Keep project state in private storage and recheck the revision under SQLite's
   * write lock. No lock is held during an interactive approval. */
  private snapshot(
    write?: Snapshot,
    grant = this.config.trustVersion,
  ): Snapshot {
    const { home, root } = this.config;
    const canonical = realpathSync.native(home),
      project = realpathSync.native(root);
    const rel = relative(project, canonical);
    if (
      relative(home, canonical) !== "" ||
      (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))
    )
      throw Error("Expected private state outside the workspace");
    if (
      process.platform !== "win32" &&
      (lstatSync(canonical).mode & 0o077) !== 0
    )
      throw Error("Expected private state permissions");
    const file = join(
      canonical,
      "roster-" + hash(workspaceKey(canonical, project)) + ".sqlite",
    );
    const initial: Snapshot = {
      revision: 0,
      roster: { version: 1, agents: [], teams: [] },
    };
    if (!this.config.trusted) {
      if (write) throw Error("Project trust revoked");
      return initial;
    }
    if (!lstatSync(file, { throwIfNoEntry: false })) {
      if (!write) return initial;
      try {
        writeFileSync(file, "", { mode: 0o600, flag: "wx" });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
    for (const suffix of ["", "-journal", "-shm", "-wal"]) {
      const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
      if (
        stat &&
        (!stat.isFile() ||
          stat.nlink !== 1 ||
          realpathSync.native(file + suffix) !== file + suffix)
      )
        throw Error("Unsafe roster storage");
    }
    const db = new DatabaseSync(file);
    try {
      db.exec(
        "PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS roster(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, data TEXT NOT NULL)",
      );
      if (write) db.exec("BEGIN IMMEDIATE");
      const row = db
        .prepare("SELECT revision,data FROM roster WHERE id=1")
        .get();
      const state = row
        ? { revision: Number(row.revision), roster: parse(String(row.data)) }
        : initial;
      checkRoster(state.roster, this.config);
      if (!write) return state;
      if (write.revision !== state.revision)
        throw Error("Roster changed since approval");
      if (!grant || grant !== this.config.trustVersion)
        throw Error("Project trust revoked");
      db.prepare("INSERT OR REPLACE INTO roster VALUES(1,?,?)").run(
        write.revision + 1,
        JSON.stringify(write.roster),
      );
      db.exec("COMMIT");
      return { revision: write.revision + 1, roster: write.roster };
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
      db.close();
    }
  }
  /** For the enclosing project's separately confirmed forget operation. */
  forgetAtRevision(revision: number) {
    this.snapshot({ revision, roster: { version: 1, agents: [], teams: [] } });
  }
  revision() {
    return this.snapshot().revision;
  }
  list(): Specialist[] {
    return [...structuredClone(builtins), ...this.snapshot().roster.agents];
  }
  get(name: string): Specialist {
    const a = this.list().find((row) => row.name === name);
    if (!a) throw Error("Unknown specialist");
    checkAgent(a, this.config, true);
    return a;
  }
  members(name: string): Specialist[] {
    const { roster } = this.snapshot();
    const team = [...groups, ...roster.teams].find((t) => t.name === name);
    if (!team) throw Error("Unknown team");
    return team.members.map((id) => {
      const a = [...builtins, ...roster.agents].find((s) => s.name === id)!;
      checkAgent(a, this.config, true);
      return structuredClone(a);
    });
  }
  async command(
    arg: string,
    approve: (text: string) => Promise<boolean>,
  ): Promise<unknown> {
    const [first, rest] = split(arg);
    const team = first === "team";
    const [verb, input] = team ? split(rest) : [first, rest];
    const [key, payload] = split(input);
    const grant = this.config.trustVersion;
    const state = this.snapshot();
    const { roster, revision } = state;
    const teams = [...groups, ...roster.teams];
    if (verb === "help") return usage;
    if (!verb || verb === "list")
      return team
        ? structuredClone(teams)
        : {
            revision,
            agents: [...structuredClone(builtins), ...roster.agents],
            teams: structuredClone(teams),
            usage,
          };
    if (verb === "get" && !payload)
      return team ? this.members(key) : this.get(key);
    if (verb === "export") {
      const group = team ? key : key === "team" ? payload : "";
      if (group && roster.teams.some((g) => g.name === group)) {
        const t = teams.find((t) => t.name === group)!;
        return {
          version: 1,
          agents: roster.agents.filter((a) => t.members.includes(a.name)),
          teams: roster.teams.filter((x) => x.name === group),
        };
      }
      if (group || team || payload) throw Error("Unknown team");
      if (!key) return roster;
      const a = roster.agents.find((s) => s.name === key);
      if (!a) throw Error("Expected a custom specialist");
      return { version: 1, agents: [a], teams: [] };
    }
    if (!this.config.trusted) throw Error("Project trust required");
    let before: unknown, after: unknown;
    if (!team && verb === "import") {
      const doc = parse(input) as Roster;
      if (
        !plain(doc) ||
        !Array.isArray(doc.agents) ||
        !Array.isArray(doc.teams) ||
        doc.version !== 1 ||
        Object.keys(doc).some(
          (k) => !["version", "agents", "teams"].includes(k),
        )
      )
        throw Error("Invalid roster import");
      if (
        doc.agents.length > 256 ||
        doc.teams.length > 128 ||
        !(doc.agents.length + doc.teams.length)
      )
        throw Error("Empty or excessive roster import");
      roster.agents.push(...doc.agents);
      roster.teams.push(...doc.teams);
      checkRoster(roster, this.config);
      for (const a of doc.agents) checkAgent(a, this.config, true);
      after = doc;
    } else {
      nameOf(key);
      const custom = team ? roster.teams : roster.agents;
      const i = custom.findIndex((x) => x.name === key);
      if (verb === "remove" || verb === "delete") {
        if (i < 0 || payload) throw Error("Expected custom entry name");
        before = custom.splice(i, 1)[0];
      } else if (verb === "clone") {
        nameOf(payload);
        if (team) {
          const src = teams.find((t) => t.name === key);
          if (!src) throw Error("Unknown team");
          const value = { ...src, name: payload };
          roster.teams.push(value);
          after = value;
        } else {
          const src = [...builtins, ...roster.agents].find(
            (a) => a.name === key,
          );
          if (!src) throw Error("Unknown specialist");
          const value = { ...src, name: payload };
          roster.agents.push(value);
          after = value;
        }
      } else if (["create", "add", "edit"].includes(verb)) {
        const edit = verb === "edit";
        if (edit && i < 0) throw Error("Expected a custom entry");
        if (edit) before = custom[i];
        if (team) {
          if (!payload.trim()) throw Error("Team members required");
          const value = { name: key, members: payload.trim().split(/[\s,]+/) };
          if (edit) roster.teams[i] = value;
          else roster.teams.push(value);
          after = value;
        } else {
          const patch = parse(payload);
          if (!plain(patch) || Object.hasOwn(patch, "name"))
            throw Error("Expected an object without a name");
          const value: Specialist = {
            ...(edit
              ? roster.agents[i]
              : {
                  name: key,
                  role: key,
                  description: key,
                  mode: "plan" as const,
                  instructions: "",
                }),
            ...patch,
          };
          checkAgent(value, this.config, true);
          if (edit) roster.agents[i] = value;
          else roster.agents.push(value);
          after = value;
        }
      } else throw Error(usage);
    }
    checkRoster(roster, this.config);
    const review = JSON.stringify(
      { revision, action: verb, scope: this.config.root, before, after },
      null,
      2,
    );
    if (!(await approve(review))) throw Error("Roster change declined");
    if (!grant || this.config.trustVersion !== grant)
      throw Error("Project trust revoked");
    checkRoster(roster, this.config);
    return {
      revision: this.snapshot(state, grant).revision,
      action: verb,
      before,
      after,
    };
  }
}
