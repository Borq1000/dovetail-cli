import { stripVTControlCharacters } from "node:util";
import type { ModelEvent, ModelRequest } from "./types.js";

// Requests are never decorated with telemetry. The built-in adapters also mark
// otherwise invisible service frames, including a role-only SSE event.
const clocks = new WeakMap<ModelRequest, RequestClock>();
export function observeFrame(request: ModelRequest) {
  clocks.get(request)?.frame();
}
export class RequestClock {
  private readonly started: number;
  private firstMs?: number;
  private firstTextMs?: number;
  private lastTextMs?: number;
  private tool = false;
  constructor(
    request: ModelRequest,
    private readonly now = () => performance.now(),
  ) {
    this.started = now();
    clocks.set(request, this);
  }
  frame() {
    this.firstMs ??= this.now() - this.started;
  }
  event(event: ModelEvent) {
    if (event.type === "cancelled" || event.type === "error") return;
    this.frame();
    if (event.type === "tool.delta" || event.type === "tool.complete")
      this.tool = true;
    if (
      event.type === "text.delta" &&
      /[^\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(
        stripVTControlCharacters(event.text),
      )
    ) {
      this.lastTextMs = this.now() - this.started;
      this.firstTextMs ??= this.lastTextMs;
    }
  }
  report() {
    return {
      durationMs: this.now() - this.started,
      firstMs: this.firstMs,
      firstTextMs: this.firstTextMs,
      lastTextMs: this.lastTextMs,
      ...(this.tool ? { toolOutput: true } : {}),
    };
  }
}
