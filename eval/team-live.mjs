import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { Config } from "../dist/src/config.js";
import { parseProfiles } from "../dist/src/providers/index.js";
import { sandboxStatus } from "../dist/src/security/index.js";
import { workspace } from "./offline.mjs";
import { plan } from "./budget.mjs";

const [file, id, amount] = process.argv.slice(2);
if (!process.stdin.isTTY || !process.stdout.isTTY)
  throw Error("Interactive terminal required");
if (!file || !id || !amount || process.env.EVAL_ALLOW_PAID !== "yes")
  throw Error("Explicit paid run required: profiles.json profile maxUSD");
const p = parseProfiles(JSON.parse(fs.readFileSync(file, "utf8"))).profiles[id];
const grant = plan({
  controller: "team",
  profiles: [p],
  amount,
  currency: "USD",
});
if (
  grant.local ||
  p.protocol !== "responses" ||
  !p.apiKeyEnv ||
  !(await sandboxStatus()).available
)
  throw Error("Requires OpenAI Responses and isolated Docker");
const spec = fs
  .readFileSync(new URL("./dispatch.txt", import.meta.url), "utf8")
  .replace(/^\uFEFF/, "");
const { parent, dir: root } = workspace({ files: { "SPEC.md": spec } });
const git = (...args) =>
  execFileSync(
    "git",
    ["-c", "core.hooksPath=disabled", "-c", "core.autocrlf=false", ...args],
    {
      cwd: root,
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    },
  );
git("init", "-q", "--template=");
git("add", "SPEC.md");
git(
  "-c",
  "user.name=Eval",
  "-c",
  "user.email=eval@example.invalid",
  "commit",
  "-qm",
  "Brief",
);
const home = join(parent, "state");
fs.mkdirSync(home, { mode: 0o700 });
const config = new Config(home, root);
config.save(id, p);
config.trust(true);
const reservation = grant.reserve();
fs.writeFileSync(
  join(parent, "reservation.json"),
  JSON.stringify(reservation),
  { flag: "wx", mode: 0o600 },
);
console.log("Workspace", root, "• reservation", reservation.id);
console.log(
  "Use /team team, then ask Dovetail to build SPEC.md. Inspect all prompts and exit after one task.",
);
const child = spawnSync(
  process.execPath,
  [
    fileURLToPath(new URL("../dist/src/cli.js", import.meta.url)),
    "--profile",
    id,
    "--mode",
    "build",
    "--permissions",
    "workspace",
    "--plain",
    ...grant.args,
  ],
  {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      DOVETAIL_HOME: home,
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  },
);
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
