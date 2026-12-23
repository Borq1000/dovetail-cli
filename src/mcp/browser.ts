import type { Tool } from "../core/index.js";
import type { BrowserContext, Locator, Page } from "playwright-core";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { extname, isAbsolute, join } from "node:path";
import { readChecked, safePath, sensitive } from "../security/path.js";
import { workspaceIdentity } from "../security/workspace.js";

export function browserTools(prefix: string): Tool[] {
  const viewport = {
    width: { type: "integer", minimum: 240, maximum: 2560 },
    height: { type: "integer", minimum: 240, maximum: 1600 },
  };
  const path = {
    type: "string",
    maxLength: 256,
    pattern: "^/(?!/)[A-Za-z0-9_./-]*$",
  };
  const op = (names: string[], extras: Record<string, unknown> = {}) => ({
    type: "object",
    additionalProperties: false,
    properties: { op: { type: "string", enum: names }, ...extras },
    required: ["op", ...Object.keys(extras)],
  });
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
        "Open a fresh, unauthenticated Chromium context on the approved local app, measure viewport, overflow, network and error counts. Optional ordered actions use zero-based role indexes. Fill a textbox with synthetic text only. Use op=open or navigate with an app path, op=reload, op=select or close with tab index 0..3. Tabs are discarded after inspection. Only the selected tab is measured. Screenshots remain local.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          ...viewport,
          path,
          actions: {
            type: "array",
            maxItems: 10,
            items: {
              anyOf: [
                action,
                op(["open", "navigate"], { path }),
                op(["reload"]),
                op(["select", "close"], {
                  tab: { type: "integer", minimum: 0, maximum: 3 },
                }),
              ],
            },
          },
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
    !u.port ||
    Number(u.port) === 0
  )
    throw Error("Browser requires http://127.0.0.1:PORT without path");
  return origin;
}

export type BrowserSource = string | { files: string[] };
const mime = new Map([
  ["html", "text/html; charset=utf-8"],
  ["css", "text/css; charset=utf-8"],
  ["js", "text/javascript; charset=utf-8"],
  ["mjs", "text/javascript; charset=utf-8"],
  ["json", "application/json"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["webp", "image/webp"],
  ["gif", "image/gif"],
  ["woff2", "font/woff2"],
]);
const contentType = (path: string) =>
  mime.get(extname(path).slice(1).toLowerCase());
const validPath = (path: string) =>
  path.length <= 512 &&
  /^\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-]?[A-Za-z0-9_.-]*$/.test(
    path,
  ) &&
  !path.includes("/.") &&
  !path.includes("..") &&
  !sensitive(path);
export function browserSource(value: BrowserSource) {
  if (typeof value === "string") return localOrigin(value);
  if (
    !value ||
    Object.keys(value).length !== 1 ||
    !Array.isArray(value.files) ||
    !value.files.length ||
    value.files.length > 64 ||
    new Set(value.files).size !== value.files.length ||
    !value.files.every(
      (path) =>
        typeof path === "string" &&
        validPath("/" + path) &&
        !!contentType(path),
    )
  )
    throw Error("Invalid static browser file list");
  return value;
}
const quota = 12 * 1024 * 1024;
type Source = string | Map<string, Buffer>;
function snapshot(
  source: BrowserSource,
  root: string | undefined,
  guard: () => void,
): Source {
  if (typeof source === "string") return source;
  if (!root || !isAbsolute(root)) throw Error("Missing browser workspace");
  const files = new Map<string, Buffer>();
  let remaining = quota;
  for (const path of source.files) {
    guard();
    try {
      const data = readChecked(safePath(root, path), remaining);
      remaining -= data.length;
      files.set("/" + path, data);
    } catch {
      throw new BrowserFailure(
        "Cannot read static preview file in approved scope",
      );
    }
  }
  return files;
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
  actions?: (
    | {
        role: "textbox" | "button" | "checkbox";
        index: number;
        text?: string;
      }
    | { op: "open" | "navigate"; path: string }
    | { op: "select" | "close"; tab: number }
    | { op: "reload" }
  )[];
  screenshot?: boolean;
};

