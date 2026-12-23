import type { Page } from "playwright-core";

type Position = { tab: number; step: number };
type Event =
  | { kind: "http"; resource: string; status: number }
  | { kind: "network"; resource: string }
  | {
      kind: "blocked";
      resource: string;
      reason: "policy" | "redirect" | "limit" | "missing" | "delivery";
    }
  | { kind: "console"; level: "warning" | "error" }
  | { kind: "exception"; error: string };

// Each string derived from the browser must match a literal in the list.
// In particular, scripts can set Error.name to arbitrary page content.
const resources = [
  "document",
  "stylesheet",
  "image",
  "media",
  "font",
  "script",
  "xhr",
  "fetch",
  "eventsource",
  "manifest",
  "websocket",
  "popup",
];
const errors = [
  "Error",
  "TypeError",
  "ReferenceError",
  "RangeError",
  "SyntaxError",
  "EvalError",
  "URIError",
  "AggregateError",
];

export class BrowserDiagnostics {
  private readonly positions = new WeakMap<Page, Position>();
  private readonly events: (Event & Partial<Position>)[] = [];
  private omittedEvents = 0;
  requests = 0;
  private failed = 0;
  private blocked = 0;
  private consoleErrors = 0;
  private pageErrors = 0;

  watch(page: Page, tab: number, step: number) {
    this.positions.set(page, { tab, step });
    page.on("popup", (p) => {
      this.record(this.position(page), {
        kind: "blocked",
        resource: "popup",
        reason: "policy",
      });
      void p.close().catch(() => {});
    });
    page.on("console", (message) => {
      const level = message.type();
      if (level === "error" || level === "warning")
        this.record(this.position(page), { kind: "console", level });
    });
    page.on("pageerror", (e) => {
      this.record(this.position(page), {
        kind: "exception",
        error: errors.includes(e.name) ? e.name : "Other",
      });
    });
  }

  // Snapshot at request start. Completion may arrive after another action
  // or after the tab slot has been reused by a different page.
  position(page: Page) {
    return this.positions.get(page);
  }
  action(page: Page, step: number) {
    this.positions.set(page, { tab: this.position(page)!.tab, step });
  }
  record(position: Position | undefined, event: Event) {
    if (event.kind === "blocked") this.blocked++;
    if (
      event.kind === "network" ||
      (event.kind === "http" && event.status >= 400)
    )
      this.failed++;
    if (event.kind === "console" && event.level === "error")
      this.consoleErrors++;
    if (event.kind === "exception") this.pageErrors++;
    if (this.events.length >= 64) {
      this.omittedEvents++;
      return;
    }
    if ("resource" in event && !resources.includes(event.resource))
      event.resource = "other";
    this.events.push({ ...position, ...event });
  }
  report() {
    return {
      requests: this.requests,
      failed: this.failed,
      blocked: this.blocked,
      consoleErrors: this.consoleErrors,
      pageErrors: this.pageErrors,
      events: this.events,
      omittedEvents: this.omittedEvents,
    };
  }
}
