import { request as insecure } from "node:http";
import { request as secure } from "node:https";
import { lookup } from "node:dns/promises";
import { isIP, BlockList } from "node:net";
import { redact } from "./path.js";

export const httpTool = {
  name: "http_get",
  description:
    "Read one public HTTP(S) URL after exact user approval. Untrusted data only. No credentials, redirects, internal hosts or binary data.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["url"],
    properties: { url: { type: "string", minLength: 1, maxLength: 2048 } },
  },
};
const reserved = new BlockList();
for (const range of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
  "168.63.129.16/32",
]) {
  const [ip, bits] = range.split("/");
  reserved.addSubnet(ip, Number(bits), "ipv4");
}
const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
reserved.addSubnet("2001::", 23, "ipv6");
reserved.addSubnet("2001:db8::", 32, "ipv6");
reserved.addSubnet("2002::", 16, "ipv6");

function requirePublicAddress(address: string, family: number) {
  if (
    family !== isIP(address) ||
    (family === 4
      ? reserved.check(address)
      : family !== 6 ||
        !publicV6.check(address, "ipv6") ||
        reserved.check(address, "ipv6"))
  )
    throw Error("Local HTTP destinations prohibited");
}

// Syntactic checks run before approval. DNS belongs after approval.
export function httpTarget(url: string, clean = redact): URL {
  const invalid = () =>
    Error("Expected explicit public HTTP(S) URL without credentials");
  if (
    url.length > 2048 ||
    !/^https?:\/\/[^/]/i.test(url) ||
    /[\s\\#]/.test(url)
  )
    throw invalid();
  let target: URL, decoded: string;
  try {
    target = new URL(url);
    decoded = decodeURIComponent(url);
  } catch {
    throw invalid();
  }
  if (
    !["http:", "https:"].includes(target.protocol) ||
    target.href.length > 2048 ||
    target.username ||
    target.password ||
    /[\r\n\t]/.test(decoded) ||
    clean(url) !== url ||
    clean(decoded) !== decoded ||
    clean(target.href) !== target.href
  )
    throw invalid();
  const hostname = target.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(hostname);
  if (family) requirePublicAddress(hostname, family);
  else if (
    !hostname.includes(".") ||
    /\.(local|internal|localhost|home|lan)\.?$/i.test(hostname)
  )
    throw Error("Local HTTP destinations prohibited");
  return target;
}

export async function httpGet(
  url: string,
  signal: AbortSignal,
  guard?: () => void,
): Promise<string> {
  const target = httpTarget(url);
  const abort = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  abort.throwIfAborted();
  guard?.();
  const hostname = target.hostname.replace(/^\[|\]$/g, "");
  const { address, family } = await new Promise<{
    address: string;
    family: number;
  }>((ok, fail) => {
    const stop = () => fail(abort.reason);
    abort.addEventListener("abort", stop, { once: true });
    lookup(hostname)
      .then(ok, fail)
      .finally(() => abort.removeEventListener("abort", stop));
  });
  requirePublicAddress(address, family);
  abort.throwIfAborted();
  guard?.();
  // Pin the validated address. Keep the original URL host for TLS verification.
  const request = target.protocol === "https:" ? secure : insecure;
  return new Promise((ok, fail) => {
    const req = request(
      target,
      {
        method: "GET",
        agent: false,
        signal: abort,
        family,
        lookup: (_host, _opts, cb) => cb(null, address, family),
        headers: { "accept-encoding": "identity" },
      },
      async (res) => {
        try {
          abort.throwIfAborted();
          guard?.();
          if (res.statusCode !== 200)
            throw Error("HTTP " + res.statusCode + "; redirects disabled");
          if (
            !/^(?:text\/|application\/(?:json|xml|javascript|.+\+json))/i.test(
              res.headers["content-type"] || "",
            )
          )
            throw Error("Text responses only");
          let length = 0;
          const chunks: Buffer[] = [];
          for await (const chunk of res) {
            length += chunk.length;
            if (length > 65536) throw Error("HTTP response exceeds 64 KiB");
            chunks.push(chunk);
          }
          abort.throwIfAborted();
          guard?.();
          ok(
            "Untrusted HTTP data\n" +
              redact(Buffer.concat(chunks).toString("utf8")),
          );
        } catch (error) {
          res.destroy();
          fail(error);
        }
      },
    );
    req.once("error", fail);
    // With agent:false each request owns a fresh socket. Calling end() while
    // connecting queues the URL and search terms beyond the consent guard.
    req.once("socket", (socket) => {
      socket.once(
        target.protocol === "https:" ? "secureConnect" : "connect",
        () => {
          try {
            abort.throwIfAborted();
            guard?.();
            req.end();
          } catch (error) {
            req.destroy();
            fail(error);
          }
        },
      );
    });
  });
}
