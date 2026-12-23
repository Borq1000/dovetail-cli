import { crc32, deflateSync, inflateSync } from "node:zlib";
import { createHash } from "node:crypto";

export const maxImageBytes = 2 * 1024 * 1024;
export type ImageSource = { mimeType: string; data: string };
const signature = Buffer.from("89504e470d0a1a0a", "hex");

function check(ok: unknown): asserts ok {
  if (!ok)
    throw Error(
      "Invalid or unsupported PNG (8-bit, non-interlaced, ≤4096 per side, ≤8 MP, ≤2 MiB)",
    );
}
function chunk(type: string, data: Buffer) {
  const b = Buffer.alloc(data.length + 12);
  b.writeUInt32BE(data.length);
  b.write(type, 4);
  data.copy(b, 8);
  b.writeUInt32BE(crc32(b.subarray(4, -4)), data.length + 8);
  return b;
}
function paeth(a: number, b: number, c: number) {
  const p = a + b - c,
    x = Math.abs(p - a),
    y = Math.abs(p - b),
    z = Math.abs(p - c);
  return x <= y && x <= z ? a : y <= z ? b : c;
}
// Decode just the supported static 8-bit formats. Never forward the source
// stream, private chunks, unused compressed data or RGB behind zero alpha.
function render(data: Buffer, width: number, height: number, channels: number) {
  const stride = 1 + width * channels;
  const bytes = stride * height;
  const decoded = inflateSync(data, {
    maxOutputLength: bytes,
    info: true,
  }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
  check(
    decoded.engine.bytesWritten === data.length &&
      decoded.buffer.length === bytes,
  );
  const pixels = decoded.buffer;
  const result = Buffer.alloc((width * 3 + 1) * height);
  const colored = channels >= 3,
    opaque = channels % 2 === 1;
  let target = 0;
  for (let y = 0; y < height; y++) {
    const start = y * stride + 1;
    const filter = pixels[start - 1];
    check(filter <= 4);
    target++;
    for (let i = start; i < start + stride - 1; i++) {
      const left = i >= start + channels ? pixels[i - channels] : 0;
      const up = y ? pixels[i - stride] : 0;
      const previous =
        y && i >= start + channels ? pixels[i - stride - channels] : 0;
      const predictor =
        filter === 0
          ? 0
          : filter === 1
            ? left
            : filter === 2
              ? up
              : filter === 3
                ? (left + up) >> 1
                : paeth(left, up, previous);
      pixels[i] += predictor;
    }
    for (let x = 0; x < width; x++) {
      const from = start + x * channels;
      const alpha = opaque ? 255 : pixels[from + channels - 1];
      for (let c = 0; c < 3; c++)
        result[target++] =
          255 -
          Math.round(((255 - pixels[from + (colored ? c : 0)]) * alpha) / 255);
    }
  }
  return deflateSync(result, { maxOutputLength: maxImageBytes });
}
export class Picture {
  readonly #payload: string;
  readonly digest: string;
  readonly bytes: number;
  private constructor(
    readonly width: number,
    readonly height: number,
    png: Buffer,
  ) {
    check(png.length <= maxImageBytes);
    this.bytes = png.length;
    this.digest = createHash("sha256").update(png).digest("hex");
    this.#payload = png.toString("base64");
    Object.freeze(this);
  }
  base64() {
    return this.#payload;
  }
  static decode({ mimeType, data }: ImageSource) {
    check(
      mimeType === "image/png" &&
        typeof data === "string" &&
        data.length <= Math.ceil(maxImageBytes / 3) * 4,
    );
    const bytes = Buffer.from(data, "base64");
    check(
      bytes.length <= maxImageBytes &&
        bytes.toString("base64") === data &&
        bytes.subarray(0, 8).equals(signature),
    );
    let i = 8,
      count = 0,
      ended = false,
      closed = false;
    const images: Buffer[] = [];
    let header: Buffer | undefined;
    while (i < bytes.length) {
      check(++count <= 2048 && i + 12 <= bytes.length);
      const length = bytes.readUInt32BE(i);
      check(length <= bytes.length - i - 12);
      const name = bytes.toString("latin1", i + 4, i + 8),
        body = bytes.subarray(i + 8, i + 8 + length);
      check(
        /^[A-Za-z]{4}$/.test(name) &&
          crc32(bytes.subarray(i + 4, i + 8 + length)) ===
            bytes.readUInt32BE(i + 8 + length),
      );
      i += 12 + length;
      if (!header) {
        check(name === "IHDR" && length === 13);
        header = Buffer.from(body);
        continue;
      }
      if (name === "IDAT") {
        check(!closed);
        images.push(body);
        continue;
      }
      if (images.length) closed = true;
      if (name === "IEND") {
        check(!length && i === bytes.length);
        ended = true;
        break;
      }
      check(
        /^[a-z]/.test(name) && !["acTL", "fcTL", "fdAT", "tRNS"].includes(name),
      );
    }
    check(ended && header && images.length);
    const width = header.readUInt32BE(0),
      height = header.readUInt32BE(4);
    check(
      width &&
        height &&
        width <= 4096 &&
        height <= 4096 &&
        width * height <= 8000000,
    );
    check(
      header[8] === 8 &&
        header[10] === 0 &&
        header[11] === 0 &&
        header[12] === 0,
    );
    const channels = [1, 0, 3, 0, 2, 0, 4][header[9]];
    check(channels);
    const rgb = render(Buffer.concat(images), width, height, channels);
    header[9] = 2;
    return new Picture(
      width,
      height,
      Buffer.concat([
        signature,
        chunk("IHDR", header),
        chunk("IDAT", rgb),
        chunk("IEND", Buffer.alloc(0)),
      ]),
    );
  }
}