const slots = [0, 1, 2, 3];
// Reject impossible actions before even the first GET. A local app can have
// side effects on navigation, so late rejection of a malformed plan is unsafe.
function validatePlan(data: Inspect, source: BrowserSource) {
  const tabs = new Set([0]);
  const pathAllowed = (path: string) =>
    validPath(path) &&
    (typeof source === "string" ||
      source.files.includes(path === "/" ? "index.html" : path.slice(1)));
  const invalid = () =>
    new BrowserFailure("Invalid browser action sequence or app path");
  if (!pathAllowed(data.path ?? "/")) throw invalid();
  for (const a of data.actions ?? []) {
    if ("role" in a) {
      if ((a.role === "textbox") !== (a.text !== undefined)) throw invalid();
    } else if ("path" in a) {
      if (!pathAllowed(a.path)) throw invalid();
      if (a.op === "open") {
        const free = slots.find((i) => !tabs.has(i));
        if (free === undefined) throw invalid();
        tabs.add(free);
      }
    } else if ("tab" in a) {
      if (!tabs.has(a.tab)) throw invalid();
      if (a.op === "close") {
        if (tabs.size === 1) throw invalid();
        tabs.delete(a.tab);
      }
    }
  }
}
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
  origin: Source,
  pages: Map<number, Page>,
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
        ![...pages.values()].includes(request.frame().page()) ||
        url.origin !== "https://dovetail.invalid" ||
        url.username ||
        url.password ||
        request.method() !== "GET" ||
        url.search ||
        !validPath(url.pathname) ||
        ++counts.requests > 150 ||
        request.url().length > 1024
      )
        throw Error();
      const path = url.pathname === "/" ? "/index.html" : url.pathname;
      const res =
        typeof origin === "string"
          ? await fetch(origin + url.pathname, {
              signal,
              headers: { accept: "*/*" },
              redirect: "error",
            })
          : origin.has(path)
            ? new Response(new Uint8Array(origin.get(path)!), {
                headers: { "content-type": contentType(path)! },
              })
            : undefined;
      if (!res) throw Error();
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
            "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; worker-src 'none'; object-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'none'",
          "X-Content-Type-Options": "nosniff",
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

export async function launchIsolatedChrome(check: () => void, app?: string) {
  const { chromium } = await import("playwright-core").catch(() => {
    throw new BrowserFailure("Install optional playwright-core and Chrome");
  });
  check();
  // Playwright routing skips redirect hops. Deny even implicit loopback
  // bypass, then allow one canonical scheme/address/port in profile mode.
  const network =
    app === undefined
      ? [
          "--host-resolver-rules=MAP * ~NOTFOUND",
          "--proxy-server=http://127.0.0.1:0",
          "--proxy-bypass-list=<-loopback>",
        ]
      : [
          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
          "--proxy-server=http://dovetail.invalid:1",
          "--proxy-bypass-list=<-loopback>;" + localOrigin(app),
        ];
  return chromium
    .launch({
      channel: "chrome",
      headless: app === undefined,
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
          ...(app
            ? ["DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"]
            : []),
        ].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])),
      ),
      args: [
        "--disable-background-networking",
        "--disable-sync",
        "--no-first-run",
        "--disable-quic",
        "--disable-extensions",
        ...network,
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      ],
    })
    .catch(() => {
      throw new BrowserFailure("Chrome unavailable or sandbox startup failed");
    });
}

const screenshotFields = [
  "input",
  "textarea",
  "select",
  "[contenteditable]",
  ...["textbox", "searchbox", "combobox", "listbox", "spinbutton"].map(
    (role) => `[role~="${role}" i]`,
  ),
].join(",");

function screenshotHome(home: string) {
  if (!isAbsolute(home)) throw Error("Expected absolute screenshot directory");
  return workspaceIdentity(safePath(home, "."));
}

