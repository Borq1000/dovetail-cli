// TAR and CPIO are sequential. Yield views of the bounded input buffer. The
// caller must consume the whole iterator before releasing any selected data.
export function check(value: unknown): asserts value {
  if (!value) throw Error("Unsafe or damaged archive");
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function* tar(buf: Buffer) {
  let pos = 0;
  while (pos + 512 <= buf.length) {
    const header = buf.subarray(pos, pos + 512);
    if (header.every((v) => v === 0)) {
      check(
        buf.length - pos >= 1024 && buf.subarray(pos).every((v) => v === 0),
      );
      return;
    }
    function field(offset: number, len: number) {
      const bytes = header.subarray(offset, offset + len);
      const end = bytes.indexOf(0);
      if (end < 0) return utf8.decode(bytes);
      check(bytes.subarray(end).every((v) => v === 0 || v === 32));
      return utf8.decode(bytes.subarray(0, end));
    }
    function octal(offset: number, len: number) {
      const value = field(offset, len).trim();
      check(/^[0-7]+$/.test(value));
      return Number.parseInt(value, 8);
    }
    const sum = header.reduce(
      (s, n, i) => s + (i >= 148 && i < 156 ? 32 : n),
      0,
    );
    const type = String.fromCharCode(header[156]);
    const directory = type === "5";
    const size = octal(124, 12);
    check(
      octal(148, 8) === sum &&
        (directory || type === "\0" || type === "0") &&
        field(157, 100) === "" &&
        pos + 512 + size <= buf.length,
    );
    // Only POSIX ustar has a prefix here. GNU TAR stores other metadata.
    const prefix =
      header.toString("latin1", 257, 263) === "ustar\0" ? field(345, 155) : "";
    const name = (prefix ? prefix + "/" : "") + field(0, 100);
    pos += 512;
    yield { name, directory, data: buf.subarray(pos, pos + size) };
    pos += Math.ceil(size / 512) * 512;
  }
  throw Error("Missing end of tar");
}

export function* cpio(buf: Buffer) {
  // SVR4 newc and its checksum variant use 13 fixed-width hexadecimal fields.
  const align = (n: number) => Math.ceil(n / 4) * 4;
  let pos = 0;
  while (pos + 110 <= buf.length) {
    const magic = buf.toString("latin1", pos, pos + 6);
    const fields = buf.toString("latin1", pos + 6, pos + 110);
    check(
      (magic === "070701" || magic === "070702") &&
        /^[0-9a-f]{104}$/i.test(fields),
    );
    const field = (i: number) =>
      Number.parseInt(fields.slice(i * 8, i * 8 + 8), 16);
    const type = field(1) & 0xf000,
      links = field(4),
      size = field(6),
      len = field(11);
    pos += 110;
    check(len >= 2 && len <= 2048 && buf[pos + len - 1] === 0);
    const name = utf8.decode(buf.subarray(pos, pos + len - 1));
    pos = align(pos + len);
    check(pos + size <= buf.length);
    const data = buf.subarray(pos, pos + size);
    const checksum =
      magic === "070702" ? data.reduce((sum, n) => sum + n, 0) >>> 0 : 0;
    check(checksum === field(12));
    if (name === "TRAILER!!!") {
      check(size === 0 && buf.subarray(pos).every((v) => v === 0));
      return;
    }
    const directory = type === 0x4000;
    check(directory || (type === 0x8000 && links === 1));
    yield { name, directory, data };
    pos = align(pos + size);
  }
  throw Error("Missing end of cpio");
}
