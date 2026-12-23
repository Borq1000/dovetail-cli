// Only the local client can attest that it stopped before tools/call. A
// server error, abandoned response or timeout cannot prove non-execution.
export class McpNotDispatched extends Error {}

// Only raised by the local broker for newer instructions or a project refusal.
// A confirmed result is safe to withhold, but must never trigger a retry.
export class McpSuperseded extends Error {}
export const supersededResult =
  "MCP effect performed. Result withheld due to newer instructions. Do not retry.";

export class OAuthRequired extends Error {
  constructor(readonly refreshFailed = false) {
    super(
      refreshFailed ? "OAuth refresh failed. Use /mcp auth" : "Run /mcp auth",
    );
  }
}
