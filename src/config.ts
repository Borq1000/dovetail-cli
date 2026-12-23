import { ownsPath } from "./runtime/board.js";
import { sensitive } from "./security/path.js";
import { scopedFiles, type CustomWorker } from "./security/delegation.js";
import { workspaceIdentity, legacyOwner } from "./security/workspace.js";
import { ProjectDenials } from "./security/denials.js";
import type { FileRules } from "./security/file-rules.js";
import type { GitPolicy } from "./tools/git-operations.js";
import fs from "node:fs";
import { Ajv } from "ajv";
import { createPrivateStateDir } from "./security/acl.js";
import { join, resolve, dirname, relative, isAbsolute, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  parseProfiles,
  type Profiles,
  type Profile,
} from "./providers/index.js";
import { redact } from "./security/index.js";
import type { ProcessRules } from "./security/process-rules.js";
// Bind grants to one edition of the settings file. Replacing it with
// identical rules must not resurrect approvals from the previous edition.
function settingsVersion(home: string, settings: unknown) {
  const file = fs.statSync(join(home, "settings.json"), {
    bigint: true,
    throwIfNoEntry: false,
  });
  return hash(
    JSON.stringify([
      settings,
      file?.ino.toString(),
      file?.ctimeNs.toString(),
      file?.mtimeNs.toString(),
    ]),
  );
}
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export function fail(message: string, code = 2): never {
  throw Object.assign(new Error(message), { code });
}
export function rootOf(path?: string) {
  if (process.platform === "win32" && /^[\\/]{2}/.test(path || ""))
    fail("UNC paths are not supported");
  let root = fs.realpathSync.native(resolve(path || "."));
  if (!fs.statSync(root).isDirectory()) fail("Expected directory");
  if (path) return root;
  for (let dir = root; ; dir = dirname(dir)) {
    if (fs.existsSync(join(dir, ".git"))) return dir;
    if (dir === dirname(dir)) return root;
  }
}
export function atomic(file: string, data: unknown) {
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  fs.renameSync(tmp, file);
}
export function read<T>(path: string, def: T): T {
  return fs.existsSync(path)
    ? JSON.parse(fs.readFileSync(path, "utf8").replace(/^\uFEFF/, ""))
    : def;
}
export function stateDir(root: string, temporary: boolean) {
  const base =
    process.env.DOVETAIL_HOME ||
    join(
      process.platform === "win32"
        ? process.env.LOCALAPPDATA || homedir()
        : process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
      "Dovetail",
    );
  const path = temporary
    ? join(tmpdir(), "dovetail-" + randomUUID())
    : resolve(base);
  let ancestor = path;
  while (!fs.existsSync(ancestor) && ancestor !== dirname(ancestor))
    ancestor = dirname(ancestor);
  const target = resolve(
    fs.realpathSync.native(ancestor),
    relative(ancestor, path),
  );
  for (const rel of [relative(root, target), relative(target, root)])
    if (!(rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)))
      fail("Separate workspace and DOVETAIL_HOME");
  if (!fs.existsSync(target)) {
    fs.mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    // A racing creator has not proved ownership or directory permissions.
    // Propagate collisions even for a persistent home.
    createPrivateStateDir(target);
  } else if (temporary) fail("Temporary directory collision");
  if (fs.realpathSync.native(path) !== target) fail("State directory changed");
  const real = fs.realpathSync.native(path),
    rel = relative(root, real);
  if (process.platform !== "win32") {
    const state = fs.lstatSync(real);
    if (
      !state.isDirectory() ||
      state.uid !== process.getuid?.() ||
      (state.mode & 0o077) !== 0
    )
      fail("Use a private state directory owned by this user with mode 0700");
  }
  if (!(rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)))
    fail("DOVETAIL_HOME must be outside workspace");
  process.env.DOVETAIL_HOME = real;
  return real;
}
const validateSettings = new Ajv({ ownProperties: true }).compile(
  JSON.parse(
    fs.readFileSync(
      new URL("../../schemas/settings.json", import.meta.url),
      "utf8",
    ),
  ),
);
export class Config {
  profiles: Profiles | undefined;
  // Keep the last disk snapshot separate from the staged /connect profile
  // and from profiles inherited into an ephemeral home.
  private persisted?: Profiles;
  path: string;
  trustFile: string;
  private openedIdentity: string;
  private readonly initialFilePolicy: string;
  private readonly initialGitPolicy: string;
  settings: {
    gitOperations?: Partial<Record<"main" | "worker", GitPolicy>>;
    fileRules?: FileRules;
    bindings?: Record<string, string>;
    customWorkers?: CustomWorker[];
    custom?: Record<string, "allow" | "deny" | "ask">;
    lang?: "ru" | "en";
    processRules?: ProcessRules;
  };
  constructor(
    public home: string,
    public root: string,
    public credentialHome: string = home,
  ) {
    this.openedIdentity = workspaceIdentity(root);
    this.path = join(home, "profiles.json");
    this.trustFile = join(home, "trust-" + hash(root) + ".json");
    this.settings = read(join(home, "settings.json"), {});
    if (!validateSettings(this.settings))
      fail(
        "Invalid settings.json at " +
          (validateSettings.errors?.[0]?.instancePath || "/"),
      );
    this.initialSettingsVersion = settingsVersion(this.home, this.settings);
    this.initialFilePolicy = JSON.stringify([
      this.settings.fileRules,
      this.settings.custom,
    ]);
    this.initialGitPolicy = JSON.stringify(this.settings.gitOperations ?? null);
    if (fs.existsSync(this.path)) {
      this.profiles = parseProfiles(read(this.path, null));
      this.persisted = structuredClone(this.profiles);
    }
  }
  private parent?: Config;
  private projectDenials?: ProjectDenials;
  get denials(): ProjectDenials {
    const issuer = this.lease?.issuer ?? this.parent;
    if (issuer) return issuer.denials;
    return this.projectDenials ??= new ProjectDenials(this.home, this.openedIdentity);
  }
  // A worker's checkout is a copy. Neither publishing into the original
  // checkout nor selecting a Git executable from it is authorized.
  get gitBoundaries(): string[] {
    const issuer = this.lease?.issuer ?? this.parent;
    return [
      this.root,
      this.home,
      this.credentialHome,
      ...(issuer?.gitBoundaries ?? []),
    ];
  }
  gitIssuedBy(config: Config) {
    return this.lease?.issuer === config;
  }
  get gitParentRoots(): string[] {
    const issuer = this.lease?.issuer;
    return issuer ? [issuer.root, ...issuer.gitParentRoots] : [];
  }
  // Authority comes from the original user's settings, never the temporary
  // checkout. Changing policy on disk invalidates outstanding registrations.
  gitPolicy(worker = false): GitPolicy | undefined {
    if (this.lease) return this.lease.issuer.gitPolicy(true);
    if (this.parent) return this.parent.gitPolicy(worker);
    const policy = this.settings.gitOperations;
    if (!policy) return;
    try {
      const disk = read<Config["settings"]>(
        join(this.home, "settings.json"),
        {},
      );
      if (
        settingsVersion(this.home, disk) !== this.initialSettingsVersion ||
        JSON.stringify(disk.gitOperations) !== this.initialGitPolicy ||
        JSON.stringify(policy) !== this.initialGitPolicy ||
        JSON.stringify([this.settings.fileRules, this.settings.custom]) !==
          this.initialFilePolicy
      )
        return;
      return policy[worker ? "worker" : "main"];
    } catch {
      return;
    }
  }
  get inheritedHome() {
    return this.parent?.home;
  }
  get delegated() {
    return !!this.lease;
  }
  private readonly initialSettingsVersion: string;
  private processRevoked = false;
  get processVersion(): string {
    const issuer = this.lease?.issuer ?? this.parent;
    return issuer ? issuer.processVersion : this.initialSettingsVersion;
  }
  get directGitReserved(): boolean {
    const issuer = this.lease?.issuer ?? this.parent;
    return issuer
      ? issuer.directGitReserved
      : Object.hasOwn(this.settings, "gitOperations");
  }
  // Only the issuer's settings can authorize a launch. Once a change is
  // observed, fail closed for this Config even if the old file is restored.
  get processRules(): ProcessRules {
    const issuer = this.lease?.issuer ?? this.parent;
    if (issuer) return issuer.processRules;
    if (this.processRevoked) return [];
    try {
      const disk = read<Config["settings"]>(
        join(this.home, "settings.json"),
        {},
      );
      if (
        settingsVersion(this.home, disk) === this.initialSettingsVersion &&
        JSON.stringify(this.settings.processRules) ===
          JSON.stringify(disk.processRules)
      )
        return this.settings.processRules;
    } catch {
      // Missing authority is a denial, never a request to run on the host.
    }
    this.processRevoked = true;
    return [];
  }
  private fileRevoked = false;
  get customWorkers(): readonly CustomWorker[] {
    if (this.delegated || this.settings.custom?.read !== "allow" ||
        !this.settings.customWorkers?.length) return [];
    try {
      const disk = read<Config["settings"]>(join(this.home, "settings.json"), {});
      if (settingsVersion(this.home, disk) === this.initialSettingsVersion &&
          isDeepStrictEqual(this.settings, disk))
        return disk.customWorkers ?? [];
    } catch { /* Missing or unreadable policy cannot grant delegation. */ }
    return [];
  }
  // A changed settings file invalidates writes until the user reloads it.
  // A delegated checkout must never select policy from its private home.
  get fileRules(): FileRules {
    const issuer = this.lease?.issuer ?? this.parent;
    if (issuer) return this.lease?.writeScope
      ? scopedFiles(issuer.fileRules, this.lease.writeScope)
      : issuer.fileRules;
    if (this.fileRevoked) return [];
    try {
      const disk = read<Config["settings"]>(
        join(this.home, "settings.json"),
        {},
      );
      if (
        validateSettings(disk) &&
        settingsVersion(this.home, disk) === this.initialSettingsVersion &&
        isDeepStrictEqual(this.settings.fileRules, disk.fileRules)
      )
        return disk.fileRules;
    } catch {
      // An unreadable policy must never become an unrestricted grant.
    }
    this.fileRevoked = true;
    return [];
  }
  inheritConfiguration(parent: Config) {
    // A private copy of a worker must keep its role and the original
    // revocable grant. Inheriting settings alone would make it a main agent.
    if (parent.delegated && !this.lease) parent.bindChild(this);
    this.parent = parent;
    this.profiles = parent.profiles;
    this.settings = parent.settings;
    this.credentialHome = parent.credentialHome;
  }
  private lease?: { issuer: Config; granted: string; identity: string; writeScope?: string[] };
  bindChild(child: Config, writeScope?: readonly string[]): void {
    const granted = this.trustVersion;
    if (!granted || child === this || child.lease)
      fail("Invalid or revoked parent grant", 3);
    for (
      let ancestor: Config | undefined = this;
      ancestor;
      ancestor = ancestor.lease?.issuer
    )
      if (ancestor === child) fail("Cyclic delegation", 3);
    if (writeScope?.some(path => !ownsPath([path],path) || sensitive(path)))
      fail("Invalid delegated path", 3);
    child.lease = { issuer: this, granted, identity: child.identity(), writeScope: writeScope && [...writeScope] };
  }
  private identity() {
    return workspaceIdentity(this.root);
  }
  get trustVersion(): string {
    try {
      if (this.identity() !== this.openedIdentity) return "";
    } catch {
      return "";
    }
    if (this.lease)
      return this.lease.issuer.trustVersion === this.lease.granted &&
        this.identity() === this.lease.identity
        ? this.lease.granted
        : "";
    if (this.parent && !fs.existsSync(this.trustFile))
      return this.parent.trustVersion;
    const record = read<unknown>(this.trustFile, "");
    if (!record) return "";
    const identity = this.openedIdentity;
    // Legacy files used the file-system identity without a generation.
    if (record === identity) return identity;
    if (
      !record ||
      typeof record !== "object" ||
      !("identity" in record) ||
      record.identity !== identity ||
      !("generation" in record) ||
      typeof record.generation !== "string"
    )
      return "";
    return record.generation;
  }
  get trusted(): boolean {
    return Boolean(this.trustVersion);
  }
  trust(on: boolean) {
    if (this.lease) {
      if (on) fail("Cannot extend delegated trust", 3);
      this.lease.granted = "";
      return;
    }
    if (this.identity() !== this.openedIdentity)
      fail("Project identity changed. Reopen this workspace.", 3);
    const original = legacyOwner(read<unknown>(this.trustFile, null));
    atomic(
      this.trustFile,
      on
        ? {
            identity: this.openedIdentity,
            generation: randomUUID(),
            legacyOwner: original,
          }
        : { legacyOwner: original },
    );
  }
  profile(id: string) {
    if (id === "demo") return undefined;
    if (!this.profiles || !Object.hasOwn(this.profiles.profiles, id))
      fail("Unknown profile " + id + " • /connect");
    return this.profiles.profiles[id];
  }
  save(id: string, p: Profile, activate = true) {
    if (id === "demo" || !/^[\w.-]+$/.test(id)) fail("Invalid profile name");
    // Atomic rename alone can still lose a different CLI's edits. Serialize
    // cooperating writers and compare the selected profile before merging.
    const lock = new DatabaseSync(this.path + ".sqlite");
    try {
      lock.exec("PRAGMA busy_timeout=3000; BEGIN IMMEDIATE");
      const disk = fs.existsSync(this.path)
        ? parseProfiles(read(this.path, null))
        : undefined;
      if (
        (this.persisted && !disk) ||
        !isDeepStrictEqual(disk?.profiles[id], this.persisted?.profiles[id])
      )
        fail("Profile changed in another process. Reopen before editing.");
      const current = disk ?? this.parent?.profiles;
      const next = parseProfiles({
        version: 1,
        defaultProfile: activate ? id : current?.defaultProfile || id,
        profiles: { ...current?.profiles, [id]: p },
      });
      atomic(this.path, next);
      this.persisted = JSON.parse(JSON.stringify(next));
      this.profiles = next;
    } finally {
      lock.close();
    }
  }
  clean(text: string) {
    for (const p of Object.values(this.profiles?.profiles || {})) {
      const key = p.apiKeyEnv && process.env[p.apiKeyEnv];
      if (key) text = text.replaceAll(key, "[secret]");
    }
    return redact(text).replace(
      /\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
      "",
    );
  }
}
