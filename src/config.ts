import fs from "node:fs";
import { Ajv } from "ajv";
import { createPrivateStateDir } from "./security/acl.js";
import { join, resolve, dirname, relative, isAbsolute, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import {
  parseProfiles,
  type Profiles,
  type Profile,
} from "./providers/index.js";
import { redact } from "./security/index.js";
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
  path: string;
  trustFile: string;
  settings: {
    bindings?: Record<string, string>;
    custom?: Record<string, "allow" | "deny" | "ask">;
    lang?: "ru" | "en";
  };
  constructor(
    public home: string,
    public root: string,
    public credentialHome: string = home,
  ) {
    this.path = join(home, "profiles.json");
    this.trustFile = join(home, "trust-" + hash(root) + ".json");
    this.settings = read(join(home, "settings.json"), {});
    if (!validateSettings(this.settings))
      fail(
        "Invalid settings.json at " +
          (validateSettings.errors?.[0]?.instancePath || "/"),
      );
    if (fs.existsSync(this.path))
      this.profiles = parseProfiles(read(this.path, null));
  }
  private parent?: Config;
  inheritConfiguration(parent: Config) {
    this.parent = parent;
    this.profiles = parent.profiles;
    this.settings = parent.settings;
    this.credentialHome = parent.credentialHome;
  }
  get trusted(): boolean {
    if (this.parent && !fs.existsSync(this.trustFile))
      return this.parent.trusted;
    const stat = fs.statSync(this.root, { bigint: true });
    return (
      read(this.trustFile, "") ===
      hash([this.root, stat.dev, stat.ino, stat.birthtimeNs].join("|"))
    );
  }
  trust(on: boolean) {
    const stat = fs.statSync(this.root, { bigint: true });
    atomic(
      this.trustFile,
      on
        ? hash([this.root, stat.dev, stat.ino, stat.birthtimeNs].join("|"))
        : "",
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
    const next = parseProfiles({
      version: 1,
      defaultProfile: activate ? id : this.profiles?.defaultProfile || id,
      profiles: { ...this.profiles?.profiles, [id]: p },
    });
    atomic(this.path, next);
    this.profiles = next;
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
