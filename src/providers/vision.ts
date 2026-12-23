import { RequestClock } from "./timing.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Broker } from "../broker.js";
import { type Config, fail } from "../config.js";
import { fireHook } from "../extensions/hooks.js";
import { readChecked, safePath } from "../security/path.js";
import type { Session } from "../store/index.js";
import { price, type Limit } from "../store/ledger.js";
import { bindCredential } from "./binding.js";
import { defaultOutput } from "./capabilities.js";
import {
  capabilities,
  createAdapter,
  type ModelRequest,
  type Usage,
} from "./index.js";
import { Picture, maxImageBytes, type ImageSource } from "./png.js";
import { observeHttp } from "../store/attempts.js";
import { beforeDispatch, prepare, scope } from "./protocol.js";

function allowed(c: Config, b: Broker, s: Session) {
  if (c !== b.config || s.id !== b.id || s.readOnly || !c.trusted)
    fail("Image requires a trusted writable session", 3);
  if (
    b.permission === "custom" &&
    (c.settings.custom?.read !== "allow" ||
      !["allow", "ask"].includes(c.settings.custom.network ?? ""))
  )
    fail("Image blocked by custom read or network policy", 3);
  if (b.files.hasPending()) fail("Recover pending file operation first", 3);
  b.db.assertResolved();
}
export async function imageCommand(
  c: Config,
  b: Broker,
  s: Session,
  arg: string,
  signal: AbortSignal,
  budget?: Limit,
) {
  signal.throwIfAborted();
  allowed(c, b, s);
  const parsed = /^(?:"([^"\r\n]+)"|(\S+))\s+(.+)$/u.exec(arg);
  if (!parsed)
    fail('/image "file.png" QUESTION or /image screenshot:UUID QUESTION');
  const source = parsed[1] ?? parsed[2];
  if (c.clean(source) !== source) fail("Protected filename", 3);
  const exported =
    /^screenshot:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.exec(source);
  if (!exported && !/\.png$/i.test(source))
    fail("Expected a local PNG or exported screenshot:UUID");
  const read = () =>
    readChecked(
      exported
        ? join(c.home, "browser-" + exported[1] + ".png")
        : safePath(c.root, source),
      maxImageBytes,
    );
  const bytes = read();
  return askImage(
    c,
    b,
    s,
    { mimeType: "image/png", data: bytes.toString("base64") },
    parsed[3],
    signal,
    budget,
    {
      source,
      verify() {
        if (!bytes.equals(read())) fail("Image changed during approval", 3);
      },
    },
  );
}

