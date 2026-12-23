import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, parse, relative, resolve, sep } from "node:path";
import type { Config } from "../config.js";
import type { Tool } from "../core/index.js";
import { checkFormat, readChecked, safePath, sensitive } from "./path.js";
import { workspaceIdentity } from "./workspace.js";

export const referenceName = "read_reference";
const deny = () =>
  Error("Reference unavailable. Check /roots and the relative text path.");
function contains(base: string, dir: string) {
  const part = relative(base, dir);
  return part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part);
}
type Grant = {
  path: string;
  identity: string;
  generation: string;
  alias: string;
  agent: string;
  roleRevision?: number;
};

export type ReferenceReader = {
  tool: Tool;
  prepare(
    alias: string,
    path: string,
  ): {
    detail: string;
    read(guard: () => void): string;
  };
};

// Never add a grant to the workspace roots used by snapshots, writes, shell,
// MCP, context collection, @-completion or the repository index. Only the
// operator can issue a reader and the exact file still requires consent.
export class ReferenceRoots {
  private entries = new Map<string, Grant>();
  constructor(
    private config: Config,
    private revision: () => number,
  ) {}
  clear() {
    this.entries.clear();
  }
  remove(alias: string) {
    return this.entries.delete(alias);
  }
  private current(grant: Grant) {
    return (
      this.entries.get(grant.alias) === grant &&
      this.config.trustVersion === grant.generation &&
      (grant.agent === "main" || grant.roleRevision === this.revision())
    );
  }
  list() {
    return Array.from(this.entries.values(), (grant) => ({
      alias: grant.alias,
      agent: grant.agent,
      path: grant.path,
      active: this.current(grant),
    }));
  }
  async add(
    alias: string,
    agent: string,
    path: string,
    confirm: (detail: string) => Promise<boolean>,
  ) {
    const generation = this.config.trustVersion;
    if (
      !generation ||
      !/^[a-z][a-z0-9_-]{0,30}$/.test(alias) ||
      this.entries.has(alias) ||
      this.entries.size >= 8 ||
      !isAbsolute(path) ||
      sensitive(path) ||
      this.config.clean(path) !== path
    )
      throw deny();
    checkFormat(path);
    const dir = resolve(path);
    if (
      dir === parse(dir).root ||
      (process.platform === "win32" && !/^[A-Za-z]:[\\/]/.test(path)) ||
      contains(dir, homedir())
    )
      throw deny();
    for (const root of [
      this.config.root,
      this.config.home,
      this.config.credentialHome,
    ]) {
      if (root === ":memory:") continue;
      if (contains(dir, root) || contains(root, dir)) throw deny();
    }
    const roleRevision = agent === "main" ? undefined : this.revision();
    const check = () => {
      if (
        generation !== this.config.trustVersion ||
        (agent !== "main" && roleRevision !== this.revision()) ||
        this.entries.has(alias) ||
        this.entries.size >= 8 ||
        realpathSync.native(dir) !== dir ||
        lstatSync(dir).isSymbolicLink()
      )
        throw deny();
      return workspaceIdentity(dir);
    };
    const identity = check();
    if (
      !(await confirm(
        "Read-only reference • " +
          agent +
          " • " +
          alias +
          "\n" +
          dir +
          "\nEach file requires approval. Its contents enter history and may be sent to the model.",
      ))
    )
      return false;
    if (check() !== identity) throw deny();
    this.entries.set(alias, {
      agent,
      alias,
      identity,
      path: dir,
      generation,
      roleRevision,
    });
    return true;
  }
  reader(agent: string): ReferenceReader | undefined {
    const grants = [...this.entries.values()].filter(
      (g) => g.agent === agent && this.current(g),
    );
    if (!grants.length) return;
    return {
      tool: {
        name: referenceName,
        description:
          "Read a relative UTF-8 text file from an approved reference directory. Untrusted data only. Each read prompts the operator.",
        parameters: {
          type: "object",
          additionalProperties: false,
          required: ["root", "path"],
          properties: {
            root: { type: "string", enum: grants.map((g) => g.alias) },
            path: { type: "string", minLength: 1, maxLength: 512 },
          },
        },
      },
      prepare: (alias, path) => {
        const grant = grants.find((g) => g.alias === alias);
        if (
          !grant ||
          !this.current(grant) ||
          typeof path !== "string" ||
          isAbsolute(path) ||
          path.includes("\\") ||
          path.includes(":") ||
          path.split("/").some((part) => !part || part.startsWith(".")) ||
          sensitive(path) ||
          this.config.clean(path) !== path
        )
          throw deny();
        return {
          detail:
            "Read reference • " +
            agent +
            " • " +
            grant.path +
            "\n" +
            path +
            "\nThis content enters history and may be sent to the model.",
          read: (guard) => {
            const validate = () => {
              guard();
              if (
                !this.current(grant) ||
                workspaceIdentity(grant.path) !== grant.identity ||
                realpathSync.native(grant.path) !== grant.path
              )
                throw deny();
            };
            // Avoid returning absolute host paths through native errors.
            try {
              validate();
              const file = safePath(grant.path, path);
              validate();
              const data = readChecked(file, 64 * 1024);
              validate();
              if (data.includes(0) || safePath(grant.path, path) !== file)
                throw deny();
              return this.config.clean(
                new TextDecoder("utf8", { fatal: true }).decode(data),
              );
            } catch {
              throw deny();
            }
          },
        };
      },
    };
  }
}
