import { randomUUID } from "node:crypto";
import type { Browser, Page } from "playwright-core";
import type { Tool } from "../core/index.js";
import {
  BrowserFailure,
  launchIsolatedChrome,
  localOrigin,
} from "./browser.js";

type Approve = (question: string) => Promise<boolean>;
const lifetimeMs = 10 * 60_000;

export function profileTool(id: string): Tool {
  return {
    name: "mcp_" + id + "__measure",
    description:
      "Request one operator-approved count of buttons, textboxes and checkboxes in the current disposable test tab. Each count is capped at 100. Read-only. No navigation or login actions.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  };
}

// Separate from BrowserProbe by design. A profile has no navigate, interact,
// evaluate, screenshot, export or attach entry point.
export class BrowserProfile {
  readonly tab = randomUUID().slice(0, 8);
  private launch?: Promise<Browser>;
  private closed?: Promise<void>;
  private watch?: NodeJS.Timeout;
  private deadline = Infinity;
  private wallDeadline = Infinity;
  private page?: Page;
  private revision = 0;
  private busy = false;
  private readonly lifetime = new AbortController();

  constructor(
    private origin: string,
    private guard: () => void,
    private detach: () => void,
    private approve: Approve,
  ) {
    localOrigin(origin);
  }

  close() {
    if (!this.closed) {
      this.detach();
      this.lifetime.abort();
      clearInterval(this.watch);
      this.closed = this.launch
        ? this.launch.then(
            (browser) =>
              browser.close().catch(() => {
                throw new BrowserFailure(
                  "Test tab access revoked. Confirm the Chrome window closed.",
                );
              }),
            () => {},
          )
        : Promise.resolve();
    }
    return this.closed;
  }

  private stop = () => void this.close().catch(() => {});

  // An operator may never answer. Drop the pending decision immediately on
  // abort, expiry or disconnect. A late answer cannot revive a closed tab.
  async confirm(question: string, signal: AbortSignal) {
    const active = AbortSignal.any([signal, this.lifetime.signal]);
    const failure = new BrowserFailure("Test tab confirmation cancelled");
    if (active.aborted) throw failure;
    let cancel!: () => void;
    const interrupted = new Promise<never>((_, reject) => {
      cancel = () => reject(failure);
      active.addEventListener("abort", cancel, { once: true });
    });
    try {
      return await Promise.race([interrupted, this.approve(question)]);
    } finally {
      active.removeEventListener("abort", cancel);
    }
  }

  get expired() {
    // Monotonic time resists clock rollback. Wall time also covers systems
    // whose monotonic clock stops while the computer is asleep.
    return (
      performance.now() >= this.deadline || Date.now() >= this.wallDeadline
    );
  }

  private check() {
    if (this.closed || this.expired)
      throw new BrowserFailure("Test tab closed or expired");
    this.guard();
  }

  private allowed(address: string) {
    const url = URL.parse(address);
    return (
      url?.protocol === "http:" &&
      url.origin === this.origin &&
      !url.username &&
      !url.password
    );
  }

  async open(signal: AbortSignal) {
    signal.throwIfAborted();
    this.deadline = performance.now() + lifetimeMs;
    this.wallDeadline = Date.now() + lifetimeMs;
    this.check();
    // Playwright's own protocol debug stream may contain headers and bodies.
    if (process.env.DEBUG || process.env.PWDEBUG || process.env.PWDEBUGIMPL)
      throw new BrowserFailure(
        "Disable debugging before opening a test profile",
      );
    signal.addEventListener("abort", this.stop, { once: true });
    this.watch = setInterval(() => {
      try {
        this.check();
      } catch {
        this.stop();
      }
    }, 1000).unref();
    try {
      this.launch = launchIsolatedChrome(() => this.check(), this.origin);
      const browser = await this.launch;
      this.check();
      browser.once("disconnected", this.stop);
      const context = await browser.newContext({
        acceptDownloads: false,
        permissions: [],
        serviceWorkers: "block",
        viewport: null,
      });
      this.check();
      const page = await context.newPage();
      this.page = page;
      context.on("page", (extra) => {
        if (extra !== page) void extra.close().catch(this.stop);
      });
      page.once("close", this.stop);
      page.once("crash", this.stop);
      page.on("framenavigated", (frame) => {
        if (frame !== page.mainFrame()) return;
        this.revision++;
        if (!this.allowed(frame.url())) this.stop();
      });
      await context.routeWebSocket("**/*", (ws) => {
        void ws.close().catch(() => {});
      });
      await context.route("**/*", async (route) => {
        try {
          this.check();
          const req = route.request();
          if (
            req.frame() === page.mainFrame() &&
            this.allowed(req.url()) &&
            ["GET", "HEAD", "POST"].includes(req.method())
          ) {
            // Chrome owns the login state and HTTP exchange. Never extract
            // cookies, headers or post data, even to construct a relay.
            await route.continue();
            return;
          }
        } catch {
          this.stop();
        }
        await route.abort().catch(() => {});
      });
      this.check();
      const response = await page.goto(this.origin + "/", {
        waitUntil: "commit",
        timeout: 15000,
      });
      this.check();
      if (!response?.ok() || !this.allowed(page.url())) throw Error();
    } catch (e) {
      if (e instanceof BrowserFailure) throw e;
      throw new BrowserFailure("Could not open the isolated local test tab");
    } finally {
      signal.removeEventListener("abort", this.stop);
    }
  }

  async measure(signal: AbortSignal, current: () => void) {
    const page = this.page;
    if (this.busy || !page) throw new BrowserFailure("Test tab unavailable");
    this.busy = true;
    const version = this.revision;
    const check = () => {
      signal.throwIfAborted();
      current();
      this.check();
      if (
        page.isClosed() ||
        version !== this.revision ||
        !this.allowed(page.url())
      )
        throw new BrowserFailure("Test tab changed");
    };
    const target = "Test tab " + this.tab + " at " + this.origin;
    signal.addEventListener("abort", this.stop, { once: true });
    try {
      check();
      if (
        !(await this.confirm(
          target +
            ". Count buttons, textboxes and checkboxes once on the current page?",
          signal,
        ))
      )
        throw new BrowserFailure("Test measurement denied");
      check();
      const count = async (role: "button" | "textbox" | "checkbox") => {
        check();
        const n = await page.getByRole(role).count();
        if (!Number.isSafeInteger(n) || n < 0) throw Error();
        return Math.min(100, n);
      };
      const timeout = setTimeout(this.stop, 10000);
      let result: string;
      try {
        await page.waitForLoadState("domcontentloaded", { timeout: 10000 });
        result = JSON.stringify({
          buttons: await count("button"),
          textboxes: await count("textbox"),
          checkboxes: await count("checkbox"),
        });
      } finally {
        clearTimeout(timeout);
      }
      check();
      if (
        !(await this.confirm(
          target +
            ". Release only these counts to the model and local history once?\n" +
            result,
          signal,
        ))
      )
        throw new BrowserFailure("Test measurement withheld");
      check();
      return result;
    } catch (e) {
      if (e instanceof BrowserFailure) throw e;
      throw new BrowserFailure("Test measurement cancelled or failed");
    } finally {
      this.busy = false;
      signal.removeEventListener("abort", this.stop);
    }
  }
}