export class BrowserProbe {
  private image?: { id: string; name: string; data: Buffer };
  private readonly homeIdentity?: string;
  private stop = new AbortController();
  constructor(
    private origin: BrowserSource,
    private guard: () => void,
    private root?: string,
    home?: string,
  ) {
    this.origin = structuredClone(browserSource(origin));
    if (home !== undefined) this.homeIdentity = screenshotHome(home);
  }
  close() {
    this.stop.abort();
    this.image = undefined;
  }
  private currentImage(id: string) {
    this.guard();
    if (!this.image || this.image.id !== id)
      throw Error("No current screenshot");
    return this.image;
  }
  screenshotName(id: string) {
    return this.currentImage(id).name;
  }
  export(home: string, id: string) {
    const image = this.currentImage(id);
    const path = join(home, image.name);
    const identity = screenshotHome(home);
    if (this.homeIdentity !== undefined && this.homeIdentity !== identity)
      throw Error("Screenshot directory changed. Reconnect the browser.");
    writeFileSync(path, image.data, { flag: "wx", mode: 0o600 });
    this.image = undefined;
    return path;
  }
  private busy = false;
  async inspect(data: Inspect, parent: AbortSignal, current?: () => void) {
    if (this.busy)
      throw new BrowserFailure("Another browser inspection is in progress");
    this.busy = true;
    try {
      return await this.measure(data, parent, current);
    } finally {
      this.busy = false;
    }
  }
  private async measure(
    data: Inspect,
    parent: AbortSignal,
    current?: () => void,
  ) {
    const deadline = AbortSignal.timeout(30000);
    const signal = AbortSignal.any([parent, deadline, this.stop.signal]);
    let phase = "browser startup";
    const check = () => {
      if (deadline.aborted && signal.reason === deadline.reason) {
        throw new BrowserFailure(
          "Local browser inspection timed out during " + phase +
          ". Check local app state before retrying.",
        );
      }
      signal.throwIfAborted();
      current?.();
      this.guard();
    };
    const path = data.path ?? "/";
    validatePlan(data, this.origin);
    check();
    this.image = undefined;
    const source = snapshot(this.origin, this.root, check);
    const browser = await launchIsolatedChrome(check);
    phase = "context creation";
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
      const pages = new Map<number, Page>();
      await installRelay(context, source, pages, counts, check, signal);
      function watch(page: Page) {
        page.on("popup", (p) => {
          counts.blocked++;
          void p.close().catch(() => {});
        });
        page.on("console", (m) => {
          if (m.type() === "error") counts.consoleErrors++;
        });
        page.on("pageerror", () => {
          counts.pageErrors++;
        });
      }
      const navigate = async (page: Page, path: string) => {
        check();
        if (!validPath(path)) throw Error("Invalid app path");
        const response = await page.goto("https://dovetail.invalid" + path);
        if (!response?.ok()) throw Error("App did not load");
      };
      const open = async (path: string) => {
        const slot = slots.find((k) => !pages.has(k));
        if (slot === undefined) throw Error("Too many tabs");
        const page = await context.newPage();
        watch(page);
        pages.set(slot, page);
        await navigate(page, path);
        return page;
      };
      phase = "local app load";
      let page = await open(path);
      phase = "interaction";
      for (const action of data.actions ?? []) {
        check();
        if ("role" in action) {
          if ((action.role === "textbox") !== (action.text !== undefined))
            throw Error();
          await interact(
            page.getByRole(action.role).nth(action.index),
            action.text,
          );
        } else if ("path" in action) {
          if (action.op === "open") page = await open(action.path);
          else await navigate(page, action.path);
        } else if ("tab" in action) {
          const selected = pages.get(action.tab);
          if (!selected || selected.isClosed()) throw Error();
          if (action.op === "select") {
            page = selected;
          } else {
            if (pages.size === 1) throw Error();
            pages.delete(action.tab);
            await selected.close();
            if (page === selected) page = pages.values().next().value!;
          }
          await page.bringToFront();
        } else if (!(await page.reload())?.ok()) throw Error();
        if (new URL(page.url()).origin !== "https://dovetail.invalid")
          throw Error();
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
          animations: "disabled",
          // Hide overflowing text and controls painted above the mask overlay.
          style: `${screenshotFields} { opacity: 0 !important }`,
          mask: [page.locator(screenshotFields)],
          maskColor: "#ff00ff",
          timeout: 10000,
        });
        check();
        if (png.length > quota) throw Error();
        const id = randomUUID();
        this.image = { id, name: "browser-" + id + ".png", data: png };
      }
      check();
      return JSON.stringify({
        width,
        height,
        overflow,
        ...counts,
        roles,
        tabs: [...pages].map(([index, p]) => ({ index, selected: p === page })),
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
      try {
        await browser.close();
      } catch {
        this.image = undefined;
        throw new BrowserFailure("Local browser shutdown failed after " + phase + ". Check the isolated browser before retrying.");
      }
    }
  }
}
