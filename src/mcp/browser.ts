import type { Tool } from "../core/index.js";
import type { BrowserContext, Page } from "playwright-core";
import { fieldId, interact, type BrowserControl } from "./browser-control.js";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { extname, isAbsolute, join } from "node:path";
import { readChecked, safePath, sensitive } from "../security/path.js";
import { workspaceIdentity } from "../security/workspace.js";
import { BrowserDiagnostics } from "./browser-diagnostics.js";

const permissions = ["input", "click", "scripts", "capture", "export"] as const;
export type BrowserPermission = (typeof permissions)[number];
export function browserPermissions(
  value: readonly BrowserPermission[] = permissions,
) {
  if (
    !Array.isArray(value) ||
    value.some((p) => !permissions.includes(p)) ||
    value.length !== new Set(value).size ||
    (value.includes("export") && !value.includes("capture"))
  )
    throw Error("Invalid browser permissions");
  return new Set<BrowserPermission>(value);
}

export function browserTools(
  prefix: string,
  permissions?: BrowserPermission[],
  scoped = false,
): Tool[] {
  const allowed = browserPermissions(permissions);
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
  const action = (roles: string[], input: boolean) => ({
    type: "object",
    additionalProperties: false,
    properties: {
      role: { type: "string", enum: roles },
      index: { type: "integer", minimum: 0, maximum: 100 },
      ...(scoped
        ? {
            field: { type: "string", pattern: fieldId.source },
          }
        : {}),
      ...(input ? { text: { type: "string", maxLength: 200 } } : {}),
    },
    required: [
      "role",
      "index",
      ...(scoped ? ["field"] : []),
      ...(input ? ["text"] : []),
    ],
  });
  return [
    {
      name: prefix + "inspect",
      description:
        "Open the approved local app in a fresh Chromium context. Measure viewport and overflow on the selected tab. Report bounded network and error events across tabs (step 0 = initial load, then 1-based action index). Use op=open or navigate with an app path, op=reload, op=select or close with tab index 0..3. Tabs are discarded after inspection." +
        (allowed.has("scripts")
          ? " Page scripts enabled."
          : " Page scripts disabled.") +
        (allowed.has("input")
          ? " Fill a zero-based textbox with synthetic text only."
          : "") +
        (allowed.has("click") ? " Click by zero-based role index." : "") +
        (scoped
          ? " Exact approved plans only. Use native controls with their unique DOM id as field. No form submission."
          : "") +
        (allowed.has("capture") ? " Screenshots remain local." : ""),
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
                ...(allowed.has("input") ? [action(["textbox"], true)] : []),
                ...(allowed.has("click")
                  ? [action(["button", "checkbox"], false)]
                  : []),
                op(["open", "navigate"], { path }),
                op(["reload"]),
                op(["select", "close"], {
                  tab: { type: "integer", minimum: 0, maximum: 3 },
                }),
              ],
            },
          },
          ...(allowed.has("capture")
            ? { screenshot: { type: "boolean" } }
            : {}),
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
type Inspect = {
  width: number;
  height: number;
  path?: string;
  actions?: (
    | BrowserControl
    | { op: "open" | "navigate"; path: string }
    | { op: "select" | "close"; tab: number }
    | { op: "reload" }
  )[];
  screenshot?: boolean;
};

