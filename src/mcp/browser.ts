import type { Tool } from "../core/index.js";
import type { BrowserContext, Locator } from "playwright-core";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function browserTools(prefix: string): Tool[] {
  const viewport = {
    width: { type: "integer", minimum: 240, maximum: 2560 },
    height: { type: "integer", minimum: 240, maximum: 1600 },
  };
  const action = {
    type: "object",
    additionalProperties: false,
    properties: {
      role: { type: "string", enum: ["textbox", "button", "checkbox"] },
      index: { type: "integer", minimum: 0, maximum: 100 },
      text: { type: "string", maxLength: 200 },
    },
    required: ["role", "index"],
  };
  return [
    {
      name: prefix + "inspect",
      description:
        "Open a fresh, unauthenticated Chromium context on the approved local app, measure viewport, overflow, network and error counts. Optional ordered actions use zero-based role indexes. Fill a textbox with synthetic text only. Screenshots remain local.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          ...viewport,
          path: { type: "string", maxLength: 256 },
          actions: { type: "array", maxItems: 10, items: action },
          screenshot: { type: "boolean" },
        },
        required: ["width", "height"],
      },
    },
  ];
}

export function localOrigin(origin: string) {
  const u = new URL(origin);
  if (
    u.origin !== origin ||
    u.protocol !== "http:" ||
    u.hostname !== "127.0.0.1" ||
    !u.port
  )
    throw Error("Browser requires http://127.0.0.1:PORT without path");
  return origin;
}

type Counts = {
  requests: number;
  failed: number;
  blocked: number;
  consoleErrors: number;
  pageErrors: number;
};
type Inspect = {
  width: number;
  height: number;
  path?: string;
  actions?: {
    role: "textbox" | "button" | "checkbox";
    index: number;
    text?: string;
  }[];
  screenshot?: boolean;
};

async function interact(locator: Locator, text?: string) {
  if (text === undefined) return locator.click();
  const safe = await locator.evaluate(
    (element) =>
      element instanceof HTMLTextAreaElement ||
      (element instanceof HTMLInputElement &&
        ["text", "search"].includes(element.type)),
  );
  if (!safe) throw Error("Unsupported form control");
  await locator.fill(text);
}

// The browser sees an isolated synthetic origin. Only our GET relay contacts
// the approved loopback port. No request headers or cookies are forwarded.
async function installRelay(
  context: BrowserContext,
  origin: string,
  counts: Counts,
  guard: () => void,
  signal: AbortSignal,
) {
  let bytes = 0;
  await context.routeWebSocket("**/*", (ws) => {
    counts.blocked++;
    void ws.close();
  });
  await context.route("**/*", async (route) => {
    try {
      guard();
      const request = route.request(),
        url = new URL(request.url());
      if (
        url.origin !== "https://dovetail.invalid" ||
        url.username ||
        url.password ||
        request.method() !== "GET" ||
        url.search ||
        ++counts.requests > 150 ||
        request.url().length > 1024
      )
        throw Error();
      const res = await fetch(origin + url.pathname, {
        signal,
        headers: { accept: "*/*" },
        redirect: "error",
      });
      const mime =
        res.headers.get("content-type") || "application/octet-stream";
      if (!res.ok) counts.failed++;
      const chunks: Buffer[] = [];
      if (res.body)
        for await (const chunk of res.body) {
          guard();
          if ((bytes += chunk.length) > 12 * 1024 * 1024) throw Error();
          chunks.push(Buffer.from(chunk));
        }
      guard();
      await route.fulfill({
        status: res.status,
        body: Buffer.concat(chunks),
        contentType: mime,
        headers: {
          "Content-Security-Policy":
            "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'none'",
          "Referrer-Policy": "no-referrer",
          "X-DNS-Prefetch-Control": "off",
        },
      });
    } catch {
      counts.blocked++;
      await route.abort().catch(() => {});
    }
  });
}

