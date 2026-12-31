import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { atomic, hash, read } from "../config.js";
import type {
  OAuthTokens,
  OAuthMetadata,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { boundedStream, oauthFetch } from "./http.js";
import { OAuthRequired } from "./errors.js";

export type OAuth = { issuer: string; clientId: string; scopes: string[] };
type Grant = {
  id: string;
  binding: string;
  expiresAt: number;
  tokens: OAuthTokens;
  revoke?: string;
};
export type Notify = (url: URL) => Promise<void> | void;

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("MCP OAuth validation failed");
}
export function validateOAuth(o: OAuth) {
  check(
    o &&
      typeof o === "object" &&
      Object.keys(o).every((k) => ["issuer", "clientId", "scopes"].includes(k)),
  );
  check(
    typeof o.issuer === "string" &&
      typeof o.clientId === "string" &&
      /^[!-~]{1,2048}$/.test(o.clientId),
  );
  const u = new URL(o.issuer);
  check(
    !u.search &&
      !u.hash &&
      !u.username &&
      !u.password &&
      (u.protocol === "https:" ||
        (u.protocol === "http:" && u.hostname === "127.0.0.1")),
  );
  check(
    Array.isArray(o.scopes) &&
      o.scopes.length > 0 &&
      o.scopes.length <= 32 &&
      o.scopes.every(
        (s) => typeof s === "string" && /^[a-zA-Z0-9._:/-]{1,128}$/.test(s),
      ),
  );
}

class GrantStorageError extends Error {
  constructor() {
    super(
      "Cannot use Windows OAuth grant. Check state directory and file permissions, DPAPI and /doctor.",
    );
  }
}

// Use the principal allowlist from the Windows state diagnostic. Also require a
// user ACE inheritable by new files and inspect existing grants independently.
// Never repair a pre-existing directory or print account or path information.
const checkAcl = [
  '$ErrorActionPreference = "Stop"',
  "$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  '$allowed = @($user,"S-1-5-18","S-1-5-32-544")',
  "function Assert-GrantAcl($item) {",
  '  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "link" }',
  "  $acl = $item.GetAccessControl()",
  "  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)",
  '  if (!$raw.DiscretionaryAcl -or $allowed -notcontains $raw.Owner.Value) { throw "owner or DACL" }',
  "  $inherits = $false",
  "  foreach ($ace in $raw.DiscretionaryAcl) {",
  "    if ($ace.AceType -eq [Security.AccessControl.AceType]::AccessDenied) { continue }",
  '    if ($ace.AceType -ne [Security.AccessControl.AceType]::AccessAllowed -or $allowed -notcontains $ace.SecurityIdentifier.Value) { throw "unexpected ACE" }',
  "    if ($ace.SecurityIdentifier.Value -eq $user -and ($ace.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ObjectInherit)) { $inherits = $true }",
  "  }",
  '  if ($item -is [IO.DirectoryInfo] -and !$inherits) { throw "no file inheritance" }',
  "}",
  "$grant = [IO.FileInfo]::new($env:DOVETAIL_GRANT)",
  "Assert-GrantAcl $grant.Directory",
  "if ($grant.Exists) { Assert-GrantAcl $grant }",
].join("\n");