// One reviewed question only. Neither image data, prompt nor answer is passed
// through runAgent, history, task storage, tracing or a replay queue.
export async function askImage(
  c: Config,
  b: Broker,
  s: Session,
  input: ImageSource,
  question: string,
  signal: AbortSignal,
  budget?: Limit,
  file?: { source: string; verify: () => void },
) {
  signal.throwIfAborted();
  allowed(c, b, s);
  const { db, id } = b;
  const generation = c.trustVersion,
    permission = b.permission;
  const profile = s.profile;
  const p = structuredClone(c.profile(profile));
  if (
    !p ||
    capabilities(p).images !== "yes" ||
    !["responses", "chat-completions", "ollama"].includes(p.protocol)
  )
    fail("Image input unsupported or unknown for this model", 4);
  if (
    !question.trim() ||
    Buffer.byteLength(question) > 8192 ||
    c.clean(question) !== question
  )
    fail("Unsafe or excessive image question", 3);
  const adapter = createAdapter(p);
  const image = Picture.decode(input);
  const request: ModelRequest = {
    image,
    messages: [{ role: "user", content: question }],
    maxOutputTokens: Math.min(1024, defaultOutput(p)),
  };
  const identity = scope(p),
    contract = JSON.stringify(capabilities(p));
  const estimate = adapter.estimate(request);
  const { body, suffix } = prepare(p, request);
  const transfer = Buffer.byteLength(JSON.stringify(body));
  const endpoint = p.baseURL.replace(/\/+$/, "") + suffix;
  if (c.clean(endpoint) !== endpoint || c.clean(p.model) !== p.model)
    fail("Unreviewable recipient", 3);
  const estimated = price(estimate, p.tariff, true);
  const preview = [
    "Send this PNG and question once? Visible pixels can contain private data. No history or tools.",
    JSON.stringify(
      {
        source: file?.source ?? "clipboard",
        recipient: endpoint,
        model: p.model,
        protocol: p.protocol,
        dimensions: image.width + "x" + image.height,
        pngBytes: image.bytes,
        sha256: image.digest,
        requestBytes: transfer,
        question,
      },
      null,
      2,
    ),
    "Visual tokens unknown. Local estimate reserves the entire context: " +
      estimate.input +
      " input + " +
      estimate.output +
      " output. " +
      (estimated === null
        ? "Unknown price."
        : estimated / 1e6 +
          " " +
          p.tariff?.currency +
          " estimate. Strict budgets use the configured request ceiling.") +
      " Possible charge.",
  ].join("\n");
  fireHook(db, id, "UserPromptSubmit", { prompt: question });
  if (!(await b.approve(preview))) fail("Image transmission declined", 3);
  const verifyApproval = () => {
    signal.throwIfAborted();
    allowed(c, b, s);
    if (
      generation !== c.trustVersion ||
      b.permission !== permission ||
      s.profile !== profile ||
      JSON.stringify(c.profile(profile)) !== JSON.stringify(p) ||
      contract !== JSON.stringify(capabilities(p)) ||
      identity !== scope(p) ||
      c.clean(question) !== question
    )
      fail("Image permission, profile or recipient changed during review", 3);
    file?.verify();
  };
  verifyApproval();
  bindCredential(c.credentialHome, p);
  const key = db.reserve(id, profile, estimate, p.tariff, budget, {
    role: "vision",
    agentId: id,
    attemptId: randomUUID(),
    stepId: randomUUID(),
    model: p.model,
    protocol: p.protocol,
    baseURL: p.baseURL,
  });
  beforeDispatch(
    request,
    () => {
      db.assertDispatch(id, key);
      verifyApproval();
    },
    observeHttp(db, id, "vision", p.model, key),
    contract,
  );
  const clock = new RequestClock(request);
  let answer = "",
    usage: Usage | undefined,
    completed = false,
    rejected = false;
  try {
    for await (const event of adapter.generate(request, signal)) {
      clock.event(event);
      switch (event.type) {
        case "usage":
          usage = event.usage;
          break;
        case "completed":
          completed = true;
          break;
        case "text.delta":
          answer += event.text;
          break;
        case "error":
          rejected = !!event.rejected;
          fail(event.message, 4);
        case "cancelled":
          rejected = !!event.rejected;
          fail("Image request cancelled", 4);
        default:
          fail("Unexpected tool output in visual reply", 4);
      }
    }
    if (!completed) fail("Incomplete visual reply", 4);
    if (generation !== c.trustVersion)
      fail("Trust revoked during image request", 3);
    const text = c.clean(
      answer
        .replaceAll(image.base64(), "[image]")
        .replaceAll(input.data, "[image]"),
    );
    return usage
      ? text
      : text + "\n[Usage unknown. Reservation held for reconciliation.]";
  } finally {
    const meta = {
      completed,
      rejected,
      ...clock.report(),
      requestBytes: transfer,
      imageBytes: image.bytes,
      width: image.width,
      height: image.height,
    };
    if (rejected || (completed && usage)) {
      try {
        db.settle(key, rejected ? { input: 0, output: 0 } : usage!, meta);
      } catch (error) {
        db.markChargeUnknown(id, key, meta);
        throw error;
      }
    } else db.markChargeUnknown(id, key, meta);
  }
}
