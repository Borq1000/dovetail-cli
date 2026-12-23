import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  claimArgs,
  claimContainer,
  inspectOwned,
} from "../security/ownership.js";
import { readChecked, redact } from "../security/path.js";
import { localDocker } from "../security/process.js";
import { McpDockerFailure } from "./errors.js";

export type DockerServer = {
  image: string;
  command: string;
  args?: string[];
};

export const dockerLifetimeMs = 600_000;

export function validateDocker(d: DockerServer) {
  if (
    !d ||
    typeof d !== "object" ||
    Array.isArray(d) ||
    !Object.keys(d).every((key) =>
      ["image", "command", "args"].includes(key),
    ) ||
    typeof d.image !== "string" ||
    !/^sha256:[0-9a-f]{64}$/.test(d.image) ||
    typeof d.command !== "string" ||
    d.command.length > 2048 ||
    !d.command.startsWith("/") ||
    !d.command
      .slice(1)
      .split("/")
      .every((part) => /^[a-zA-Z0-9_+-][a-zA-Z0-9._+-]*$/.test(part)) ||
    redact(d.command) !== d.command ||
    (d.args !== undefined &&
      (!Array.isArray(d.args) ||
        d.args.length > 64 ||
        !d.args.every(
          (a) =>
            typeof a === "string" &&
            a.length <= 4096 &&
            !/[\0\r\n\p{Surrogate}]/u.test(a),
        ))) ||
    Buffer.byteLength(JSON.stringify(d)) > 8192
  )
    throw new McpDockerFailure(
      "Invalid MCP Docker server. Use a full sha256 image ID and an absolute Linux command.",
    );
}

// Never pass arbitrary daemon output to the MCP peer or its caller.
async function checked<T>(operation: () => Promise<T>, message: string) {
  try {
    return await operation();
  } catch {
    throw new McpDockerFailure(message);
  }
}

// Create an inert container, verify its receipt, then hand only an attach
// command to ManagedStdio. Killing a CLI process alone cannot stop a container.
export async function prepareDocker(server: DockerServer, check: () => void) {
  // The image occupies a Docker option boundary. Enforce it even for a
  // direct transport caller and retain the same arguments across awaits.
  server = structuredClone(server);
  validateDocker(server);
  check();
  const local = await checked(
    () => localDocker(),
    "MCP Docker requires a running local daemon and system Docker CLI.",
  );
  check();
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-mcp-")));
  const name = "dovetail-mcp-" + randomUUID();
  const owner = { home, root: home, generation: "", session: name };
  // Ignore client-side proxy injection and user credentials. Keep the system
  // CLI and local endpoint resolved by localDocker for the entire lifecycle.
  const prefix = [...local.prefix, "--config", home];
  const control = { ...local, prefix };
  const claim = claimContainer(
    owner,
    randomUUID(),
    prefix,
    server.image,
    name,
    dockerLifetimeMs,
    false,
  );
  const receipt = claimArgs(home, claim);
  const receiptPath = receipt[1]; // --cidfile <path> followed by labels
  const inspect = (action: "status" | "stop") =>
    inspectOwned(owner, claim, control, action, () => {});
  let created = false;
  const cleanup = async () => {
    try {
      if (created || existsSync(receiptPath)) {
        await checked(async () => {
          // Auto-removal may race rm -f, or a busy daemon may time out
          // before the stop. Re-verify the receipt on every attempt.
          for (let attempt = 0; ; attempt++) {
            try {
              await inspect("stop");
              return;
            } catch (error) {
              if (attempt === 2) throw error;
              await delay(250 * (attempt + 1));
            }
          }
        }, "MCP Docker cleanup unverified. Check " + name);
      }
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    }
  };
  try {
    // Docker can accept a flag and issue only a warning when a controller
    // is absent. Do not silently run an unbounded peer on such a daemon.
    await checked(async () => {
      const limits = await local.run([
        ...prefix,
        "info",
        "--format",
        "{{.OSType}} {{.MemoryLimit}} {{.SwapLimit}} {{.PidsLimit}} {{.CPUCfsPeriod}} {{.CPUCfsQuota}}",
      ]);
      if (limits !== "linux true true true true true") throw Error();
    }, "MCP Docker requires a local Linux daemon with memory, swap, PID and CPU limits.");
    check();
    await checked(async () => {
      const [info] = JSON.parse(
        await local.run([...prefix, "image", "inspect", server.image]),
      );
      if (
        info.Id !== server.image ||
        info.Os !== "linux" ||
        !info.Config ||
        Object.keys(info.Config.Volumes ?? {}).length
      )
        throw Error();
    }, "MCP Docker requires the exact local Linux image ID without declared volumes. No pull or host fallback.");
    check();
    // Never abort create mid-receipt on disconnect. The daemon might already
    // have committed it. Recheck before start and clean up even on revocation.
    const cid = await checked(
      () =>
        local.run([
          ...prefix,
          "create",
          "--name",
          name,
          ...receipt,
          "--rm",
          "--pull=never",
          "--interactive",
          "--log-driver=none",
          "--network=none",
          "--ipc=none",
          "--read-only",
          "--user=65534:65534",
          "--cap-drop=ALL",
          "--security-opt=no-new-privileges",
          "--memory=256m",
          "--memory-swap=256m",
          "--cpus=1",
          "--pids-limit=64",
          "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=32m,mode=1777",
          "--workdir=/tmp",
          "--env=HOME=/tmp",
          "--no-healthcheck",
          // Keep a second deadline in the trusted image if the client crashes.
          "--entrypoint=/usr/bin/timeout",
          server.image,
          "--signal=KILL",
          String(dockerLifetimeMs / 1000),
          server.command,
          ...(server.args ?? []),
        ]),
      "MCP Docker create failed. Check daemon, resource limits and container " +
        name,
    );
    created = true;
    await checked(async () => {
      if (
        !/^[0-9a-f]{64}$/.test(cid) ||
        readChecked(receiptPath, 128).toString().trim() !== cid ||
        (await inspect("status")).status !== "created"
      )
        throw Error();
    }, "MCP Docker could not verify the created container.");
    check();
    return {
      command: local.docker,
      args: [...prefix, "start", "--attach", "--interactive", cid],
      cwd: home,
      env: local.env as Record<string, string>,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