const local = /^[a-z]:\\[^<>:"|?*\x00-\x1f]+$/i;

// NTFS records DACL changes in ChangeTime, including when ciphertext is unchanged.
export function grantStorage(file: string) {
  check(local.test(file));
  const home = dirname(file);
  const dir = lstatSync(home, { bigint: true });
  check(dir.isDirectory() && relative(realpathSync.native(home), home) === "");
  const record = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (record)
    check(
      record.isFile() && record.nlink === 1n && record.size <= 128n * 1024n,
    );
  return {
    present: !!record,
    version: [dir.dev, dir.ino, dir.ctimeNs, record?.ino, record?.ctimeNs].join(
      "/",
    ),
  };
}

// Check the ACL before consent and again in the DPAPI process. Secrets cross
// this boundary only through stdin/stdout. Non-Windows grants stay in memory.
export function protect(
  file: string,
  mode: "check" | "Protect" | "Unprotect",
  input = "",
) {
  const root = process.env.SystemRoot;
  check(root && local.test(root));
  const system = join(root, "System32");
  const exe = join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
  check(relative(realpathSync.native(exe), exe) === "");
  const command =
    checkAcl +
    "\n" +
    (mode === "check"
      ? '[Console]::Write("ok")'
      : (mode === "Unprotect"
          ? 'if (!$grant.Exists) { throw "missing" };'
          : "") +
        "Add-Type -AssemblyName System.Security;" +
        "$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd());" +
        "$result=[System.Security.Cryptography.ProtectedData]::" +
        mode +
        "($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Write([Convert]::ToBase64String($result))");
  const result = spawnSync(
    exe,
    ["-NoProfile", "-NonInteractive", "-Command", command],
    {
      input: mode === "Protect" ? Buffer.from(input).toString("base64") : input,
      cwd: system,
      encoding: "utf8",
      timeout: 10000,
      windowsHide: true,
      maxBuffer: 128 * 1024,
      env: {
        SystemRoot: root,
        WINDIR: root,
        PATH: system,
        DOVETAIL_GRANT: file,
        USERPROFILE: process.env.USERPROFILE,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        TEMP: process.env.TEMP,
      },
    },
  );
  if (
    result.status !== 0 ||
    result.stderr ||
    !(mode === "check"
      ? result.stdout === "ok"
      : /^[A-Za-z0-9+/]+=*$/.test(result.stdout))
  )
    throw new GrantStorageError();
  return mode === "Unprotect"
    ? Buffer.from(result.stdout, "base64").toString("utf8")
    : result.stdout;
}
export class OAuthSession {
  private grant?: Grant;
  private cached?: { ciphertext: string; version: string };
  private binding: string;
  private file: string;
  private inflight?: Promise<void>;
  private generation = 0;
  constructor(
    home: string,
    scope: string,
    private resource: string,
    private options: OAuth,
  ) {
    this.binding = hash(JSON.stringify([scope, resource, options]));
    this.file = join(home, "oauth-" + this.binding + ".json");
  }
  // Doctor can report a missing grant without decrypting credentials or
  // contacting the issuer. Presence alone says nothing about validity.
  get hasGrant() {
    return process.platform === "win32" ? existsSync(this.file) : !!this.grant;
  }
  get grantId() {
    return this.load()?.id;
  }
  private forget() {
    this.grant = undefined;
    this.cached = undefined;
  }
  private load() {
    if (process.platform !== "win32") return this.grant;
    try {
      const { present, version } = grantStorage(this.file);
      if (!present) {
        this.forget();
        return;
      }
      const ciphertext = read(this.file, "");
      check(
        typeof ciphertext === "string" && /^[A-Za-z0-9+/]+=*$/.test(ciphertext),
      );
      if (this.cached?.ciphertext === ciphertext) {
        if (this.cached.version === version) return this.grant;
        // A sibling file write also changes the directory timestamp. Recheck
        // ACLs without replacing the object a pending refresh is comparing.
        protect(this.file, "check");
      } else {
        const saved: Grant = JSON.parse(
          protect(this.file, "Unprotect", ciphertext),
        );
        check(saved.binding === this.binding);
        // Earlier sealed grants have no ID. Give all readers of the same
        // record a stable identity, carried forward on the first refresh.
        saved.id ??= hash(ciphertext);
        this.grant = saved;
      }
      check(version === grantStorage(this.file).version);
      this.cached = { ciphertext, version };
      return this.grant;
    } catch {
      // JSON errors can quote fragments of an invalid record, including
      // on logout, where callers do not wrap parser errors.
      this.forget();
      throw new GrantStorageError();
    }
  }
  private clear() {
    this.forget();
    if (process.platform === "win32" && existsSync(this.file))
      unlinkSync(this.file);
  }
  private save(
    tokens: OAuthTokens,
    metadata: OAuthMetadata,
    id = randomBytes(16).toString("hex"),
  ) {
    check(
      tokens.token_type.toLowerCase() === "bearer" &&
        /^[!-~]{1,8192}$/.test(tokens.access_token),
    );
    check(
      !tokens.scope ||
        tokens.scope.split(" ").every((s) => this.options.scopes.includes(s)),
    );
    check(
      tokens.expires_in === undefined ||
        (Number.isFinite(tokens.expires_in) && tokens.expires_in > 0),
    );
    const grant = {
      id,
      tokens,
      expiresAt: Date.now() + 1000 * (tokens.expires_in ?? 300),
      binding: this.binding,
      revoke: metadata.revocation_endpoint,
    };
    if (process.platform === "win32") {
      const before = grantStorage(this.file);
      const encoded = protect(this.file, "Protect", JSON.stringify(grant));
      if (before.version !== grantStorage(this.file).version)
        throw new GrantStorageError();
      atomic(this.file, encoded);
      const { present, version } = grantStorage(this.file);
      check(present);
      this.cached = { ciphertext: encoded, version };
    }
    this.grant = grant;
    return id;
  }
  private client(signal: AbortSignal, guard: () => void) {
    const generation = this.generation;
    const checkActive = () => {
      check(generation === this.generation);
      signal.throwIfAborted();
      guard();
    };
    const origin = new URL(this.options.issuer).origin;
    const fetchAt =
      (target: string) =>
      async (input: URL | string | Request, init?: RequestInit) => {
        checkActive();
        const url = new URL(input instanceof Request ? input.url : input);
        check(url.origin === target && !url.username && !url.password);
        const response = await oauthFetch(input, {
          ...init,
          signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
          redirect: "error",
        });
        const raw = response.body
          ? await boundedStream(response.body, 64 * 1024)
          : null;
        checkActive();
        return new Response(raw, {
          status: response.status,
          headers: {
            "content-type":
              response.headers.get("content-type") || "application/json",
          },
        });
      };
    return { checkActive, fetchAt, origin };
  }
  private async discover(signal: AbortSignal, guard: () => void) {
    const { checkActive, fetchAt, origin } = this.client(signal, guard);
    const auth = await import("@modelcontextprotocol/sdk/client/auth.js");
    const { issuer, clientId } = this.options;
    const resource = await auth.discoverOAuthProtectedResourceMetadata(
      this.resource,
      {},
      fetchAt(new URL(this.resource).origin),
    );
    check(
      resource.resource === this.resource &&
        resource.authorization_servers?.includes(issuer),
    );
    const fetchFn = fetchAt(origin);
    const metadata = (await auth.discoverAuthorizationServerMetadata(issuer, {
      fetchFn,
    })) as OAuthMetadata & {
      authorization_response_iss_parameter_supported?: boolean;
    };
    check(
      metadata &&
        metadata.issuer === issuer &&
        metadata.code_challenge_methods_supported?.includes("S256"),
    );
    for (const path of [
      metadata.authorization_endpoint,
      metadata.token_endpoint,
      metadata.revocation_endpoint,
    ]) {
      if (path) {
        const u = new URL(path);
        check(
          u.origin === origin &&
            !u.username &&
            !u.password &&
            !u.search &&
            !u.hash,
        );
      }
    }
    checkActive();
    return {
      auth,
      checkActive,
      options: {
        metadata,
        clientInformation: { client_id: clientId },
        fetchFn,
        resource: this.resource,
      },
    };
  }
  async login(signal: AbortSignal, guard: () => void, notify: Notify) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
    const { issuer, scopes } = this.options;
    const listener = createServer();
    try {
      let storageVersion: string | undefined;
      if (process.platform === "win32") {
        deadline.throwIfAborted();
        guard();
        storageVersion = grantStorage(this.file).version;
        protect(this.file, "check");
      }
      const { auth, checkActive, options } = await this.discover(
        deadline,
        guard,
      );
      await new Promise<void>((ok, fail) => {
        listener.once("error", fail);
        listener.listen(0, "127.0.0.1", ok);
      });
      const host = "127.0.0.1:" + (listener.address() as { port: number }).port;
      const redirectUrl = "http://" + host + "/oauth/callback";
      const state = randomBytes(32).toString("base64url");
      const { authorizationUrl, codeVerifier } = await auth.startAuthorization(
        issuer,
        { ...options, redirectUrl, state, scope: scopes.join(" ") },
      );
      let accepted = false;
      const callback = new Promise<string>((resolve, reject) => {
        deadline.addEventListener("abort", () => reject(Error("Cancelled")), {
          once: true,
        });
        listener.on("request", (req, res) => {
          res.setHeader("Cache-Control", "no-store");
          res.setHeader("Referrer-Policy", "no-referrer");
          try {
            check(
              !accepted &&
                req.method === "GET" &&
                req.headers.host === host &&
                req.url?.startsWith("/oauth/callback?"),
            );
            const params = new URL(req.url!, redirectUrl).searchParams;
            check(
              params.getAll("state").length === 1 &&
                params.get("state") === state,
            );
            if (
              options.metadata.authorization_response_iss_parameter_supported ||
              params.has("iss")
            )
              check(
                params.getAll("iss").length === 1 &&
                  params.get("iss") === issuer,
              );
            const code = params.get("code");
            check(
              code &&
                !params.has("error") &&
                params.getAll("code").length === 1,
            );
            checkActive();
            accepted = true;
            res.end("Return to Dovetail to check the authorization status.");
            resolve(code);
          } catch {
            res.writeHead(400).end("Invalid callback");
          }
        });
      });
      checkActive();
      const [authorizationCode] = await Promise.all([
        callback,
        Promise.resolve().then(() => notify(authorizationUrl)),
      ]);
      if (storageVersion && storageVersion !== grantStorage(this.file).version)
        protect(this.file, "check");
      const tokens = await auth.exchangeAuthorization(issuer, {
        ...options,
        authorizationCode,
        codeVerifier,
        redirectUri: redirectUrl,
      });
      checkActive();
      return this.save(tokens, options.metadata);
    } catch (error) {
      if (error instanceof GrantStorageError) throw error;
      throw Error(
        "MCP OAuth failed. Check issuer, protected resource, scopes and registered loopback redirect.",
      );
    } finally {
      listener.closeAllConnections();
      listener.close();
    }
  }
  private async refresh(signal: AbortSignal, guard: () => void) {
    const previous = this.grant;
    try {
      const refreshToken = previous?.tokens.refresh_token;
      check(refreshToken);
      const { auth, options, checkActive } = await this.discover(signal, guard);
      const tokens = await auth.refreshAuthorization(this.options.issuer, {
        ...options,
        refreshToken,
      });
      checkActive();
      check(previous === this.load());
      this.save(tokens, options.metadata, previous.id);
    } catch {
      if (previous === this.load()) this.clear();
      throw new OAuthRequired(true);
    }
  }
  async authorization(
    signal: AbortSignal,
    guard: () => void,
    secrets: string[],
  ) {
    guard();
    signal.throwIfAborted();
    const current = this.load();
    if (!current) throw new OAuthRequired();
    if (current.expiresAt <= Date.now()) {
      this.inflight ??= this.refresh(signal, guard).finally(() => {
        this.inflight = undefined;
      });
      await this.inflight;
    }
    guard();
    signal.throwIfAborted();
    check(this.grant);
    const { access_token, refresh_token } = this.grant.tokens;
    for (const secret of [access_token, refresh_token])
      if (secret && !secrets.includes(secret)) secrets.push(secret);
    return "Bearer " + access_token;
  }
  async logout(signal: AbortSignal, guard: () => void) {
    ++this.generation;
    const grant = this.load();
    this.clear();
    if (!grant?.revoke) return false;
    try {
      const { fetchAt, origin } = this.client(signal, guard);
      for (const token of [
        grant.tokens.refresh_token,
        grant.tokens.access_token,
      ]) {
        if (!token) continue;
        const response = await fetchAt(origin)(grant.revoke, {
          method: "POST",
          body: new URLSearchParams({
            client_id: this.options.clientId,
            token,
          }),
        });
        if (!response.ok) return false;
      }
      return true;
    } catch {
      return false;
    }
  }
}
