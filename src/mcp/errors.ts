// Only the local client can attest that it stopped before tools/call. A
// server error, abandoned response or timeout cannot prove non-execution.
export class McpNotDispatched extends Error {}

export class OAuthRequired extends Error {
  constructor(readonly refreshFailed = false) {
    super(
      refreshFailed ? "OAuth refresh failed. Use /mcp auth" : "Run /mcp auth",
    );
  }
}
