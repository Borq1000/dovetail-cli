// Build one new page from a brief. Never run generated JS on the host or
// install a candidate in the Next application automatically.
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "./offline.mjs";
import { plan } from "./budget.mjs";
import { parseProfiles } from "../dist/src/providers/index.js";
import { sandboxStatus } from "../dist/src/security/index.js";
import { progress } from "./progress.mjs";

const [file, id] = process.argv.slice(2);
const profile = parseProfiles(
  JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")),
).profiles[id];
if (!profile) throw Error("Unknown profile");
const allocation = plan({
  controller: "suite-v2",
  profiles: [profile],
  amount: process.env.EVAL_COST_PER_RUN,
  currency: "USD",
});
const isolation = await sandboxStatus();
if (!isolation.available) throw Error(isolation.reason);
const parent = mkdtempSync(join(tmpdir(), "dt-weekend-"));
const home = join(parent, "home"),
  root = join(parent, "site");
mkdirSync(home, { mode: 0o700 });
mkdirSync(root);
writeFileSync(
  join(home, "profiles.json"),
  JSON.stringify({
    version: 1,
    defaultProfile: id,
    profiles: { [id]: profile },
  }),
);
copyFileSync(
  new URL("./weekend-smoke.mjs", import.meta.url),
  join(root, "weekend.test.mjs"),
);
const env = {
  DOVETAIL_HOME: home,
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const cli = fileURLToPath(new URL("../dist/src/cli.js", import.meta.url));
const safe = {
  ...env,
  ...(profile.apiKeyEnv ? { [profile.apiKeyEnv]: undefined } : {}),
};
for (const args of [
  ["git", "init", "-q", "--template="],
  ["node", cli, "trust", "--root", root],
]) {
  const result = run(args, root, safe);
  if (result.code !== 0) throw Error(result.err);
}
const command = "node --test weekend.test.mjs";
const reservation = allocation.reserve();
const result = run(
  [
    "node",
    cli,
    "exec",
    "--root",
    root,
    "--profile",
    id,
    "--mode",
    "build",
    "--permissions",
    "workspace",
    "--send",
    "workspace",
    "--max-minutes",
    "15",
    "--max-steps",
    "16",
    "--machine-contract",
    "--check",
    "contains:weekend.html=/api/stays",
    "--check",
    command,
    "--json",
    ...allocation.args,
    readFileSync(new URL("./weekend.txt", import.meta.url), "utf8"),
  ],
  root,
  env,
  930000,
);
const events = result.out
  .trim()
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line));
const last = events.at(-1);
if (last?.type !== "run.finished") throw Error("No final event");
const unchanged = readFileSync(join(root, "weekend.test.mjs")).equals(
  readFileSync(new URL("./weekend-smoke.mjs", import.meta.url)),
);
console.log(
  JSON.stringify({
    kind: "page generation, review required",
    root,
    reservation,
    unchanged,
    status: last.data.status,
    code: result.code,
    progress: progress(events, command),
    tools: events
      .filter((e) => e.type === "tool.result")
      .map((e) => [e.data.name, e.data.ok]),
  }),
);
if (!unchanged || result.code !== 0 || last.data.status !== "completed")
  process.exitCode = 1;
