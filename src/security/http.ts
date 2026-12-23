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
export async function httpGet(
  url: string,
  signal: AbortSignal,
  guard?: () => void,
): Promise<string> {
  const target = new URL(url);
  if (
    !["http:", "https:"].includes(target.protocol) ||
    url.length > 2048 ||
    target.username ||
    target.password ||
    target.hash ||
    redact(decodeURIComponent(url)) !== decodeURIComponent(url) ||
    /[\s\\]/.test(url)
  )
    throw Error("Expected explicit public HTTP(S) URL without credentials");
  const abort = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  abort.throwIfAborted();
  guard?.();
  const hostname = target.hostname.replace(/^\[|\]$/g, "");
  if (
    !isIP(hostname) &&
    (!hostname.includes(".") ||
      /\.(local|internal|localhost|home|lan)\.?$/i.test(hostname))
  )
    throw Error("Local HTTP destinations prohibited");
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
  if (
    family === 4
      ? reserved.check(address)
      : !publicV6.check(address, "ipv6") || reserved.check(address, "ipv6")
  )
    throw Error("Local HTTP destinations prohibited");
  abort.throwIfAborted();
  guard?.();
  // Pin the validated address. Keep the original URL host for TLS verification.
  const request = target.protocol === "https:" ? secure : insecure;
  return new Promise((ok, fail) => {
    const req = request(
      target,
      {
        agent: false,
        signal: abort,
        family,
        lookup: (_host, _opts, cb) => cb(null, address, family),
        headers: { "accept-encoding": "identity" },
      },
      async (res) => {
        try {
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
    req.end();
  });
}
