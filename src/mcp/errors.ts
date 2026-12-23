// Only the local client can attest that it stopped before tools/call. A
// server error, abandoned response or timeout cannot prove non-execution.
export class McpNotDispatched extends Error {}

// Only local descriptions may reach the console. Docker errors can contain
// the complete command, daemon diagnostics, environment and image metadata.
export class McpDockerFailure extends Error {}

// Keep diagnostics local. A response body, MIME parameter or schema error
// can include credentials or untrusted instructions.
export class McpResponseFormat extends Error {
  constructor(kind: "Content-Type" | "JSON-RPC" | "method result") {
    super("Unsupported MCP response (" + kind + ").");
  }
  recovery(id: string, pending = false) {
    return (
      this.message +
      (pending
        ? " Reconcile the effect with the server and record it via /continue. Do not retry."
        : "") +
      " Check the server's HTTP format and protocol, then /mcp reconnect " +
      id
    );
  }
}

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
