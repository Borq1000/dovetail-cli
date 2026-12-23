import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mcp } from "../src/mcp/index.js";
import { ManagedStdio } from "../src/mcp/stdio.js";

const signal = () => AbortSignal.timeout(30000);
const docker = {
  image: "sha256:" + "a".repeat(64),
  command: "/usr/local/bin/node",
  args: ["/app/worker.cjs"],
};
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "dt-stdio55-"));
  const prompts: string[] = [];
  let decision = async () => false;
  const client = new Mcp(home, async (text) => {
    prompts.push(text);
    return decision();
  });
  const editor = new Mcp(home, async () => false);
  t.after(async () => {
    await Promise.all([client.close(), editor.close()]);
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    prompts,
    home,
    send: (text: string) => client.command(text, signal()),
    add: (server: object) =>
      editor.command("add lab " + JSON.stringify(server), signal()),
    duringReview: (callback: () => Promise<boolean>) => {
      decision = callback;
    },
    edit: (server: object) =>
      editor.command("edit lab " + JSON.stringify(server), signal()),
  };
}

test("F061 Docker registration is exclusive, pinned, bounded and has no escape hatches", async (t) => {
  const f = fixture(t);
  for (const server of [
    { docker: null },
    { docker: [] },
    { docker, command: process.execPath },
    { docker, url: "https://example.invalid" },
    { docker, env: ["PATH"] },
    ...[
      { image: "node:24-bookworm" },
      { image: "sha256:abcde" },
      { image: docker.image + "@tag" },
      { image: "registry/name@" + docker.image },
      { command: "node" },
      { command: "C:\\bin\\node.exe" },
      { command: "//host/bin" },
      { command: "/a/../bin" },
      { command: "/bin/node\0" },
      { args: null },
      { args: ["--token", "do-not-store"] },
      { args: ["--wsEndpoint"] },
      { args: ["a\0b"] },
      { args: ["\uD800"] },
      { args: ["x".repeat(4097)] },
      { args: Array(65).fill("a") },
      { args: ["x".repeat(4000), "x".repeat(4000), "x".repeat(4000)] },
      { env: ["PATH"] },
      { network: "host" },
      { mounts: ["/:/host"] },
      { docker: process.execPath },
      { entrypoint: "/bin/sh" },
    ].map((extra) => ({ docker: { ...docker, ...extra } })),
  ])
    await assert.rejects(f.add(server), /Invalid|credentials|Browser/);
  assert.equal(existsSync(join(f.home, "mcp.json")), false);
  assert.deepEqual(f.prompts, []);
});

test("F061 direct Docker transport cannot move options across the image boundary", async () => {
  let checks = 0;
  const channel = new ManagedStdio(
    { docker: { ...docker, image: "--privileged" } },
    () => {
      checks++;
    },
  );
  await assert.rejects(channel.start(), /Invalid MCP Docker server/);
  await channel.close();
  assert.equal(checks, 0);
});

test("F061 passive diagnostics, role check, launch refusal and stale Docker approval require no daemon", async (t) => {
  const f = fixture(t);
  await f.add({ docker, agents: ["author"] });
  await assert.rejects(f.send("connect lab"), /unavailable to this agent/);
  assert.equal(f.prompts.length, 0);
  await f.edit({ docker, agents: ["main"] });
  const [report] = JSON.parse(await f.send("doctor lab"));
  assert.equal(report.status, "disconnected");
  assert.equal(report.probe, "not connected, no RPC");
  assert.equal(report.kind, "stdio");
  assert.equal(report.isolation, "docker");
  assert.equal(report.image, docker.image);
  assert.doesNotMatch(JSON.stringify(report), /worker.cjs/);
  await assert.rejects(f.send("connect lab"), /MCP permission denied/);
  assert.match(f.prompts[0], /Docker.*no network.*no host mounts/);
  assert.ok(f.prompts[0].includes(docker.image));
  assert.ok(f.prompts[0].includes("/app/worker.cjs"));
  f.duringReview(async () => {
    await f.edit({ docker: { ...docker, image: "sha256:" + "b".repeat(64) } });
    return true;
  });
  await assert.rejects(f.send("reconnect lab"), /MCP changed/);
  assert.equal(f.prompts.length, 2);
  assert.equal(await f.send("tools lab"), "[]");
});
