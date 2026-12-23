import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { Mcp } from "../src/mcp/index.js";

test(
  "Chrome DevTools MCP isolated headless profile only",
  { skip: !process.env.DOVETAIL_CHROME_MCP },
  async () => {
    const script = process.env.DOVETAIL_CHROME_MCP!;
    assert(isAbsolute(script));
    const home = mkdtempSync(join(tmpdir(), "dovetail-isolated-"));
    const mcp = new Mcp(home, async () => true);
    const signal = AbortSignal.timeout(30000);
    try {
      const args = [
        script,
        "--headless",
        "--isolated",
        "--no-usage-statistics",
        "--no-performance-crux",
        "--chrome-arg=--disable-background-networking",
      ];
      writeFileSync(
        join(home, "mcp.json"),
        JSON.stringify({
          version: 1,
          servers: { browser: { command: process.execPath, args } },
        }),
      );
      const list = await mcp.command("connect browser", signal);
      assert.match(list, /mcp_browser__list_pages/);
      const pages = await mcp.call(
        { id: "1", name: "mcp_browser__list_pages", arguments: {} },
        signal,
      );
      assert.match(pages, /about:blank/);
    } finally {
      await mcp.close();
      // On Windows a Job descendant may still hold its working directory
      // briefly after the transport has awaited the Job owner's exit.
      rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);
