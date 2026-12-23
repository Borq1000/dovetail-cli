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
import {
  Picture,
  maxImageBytes,
  type ImageSource,
  type Selection,
} from "./png.js";
import { observeHttp } from "../store/attempts.js";
import { beforeDispatch, prepare, scope } from "./protocol.js";

function allowed(c: Config, b: Broker, s: Session, local = false) {
  if (c !== b.config || s.id !== b.id || s.readOnly || !c.trusted)
    fail("Image requires a trusted writable session", 3);
  if (
    b.permission === "custom" &&
    (c.settings.custom?.read !== "allow" ||
      (!local && !["allow", "ask"].includes(c.settings.custom.network ?? "")))
  )
    fail("Image blocked by custom read or network policy", 3);
  if (b.files.hasPending()) fail("Recover pending file operation first", 3);
  b.db.assertResolved();
}
const syntax =
  '/image [--inspect] [--compare] [--crop x,y,w,h] [--mask x,y,w,h] SOURCE [SECOND] [QUESTION]\nUse "file.png" or screenshot:UUID. Omit the question only for --inspect.';
function parseCommand(arg: string) {
  const selection: Selection = {};
  let inspect = false,
    compare = false;
  let rest = arg.trim();
  while (rest.startsWith("--")) {
    const option = /^(--\S+)\s+/u.exec(rest);
    if (!option) fail(syntax);
    rest = rest.slice(option[0].length);
    const flag = option[1];
    if (flag === "--inspect" && !inspect) inspect = true;
    else if (flag === "--compare" && !compare) compare = true;
    else if (flag === "--crop" || flag === "--mask") {
      const match = /^(\d{1,4}),(\d{1,4}),(\d{1,4}),(\d{1,4})\s+/u.exec(rest);
      if (!match) fail(syntax);
      const [x, y, width, height] = match.slice(1).map(Number);
      const rect = { x, y, width, height };
      if (flag === "--crop") {
        if (selection.crop) fail(syntax);
        selection.crop = rect;
      } else {
        if (selection.masks?.length === 8)
          fail("Use at most eight image masks");
        (selection.masks ??= []).push(rect);
      }
      rest = rest.slice(match[0].length);
    } else fail(syntax);
  }
  const sources: string[] = [];
  for (let i = 0; i < (compare ? 2 : 1); i++) {
    const match = /^(?:"([^"\r\n]+)"|([^"\s]+))(?:\s+|$)/u.exec(rest);
    if (!match || rest.startsWith("--")) fail(syntax);
    sources.push(match[1] ?? match[2]);
    rest = rest.slice(match[0].length);
  }
  // A misplaced crop flag must never silently become part of the prompt.
  if (
    (inspect ? !!rest : !rest) ||
    rest.startsWith("--") ||
    /\s--(?:inspect|compare|mask|crop)(?:\s|=|$)/u.test(rest)
  )
    fail(syntax);
  return { inspect, selection, sources, question: rest };
}
interface Attachment {
  source: string;
  input: ImageSource;
  verify?: () => void;
}
function load(c: Config, source: string): Attachment {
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
  return {
    source,
    input: { mimeType: "image/png", data: bytes.toString("base64") },
    verify() {
      if (!bytes.equals(read())) fail("Image changed during approval", 3);
    },
  };
}
function review(
  attachments: Attachment[],
  pictures: Picture[],
  selection: Selection,
) {
  return JSON.stringify(
    {
      ...selection,
      images: pictures.map((picture, i) => ({
        source: attachments[i].source,
        original: picture.originalWidth + "x" + picture.originalHeight,
        dimensions: picture.width + "x" + picture.height,
        pngBytes: picture.bytes,
        sha256: picture.digest,
        thumbnail: picture.preview(),
      })),
      difference:
        pictures.length === 2 ? pictures[0].difference(pictures[1]) : undefined,
    },
    null,
    2,
  );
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
  const { inspect, selection, sources, question } = parseCommand(arg);
  allowed(c, b, s, inspect);
  const attachments = sources.map((source) => load(c, source));
  if (inspect)
    return review(
      attachments,
      attachments.map(({ input }) => Picture.decode(input, selection)),
      selection,
    );
  return askPictures(c, b, s, attachments, selection, question, signal, budget);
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
  return askPictures(
    c,
    b,
    s,
    [{ source: "clipboard", ...file, input }],
    {},
    question,
    signal,
    budget,
  );
}
async function askPictures(
  c: Config,
  b: Broker,
  s: Session,
  attachments: Attachment[],
  selection: Selection,
  question: string,
  signal: AbortSignal,
  budget?: Limit,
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
  const pictures = attachments.map(({ input }) =>
    Picture.decode(input, selection),
  );
  const request: ModelRequest = {
    image: pictures.length === 1 ? pictures[0] : [pictures[0], pictures[1]],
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
    review(attachments, pictures, selection),
    "Check the selected pixels. The reduced preview can miss private data.",
    pictures.length === 1
      ? "Send this PNG and question once? No history or tools."
      : "Send both PNGs and question in one request? No history or tools.",
    JSON.stringify(
      {
        recipient: endpoint,
        model: p.model,
        protocol: p.protocol,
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
    for (const attachment of attachments) attachment.verify?.();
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
    for (const [i, picture] of pictures.entries())
      answer = answer
        .replaceAll(picture.base64(), "[image]")
        .replaceAll(attachments[i].input.data, "[image]");
    const text = c.clean(answer);
    return usage
      ? text
      : text + "\n[Usage unknown. Reservation held for reconciliation.]";
  } finally {
    const meta = {
      completed,
      rejected,
      ...clock.report(),
      requestBytes: transfer,
      imageBytes: pictures.reduce((total, picture) => total + picture.bytes, 0),
      ...(pictures.length === 1
        ? { width: pictures[0].width, height: pictures[0].height }
        : {}),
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