export class BrowserFailure extends Error {}
export class BrowserProbe {
  private image?: { id: string; data: Buffer };
  private stop = new AbortController();
  constructor(
    private origin: string,
    private guard: () => void,
  ) {
    localOrigin(origin);
  }
  close() {
    this.stop.abort();
    this.image = undefined;
  }
  export(home: string, id: string) {
    this.guard();
    if (!this.image || this.image.id !== id)
      throw Error("No current screenshot");
    const path = join(home, "browser-" + this.image.id + ".png");
    writeFileSync(path, this.image.data, { flag: "wx", mode: 0o600 });
    this.image = undefined;
    return path;
  }
  async inspect(data: Inspect, parent: AbortSignal) {
    const signal = AbortSignal.any([
      parent,
      AbortSignal.timeout(30000),
      this.stop.signal,
    ]);
    const check = () => {
      signal.throwIfAborted();
      this.guard();
    };
    const path = data.path ?? "/";
    if (!/^\/(?!\/)[a-zA-Z0-9_./-]*$/.test(path) || path.includes(".."))
      throw Error("Invalid app path");
    const { chromium } = await import("playwright-core").catch(() => {
      throw new BrowserFailure("Install optional playwright-core and Chrome");
    });
    check();
    this.image = undefined;
    const browser = await chromium
      .launch({
        channel: "chrome",
        headless: true,
        chromiumSandbox: true,
        timeout: 20000,
        env: Object.fromEntries(
          [
            "TEMP",
            "TMP",
            "SYSTEMROOT",
            "WINDIR",
            "LOCALAPPDATA",
            "HOME",
            "USERPROFILE",
          ].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])),
        ),
        args: [
          "--disable-background-networking",
          "--disable-sync",
          "--no-first-run",
          "--disable-quic",
          "--disable-extensions",
          "--host-resolver-rules=MAP * ~NOTFOUND",
          "--proxy-server=http://127.0.0.1:0",
          "--proxy-bypass-list=<-loopback>",
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        ],
      })
      .catch(() => {
        throw new BrowserFailure(
          "Chrome unavailable or sandbox startup failed",
        );
      });
    let phase = "context creation";
    const stop = () => void browser.close().catch(() => {});
    signal.addEventListener("abort", stop, { once: true });
    try {
      check();
      const counts: Counts = {
        requests: 0,
        failed: 0,
        blocked: 0,
        consoleErrors: 0,
        pageErrors: 0,
      };
      const context = await browser.newContext({
        viewport: { width: data.width, height: data.height },
        acceptDownloads: false,
        serviceWorkers: "block",
        permissions: [],
      });
      context.setDefaultTimeout(10000);
      await installRelay(context, this.origin, counts, check, signal);
      const page = await context.newPage();
      context.on("page", (p) => {
        counts.blocked++;
        void p.close().catch(() => {});
      });
      page.on("console", (m) => {
        if (m.type() === "error") counts.consoleErrors++;
      });
      page.on("pageerror", () => {
        counts.pageErrors++;
      });
      phase = "local app load";
      const response = await page.goto("https://dovetail.invalid" + path);
      if (!response?.ok()) throw Error();
      phase = "interaction";
      for (const action of data.actions ?? []) {
        check();
        if ((action.role === "textbox") !== (action.text !== undefined))
          throw Error();
        await interact(
          page.getByRole(action.role).nth(action.index),
          action.text,
        );
      }
      phase = "network idle";
      await page.waitForLoadState("networkidle");
      check();
      if (new URL(page.url()).origin !== "https://dovetail.invalid")
        throw Error();
      phase = "viewport measurement";
      const width = await page.evaluate(() => window.innerWidth),
        height = await page.evaluate(() => window.innerHeight);
      if (width !== data.width || height !== data.height) throw Error();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      if (typeof overflow !== "boolean") throw Error();
      const roles = {
        buttons: await page.getByRole("button").count(),
        textboxes: await page.getByRole("textbox").count(),
        checkboxes: await page.getByRole("checkbox").count(),
      };
      if (data.screenshot) {
        phase = "screenshot";
        const png = await page.screenshot({
          type: "png",
          mask: [page.locator("input,textarea,[contenteditable]")],
          timeout: 10000,
        });
        check();
        if (png.length < 12 * 1024 * 1024)
          this.image = { id: randomUUID(), data: png };
      }
      check();
      return JSON.stringify({
        width,
        height,
        overflow,
        ...counts,
        roles,
        actions: data.actions?.length ?? 0,
        screenshotId: this.image?.id,
      });
    } catch {
      this.image = undefined;
      check();
      throw new BrowserFailure(
        "Local browser inspection failed during " + phase + ".",
      );
    } finally {
      signal.removeEventListener("abort", stop);
      await browser.close();
    }
  }
}
