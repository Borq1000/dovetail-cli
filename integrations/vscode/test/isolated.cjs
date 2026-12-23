const assert = require("node:assert/strict");
const { spawnSync, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");
const code = process.env.VSCODE_EXE;
assert(
  code && path.isAbsolute(code) && fs.existsSync(code),
  "Set VSCODE_EXE to the trusted Code executable",
);
const base = fs.realpathSync.native(
  fs.mkdtempSync(path.join(tmpdir(), "dt-vscode-host-")),
);
const ext = path.resolve(__dirname, "..");
const root = path.join(base, "project"),
  home = path.join(base, "state"),
  app = path.join(base, "profile"),
  marker = path.join(base, "result.json");
try {
  for (const d of [root, home, path.join(app, "User")])
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(app, "User", "settings.json"),
    JSON.stringify({
      "telemetry.telemetryLevel": "off",
      "update.mode": "none",
      "extensions.autoCheckUpdates": false,
      "workbench.startupEditor": "none",
    }),
  );
  fs.writeFileSync(path.join(root, "example.ts"), "const value = 5;\n");
  const node = fs.realpathSync.native(process.execPath);
  const env = {
    DOVETAIL_HOME: home,
    DOVETAIL_TEST_MARKER: marker,
    DOVETAIL_VSCODE_NODE: node,
    DOVETAIL_VSCODE_PROFILE: "demo",
  };
  for (const k of [
    "PATH",
    "SystemRoot",
    "USERPROFILE",
    "HOME",
    "TMP",
    "TEMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "APPDATA",
    "LOCALAPPDATA",
    "PATHEXT",
    "ProgramFiles",
    "ComSpec",
  ])
    if (process.env[k]) env[k] = process.env[k];
  execFileSync(
    node,
    [
      path.join(ext, "node_modules/dovetail-code/dist/src/cli.js"),
      "trust",
      "--root",
      root,
    ],
    { cwd: base, env, windowsHide: true },
  );
  const result = spawnSync(
    code,
    [
      "--user-data-dir=" + app,
      "--extensions-dir=" + path.join(base, "plugins"),
      "--disable-extensions",
      "--disable-telemetry",
      "--skip-welcome",
      "--skip-release-notes",
      "--extensionDevelopmentPath=" + ext,
      "--extensionTestsPath=" + path.join(__dirname, "host.cjs"),
      root,
    ],
    { cwd: base, env, windowsHide: true, timeout: 90000, encoding: "utf8" },
  );
  assert.ok(
    result.status === 0 && fs.existsSync(marker),
    JSON.stringify([
      result.status,
      result.error?.message,
      result.stdout?.slice(-650),
      result.stderr?.slice(-350),
    ]),
  );
  console.log(fs.readFileSync(marker, "utf8"));
} finally {
  if (
    fs.realpathSync.native(base) === base &&
    path.basename(base).startsWith("dt-vscode-host-")
  )
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
