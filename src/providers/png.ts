import { crc32, deflateSync, inflateSync } from "node:zlib";
import { createHash } from "node:crypto";

export const maxImageBytes = 2 * 1024 * 1024;
export type ImageSource = { mimeType: string; data: string };
export interface Rectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Selection {
  crop?: Rectangle;
  masks?: Rectangle[];
}
function inside(rect: Rectangle, bounds: Rectangle) {
  if (
    ![rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger) ||
    rect.width <= 0 ||
    rect.height <= 0 ||
    rect.x < bounds.x ||
    rect.y < bounds.y ||
    rect.x + rect.width > bounds.x + bounds.width ||
    rect.y + rect.height > bounds.y + bounds.height
  )
    throw Error("Crop or mask outside selected image bounds");
}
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
function render(
  data: Buffer,
  width: number,
  height: number,
  channels: number,
  { crop = { x: 0, y: 0, width, height }, masks = [] }: Selection,
) {
  inside(crop, { x: 0, y: 0, width, height });
  if (masks.length > 8) throw Error("Use at most eight image masks");
  for (const mask of masks) inside(mask, crop);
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
  const outStride = crop.width * 3 + 1;
  const result = Buffer.alloc(outStride * crop.height);
  const colored = channels >= 3,
    opaque = channels % 2 === 1;
  let target = 0;
  for (let y = 0; y < height; y++) {
    const start = y * stride + 1;
    const filter = pixels[start - 1];
    check(filter <= 4);
    // Predictors may reference pixels outside the crop. Reconstruct the
    // original rows first, then copy only the requested rectangle.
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
    if (y < crop.y || y >= crop.y + crop.height) continue;
    target++;
    for (let x = crop.x; x < crop.x + crop.width; x++) {
      const from = start + x * channels;
      const alpha = opaque ? 255 : pixels[from + channels - 1];
      for (let c = 0; c < 3; c++)
        result[target++] =
          255 -
          Math.round(((255 - pixels[from + (colored ? c : 0)]) * alpha) / 255);
    }
  }
  for (const mask of masks)
    for (let y = mask.y; y < mask.y + mask.height; y++) {
      const start = (y - crop.y) * outStride + (mask.x - crop.x) * 3 + 1;
      result.fill(0, start, start + mask.width * 3);
    }
  return { rows: result, crop };
}

// Average each cell, including narrow strokes. Use only visible normalized
// RGB and keep previews local to the review, outside the serialized picture.
function thumbnail(rows: Buffer, width: number, height: number) {
  const step = Math.max(1, Math.ceil(width / 32), Math.ceil(height / 16));
  const lines: string[] = [];
  for (let y = 0; y < height; y += 2 * step) {
    let line = "";
    for (let x = 0; x < width; x += step) {
      const right = Math.min(x + step, width);
      const bottom = Math.min(y + 2 * step, height);
      let sum = 0;
      for (let row = y; row < bottom; row++) {
        let i = row * (width * 3 + 1) + x * 3 + 1;
        for (let col = x; col < right; col++, i += 3)
          sum += 299 * rows[i] + 587 * rows[i + 1] + 114 * rows[i + 2];
      }
      const light = sum / (1000 * (right - x) * (bottom - y));
      line += "@%#*+=-:. "[Math.floor(light / 25.6)];
    }
    lines.push(line);
  }
  return lines;
}
export class Picture {
  readonly #payload: string;
  readonly #thumbnail: string[];
  readonly digest: string;
  readonly bytes: number;
  private constructor(
    readonly width: number,
    readonly height: number,
    png: Buffer,
    rows: Buffer,
    readonly originalWidth: number,
    readonly originalHeight: number,
  ) {
    check(png.length <= maxImageBytes);
    this.bytes = png.length;
    this.digest = createHash("sha256").update(png).digest("hex");
    this.#payload = png.toString("base64");
    this.#thumbnail = thumbnail(rows, width, height);
    Object.freeze(this);
  }
  base64() {
    return this.#payload;
  }
  preview() {
    return [...this.#thumbnail];
  }
  #pixels() {
    // The encoder below emits a single IDAT immediately after IHDR.
    const png = Buffer.from(this.#payload, "base64");
    return inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)), {
      maxOutputLength: this.height * (1 + 3 * this.width),
    });
  }
  difference(other: Picture) {
    const { width, height } = this;
    if (width !== other.width || height !== other.height)
      return { unavailable: "Different dimensions" };
    const a = this.#pixels(),
      b = other.#pixels();
    let changedPixels = 0,
      left = width,
      top = height,
      right = 0,
      bottom = 0;
    for (let y = 0; y < height; y++) {
      let i = y * (width * 3 + 1) + 1;
      for (let x = 0; x < width; x++, i += 3) {
        if (a[i] === b[i] && a[i + 1] === b[i + 1] && a[i + 2] === b[i + 2])
          continue;
        changedPixels++;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = y;
      }
    }
    return {
      changedPixels,
      boundsInSelection: changedPixels
        ? { x: left, y: top, width: right - left + 1, height: bottom - top + 1 }
        : null,
    };
  }
  static decode({ mimeType, data }: ImageSource, selection: Selection = {}) {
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
    const { rows, crop } = render(
      Buffer.concat(images),
      width,
      height,
      channels,
      selection,
    );
    const rgb = deflateSync(rows, { maxOutputLength: maxImageBytes });
    header.writeUInt32BE(crop.width);
    header.writeUInt32BE(crop.height, 4);
    header[9] = 2;
    return new Picture(
      crop.width,
      crop.height,
      Buffer.concat([
        signature,
        chunk("IHDR", header),
        chunk("IDAT", rgb),
        chunk("IEND", Buffer.alloc(0)),
      ]),
      rows,
      width,
      height,
    );
  }
}