const slots = [0, 1, 2, 3];
// Reject impossible actions before even the first GET. A local app can have
// side effects on navigation, so late rejection of a malformed plan is unsafe.
function validatePlan(
  data: Inspect,
  source: BrowserSource,
  allowed: ReadonlySet<BrowserPermission>,
  scoped: boolean,
) {
  const tabs = new Set([0]);
  const pathAllowed = (path: string) =>
    validPath(path) &&
    (typeof source === "string" ||
      source.files.includes(path === "/" ? "index.html" : path.slice(1)));
  const invalid = () =>
    new BrowserFailure("Invalid browser action sequence or app path");
  if (!pathAllowed(data.path ?? "/")) throw invalid();
  if (data.screenshot && !allowed.has("capture")) throw invalid();
  for (const a of data.actions ?? []) {
    if ("role" in a) {
      if (scoped && (!a.field || !fieldId.test(a.field))) throw invalid();
      if (!allowed.has(a.role === "textbox" ? "input" : "click"))
        throw invalid();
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
// The browser sees an isolated synthetic origin. Only our GET relay contacts
// the approved loopback port. No request headers or cookies are forwarded.
async function installRelay(
  context: BrowserContext,
  origin: Source,
  pages: Map<number, Page>,
  diagnostics: BrowserDiagnostics,
  guard: () => void,
  signal: AbortSignal,
  navigation?: WeakMap<Page, string>,
) {
  let bytes = 0;
  await context.routeWebSocket("**/*", (ws) => {
    diagnostics.record(undefined, {
      kind: "blocked",
      resource: "websocket",
      reason: "policy",
    });
    void ws.close().catch(() => {});
  });
  await context.route("**/*", async (route) => {
    const request = route.request();
    const resource = request.resourceType();
    let position;
    let failure:
      "network" | "policy" | "redirect" | "limit" | "missing" | "delivery" =
      "policy";
    try {
      guard();
      const owner = request.frame().page();
      position = diagnostics.position(owner);
      const url = new URL(request.url());
      if (
        ![...pages.values()].includes(owner) ||
        url.origin !== "https://dovetail.invalid" ||
        url.username ||
        url.password ||
        request.method() !== "GET" ||
        url.search ||
        !validPath(url.pathname) ||
        request.url().length > 1024
      )
        throw Error();
      if (navigation && request.isNavigationRequest()) {
        if (
          request.frame() !== owner.mainFrame() ||
          navigation.get(owner) !== request.url()
        )
          throw Error();
        navigation.delete(owner);
      }
      failure = "limit";
      if (diagnostics.requests >= 150) throw Error();
      diagnostics.requests++;
      const path = url.pathname === "/" ? "/index.html" : url.pathname;
      failure = typeof origin === "string" ? "network" : "missing";
      const res =
        typeof origin === "string"
          ? await fetch(origin + url.pathname, {
              signal,
              headers: { accept: "*/*" },
              redirect: "manual",
            })
          : origin.has(path)
            ? new Response(new Uint8Array(origin.get(path)!), {
                headers: { "content-type": contentType(path)! },
              })
            : undefined;
      if (!res) throw Error();
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        failure = "redirect";
        await res.body?.cancel();
        throw Error();
      }
      const mime =
        res.headers.get("content-type") || "application/octet-stream";
      const chunks: Buffer[] = [];
      if (res.body)
        for await (const chunk of res.body) {
          guard();
          if ((bytes += chunk.length) > quota) {
            failure = "limit";
            throw Error();
          }
          chunks.push(Buffer.from(chunk));
        }
      guard();
      failure = "delivery";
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
      diagnostics.record(position, {
        kind: "http",
        resource,
        status: res.status,
      });
    } catch {
      diagnostics.record(
        position,
        failure === "network"
          ? { kind: "network", resource }
          : { kind: "blocked", resource, reason: failure },
      );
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
  private readonly permissions: ReadonlySet<BrowserPermission>;
  private image?: { id: string; name: string; data: Buffer };
  private readonly homeIdentity?: string;
  private stop = new AbortController();
  constructor(
    private origin: BrowserSource,
    private guard: () => void,
    private root?: string,
    home?: string,
    permissions?: BrowserPermission[],
    private scoped = false,
  ) {
    this.permissions = browserPermissions(permissions);
    this.origin = structuredClone(browserSource(origin));
    if (home !== undefined) this.homeIdentity = screenshotHome(home);
  }
  close() {
    this.stop.abort();
    this.image = undefined;
  }
  private currentImage(id: string) {
    this.guard();
    if (!this.permissions.has("export"))
      throw new BrowserFailure("Screenshot export disabled");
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
          "Local browser inspection timed out during " +
            phase +
            ". Check local app state before retrying.",
        );
      }
      signal.throwIfAborted();
      current?.();
      this.guard();
    };
    const path = data.path ?? "/";
    validatePlan(data, this.origin, this.permissions, this.scoped);
    check();
    this.image = undefined;
    const source = snapshot(this.origin, this.root, check);
    const browser = await launchIsolatedChrome(check);
    phase = "context creation";
    const stop = () => void browser.close().catch(() => {});
    signal.addEventListener("abort", stop, { once: true });
    try {
      check();
      const diagnostics = new BrowserDiagnostics();
      const context = await browser.newContext({
        viewport: { width: data.width, height: data.height },
        acceptDownloads: false,
        javaScriptEnabled: this.permissions.has("scripts"),
        serviceWorkers: "block",
        permissions: [],
      });
      context.setDefaultTimeout(10000);
      const pages = new Map<number, Page>();
      // Grant exactly one document load for each planned navigation. A page
      // script must not move the next action to a sibling document.
      const navigation = this.scoped ? new WeakMap<Page, string>() : undefined;
      const documents = new WeakMap<Page, string>();
      await installRelay(
        context,
        source,
        pages,
        diagnostics,
        check,
        signal,
        navigation,
      );
      let step = 0;
      const checkPage = (page: Page) => {
        check();
        if (
          new URL(page.url()).origin !== "https://dovetail.invalid" ||
          (this.scoped && documents.get(page) !== page.url())
        )
          throw Error();
      };
      const navigate = async (page: Page, path?: string) => {
        check();
        if (path === undefined) checkPage(page);
        else if (!validPath(path)) throw Error("Invalid app path");
        const url =
          path === undefined ? page.url() : "https://dovetail.invalid" + path;
        navigation?.set(page, url);
        documents.set(page, url);
        const response = await (path === undefined
          ? page.reload()
          : page.goto(url));
        navigation?.delete(page);
        if (!response?.ok()) throw Error("App did not load");
        checkPage(page);
      };
      const open = async (path: string) => {
        const slot = slots.find((k) => !pages.has(k));
        if (slot === undefined) throw Error("Too many tabs");
        const page = await context.newPage();
        diagnostics.watch(page, slot, step);
        pages.set(slot, page);
        await navigate(page, path);
        return page;
      };
      phase = "local app load";
      let page = await open(path);
      phase = "interaction";
      for (const action of data.actions ?? []) {
        check();
        step++;
        if (!("op" in action) || ["navigate", "reload"].includes(action.op))
          diagnostics.action(page, step);
        if ("role" in action) {
          if ((action.role === "textbox") !== (action.text !== undefined))
            throw Error();
          checkPage(page);
          await interact(page, action, () => checkPage(page));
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
        } else await navigate(page);
        checkPage(page);
      }
      phase = "network idle";
      await page.waitForLoadState("networkidle");
      checkPage(page);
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
        checkPage(page);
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
        checkPage(page);
        if (png.length > quota) throw Error();
        const id = randomUUID();
        this.image = { id, name: "browser-" + id + ".png", data: png };
      }
      checkPage(page);
      return JSON.stringify({
        width,
        height,
        overflow,
        ...diagnostics.report(),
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
        throw new BrowserFailure(
          "Local browser shutdown failed after " +
            phase +
            ". Check the isolated browser before retrying.",
        );
      }
    }
  }
}
