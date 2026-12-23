import { crc32, inflateSync } from "node:zlib";
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Damaged or unsupported image");
}
function info(format: string, width: number, height: number) {
  check(width > 0 && height > 0 && width * height <= 16_000_000);
  return { format, width, height };
}
// Metadata only for compressed formats. For 8-bit RGB(A) PNG reconstruct a
// low-resolution luminance preview without comments, profiles or binary data.
function png(b: Buffer) {
  check(b.subarray(0, 8).toString("hex") === "89504e470d0a1a0a");
  const size = info("png", b.readUInt32BE(16), b.readUInt32BE(20));
  const chunks: Buffer[] = [];
  let pos = 8,
    done = false;
  while (pos + 12 <= b.length) {
    const n = b.readUInt32BE(pos),
      name = b.toString("ascii", pos + 4, pos + 8);
    const end = pos + n + 12;
    check(
      end <= b.length &&
        crc32(b.subarray(pos + 4, end - 4)) === b.readUInt32BE(end - 4),
    );
    if (pos === 8) check(name === "IHDR" && n === 13);
    if (name === "IDAT") chunks.push(b.subarray(pos + 8, end - 4));
    pos = end;
    if (name === "IEND") {
      check(n === 0);
      done = true;
      break;
    }
  }
  check(done && chunks.length && pos === b.length);
  if (
    b[24] !== 8 ||
    ![2, 6].includes(b[25]) ||
    b[28] !== 0 ||
    size.width * size.height > 4_000_000
  )
    return { ...size, preview: "unavailable" };
  const channels = b[25] === 6 ? 4 : 3,
    stride = size.width * channels;
  const limit = (stride + 1) * size.height;
  const raw = inflateSync(Buffer.concat(chunks), { maxOutputLength: limit });
  check(raw.length === limit);
  let above = Buffer.alloc(stride);
  const lines: string[] = [];
  const step = Math.max(
    1,
    Math.ceil(size.width / 64),
    Math.ceil(size.height / 48),
  );
  for (let y = 0; y < size.height; y++) {
    const start = y * (stride + 1),
      filter = raw[start],
      line = Buffer.alloc(stride);
    check(filter <= 4);
    for (let i = 0; i < stride; i++) {
      const a = line[i - channels] ?? 0,
        c = above[i - channels] ?? 0,
        u = above[i];
      let pred = 0;
      if (filter === 1) pred = a;
      if (filter === 2) pred = u;
      if (filter === 3) pred = (a + u) >> 1;
      if (filter === 4) {
        const p = a + u - c,
          x = Math.abs(p - a),
          v = Math.abs(p - u),
          z = Math.abs(p - c);
        pred = x <= v && x <= z ? a : v <= z ? u : c;
      }
      line[i] = raw[start + i + 1] + pred;
    }
    if (y % (step * 2) === 0) {
      let out = "";
      for (let i = 0; i < stride; i += channels * step) {
        const alpha = channels === 4 ? line[i + 3] / 255 : 1;
        const value =
          alpha *
            (line[i] * 0.299 + line[i + 1] * 0.587 + line[i + 2] * 0.114) +
          (1 - alpha) * 255;
        out += "@%#*+=-:. "[Math.min(9, Math.floor(value / 25.6))];
      }
      lines.push(out);
    }
    above = line;
  }
  return { ...size, preview: lines };
}
export function imageInfo(ext: string, b: Buffer) {
  if (ext === ".png") return JSON.stringify(png(b), null, 2);
  if (ext === ".gif") {
    check(/^GIF8[79]a/.test(b.toString("ascii", 0, 6)) && b.at(-1) === 59);
    return JSON.stringify(info("gif", b.readUInt16LE(6), b.readUInt16LE(8)));
  }
  if (ext === ".webp") {
    check(
      b.toString("ascii", 0, 4) === "RIFF" &&
        b.toString("ascii", 8, 12) === "WEBP" &&
        b.readUInt32LE(4) + 8 === b.length,
    );
    const codec = b.toString("ascii", 12, 16);
    if (codec === "VP8X")
      return JSON.stringify(
        info("webp", 1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)),
      );
    if (codec === "VP8L")
      return JSON.stringify(
        info(
          "webp",
          1 + (b.readUInt16LE(21) & 16383),
          1 + ((b.readUIntLE(22, 3) >> 6) & 16383),
        ),
      );
    check(codec === "VP8 ");
    return JSON.stringify(
      info("webp", b.readUInt16LE(26) & 16383, b.readUInt16LE(28) & 16383),
    );
  }
  check(
    b.readUInt16BE(0) === 0xffd8 && b.readUInt16BE(b.length - 2) === 0xffd9,
  );
  for (let pos = 2; pos < b.length - 8;) {
    check(b[pos] === 255);
    const marker = b[pos + 1],
      n = b.readUInt16BE(pos + 2);
    check(n >= 2 && pos + n + 2 <= b.length);
    if ([192, 193, 194].includes(marker))
      return JSON.stringify(
        info("jpeg", b.readUInt16BE(pos + 7), b.readUInt16BE(pos + 5)),
      );
    pos += 2 + n;
  }
  throw Error("Missing frame");
}
