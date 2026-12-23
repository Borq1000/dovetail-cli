import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { dropIndex, queryProject } from "../src/intelligence/index.js";
import { zip } from "./fixtures-workbook.js";

function project(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dt-archive-")));
  t.after(() => {
    dropIndex(root);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const put = (path: string, buf: Buffer | string) =>
    writeFileSync(join(root, path), buf);
  const read = (path: string, member?: string, q = "", line = 1) =>
    queryProject(root, "document", q, {
      path,
      member,
      line,
      authorize: () => true,
    });
  return { root, put, read };
}

function tarEntry(name: string, s = "", type = "0") {
  const data = Buffer.from(s);
  const h = Buffer.alloc(512);
  h.write(name);
  h.write(data.length.toString(8).padStart(11, "0"), 124);
  h.fill(32, 148, 156);
  h.write(type, 156);
  h.write("ustar", 257);
  h.write(
    h
      .reduce((sum, n) => sum + n, 0)
      .toString(8)
      .padStart(6, "0") + "\0 ",
    148,
  );
  return Buffer.concat([
    h,
    data,
    Buffer.alloc((512 - (data.length % 512)) % 512),
  ]);
}
const tar = (...records: Buffer[]) =>
  Buffer.concat([...records, Buffer.alloc(1024)]);

function cpioEntry(
  name: string,
  s = "",
  mode = 0o100644,
  links = 1,
  crc = false,
) {
  const key = Buffer.from(name + "\0"),
    data = Buffer.from(s);
  const fields = [
    1,
    mode,
    0,
    0,
    links,
    0,
    data.length,
    0,
    0,
    0,
    0,
    key.length,
    crc ? data.reduce((n, b) => n + b, 0) : 0,
  ];
  const header = Buffer.from(
    (crc ? "070702" : "070701") +
      fields.map((v) => v.toString(16).padStart(8, "0")).join(""),
  );
  return Buffer.concat([
    header,
    key,
    Buffer.alloc(-(110 + key.length) & 3),
    data,
    Buffer.alloc(-data.length & 3),
  ]);
}
const cpio = (...records: Buffer[]) =>
  Buffer.concat([...records, cpioEntry("TRAILER!!!", "", 0)]);

const member = "dir/a note.txt",
  body = "other\nhello Привет\npassword=CANARY";
const packed = tar(tarEntry(member, body), tarEntry("a note.txt", "CANARY"));

test("F190 list and exact in-memory reads, filtering and pagination in ZIP, TAR, TGZ and CPIO", async (t) => {
  const { root, put, read } = project(t);
  const samples = {
    "case.zip": zip({ [member]: body, "a note.txt": "CANARY" }),
    "case.tar": packed,
    "case.tgz": gzipSync(packed),
    "case.tar.gz": gzipSync(packed),
    "case.cpio": cpio(
      cpioEntry(member, body),
      cpioEntry("a note.txt", "CANARY"),
    ),
  };
  for (const [file, buf] of Object.entries(samples)) {
    put(file, buf);
    assert.equal(
      await read(file, undefined, "dir/"),
      "1 " + member + " " + Buffer.byteLength(body) + " bytes",
    );
    assert.equal(
      await read(file, member, "", 2),
      "2 hello Привет\n3 password=[redacted]",
    );
    assert.equal(await read(file, member, "hello"), "2 hello Привет");
    await assert.rejects(read(file, "DIR/a note.txt"));
    await assert.rejects(read(file, "../a note.txt"));
  }
  assert.deepEqual(readdirSync(root).sort(), Object.keys(samples).sort());
});

test("F190 normalizes a single leading ./ and rejects aliases", async (t) => {
  const { put, read } = project(t);
  for (const [file, buf] of Object.entries({
    "dir.cpio": cpio(cpioEntry(".", "", 0o40755), cpioEntry("./a", "sample")),
    "dir.tar": tar(tarEntry("./", "", "5"), tarEntry("./a", "sample")),
    "dir.zip": zip({ "./": "", "./a": "sample" }),
  })) {
    put(file, buf);
    assert.equal(await read(file), "1 a 6 bytes");
    assert.equal(await read(file, "a"), "1 sample");
  }
  for (const name of ["./a", "a", "./../b", ".//abs", "././b"]) {
    put("bad.tar", tar(tarEntry("./a"), tarEntry(name)));
    await assert.rejects(read("bad.tar"));
  }
});

test("F190 counts hidden records and the root at the entry limit, listing pagination remains bounded", async (t) => {
  const { put, read } = project(t);
  const records = Array.from({ length: 1023 }, (_, i) => cpioEntry("file" + i));
  const root = cpioEntry(".", "", 0o40755);
  put("ok.cpio", cpio(root, ...records));
  const page = await read("ok.cpio");
  assert.match(page, /200 file199 0 bytes\n… partial$/);
  assert.equal(
    await read("ok.cpio", undefined, "", 1023),
    "1023 file1022 0 bytes",
  );
  put("bad.cpio", cpio(root, ...records, cpioEntry(".env")));
  await assert.rejects(read("bad.cpio", "file0"));
  put("hidden.cpio", cpio(cpioEntry(".env")));
  assert.equal(await read("hidden.cpio"), "");
});

test("F190 validates every entry before delivery, including filtered entries after a match", async (t) => {
  const { put, read } = project(t);
  const deep = "d/".repeat(32) + "f";
  const first = tarEntry(member, "text");
  for (const bad of [
    tarEntry("link", "", "2"),
    tarEntry("hard", "", "1"),
    tarEntry("dev", "", "3"),
    tarEntry("../outside"),
    tarEntry("/abs"),
    tarEntry("d\\name"),
    tarEntry("C:/name"),
    tarEntry(member),
    tarEntry(deep),
  ]) {
    put("bad.tar", tar(first, bad));
    await assert.rejects(read("bad.tar", member));
  }
  put(
    "bad.tar",
    tar(first, ...Array.from({ length: 1024 }, (_, i) => tarEntry(String(i)))),
  );
  await assert.rejects(read("bad.tar", undefined, "no such name"));
  put("bad.tgz", gzipSync(Buffer.alloc(8 * 1024 * 1024 + 1)));
  await assert.rejects(read("bad.tgz"));
  put("bad.tar", Buffer.alloc(8 * 1024 * 1024 + 1));
  await assert.rejects(read("bad.tar"));
  put("bad.tar", Buffer.concat([tar(first), tar(tarEntry("after", "", "2"))]));
  await assert.rejects(read("bad.tar", member));
  put("bad.tar", first);
  await assert.rejects(read("bad.tar", member));
  const damaged = tar(first);
  damaged[0] ^= 1;
  put("bad.tar", damaged);
  await assert.rejects(read("bad.tar"));
});

test("F190 CPIO newc and checksum variant reject links, traversal, missing trailer and damaged bytes", async (t) => {
  const { put, read } = project(t);
  const first = cpioEntry(member, "OK", 0o100644, 1, true);
  put("ok.cpio", cpio(first));
  assert.equal(await read("ok.cpio", member), "1 OK");
  for (const bad of [
    cpioEntry("soft", "dest", 0o120777),
    cpioEntry("hard", "", 0o100644, 2),
    cpioEntry("../outside"),
    cpioEntry(member),
    cpioEntry("d/".repeat(32) + "f"),
  ]) {
    put("bad.cpio", cpio(first, bad));
    await assert.rejects(read("bad.cpio", member));
  }
  put("bad.cpio", first);
  await assert.rejects(read("bad.cpio", member));
  first[first.length - 4] ^= 1;
  put("bad.cpio", cpio(first));
  await assert.rejects(read("bad.cpio", member));
});

test("F190 ZIP link, unsafe names, size, compression, mismatched header and CRC", async (t) => {
  const { put, read } = project(t);
  for (const name of ["d/".repeat(32) + "f", "../outside", "a//b"]) {
    put("bad.zip", zip({ [member]: "OK", [name]: "BAD" }));
    await assert.rejects(read("bad.zip", member));
  }
  for (const what of [
    "link",
    "crc",
    "size",
    "name",
    "encrypted",
    "count",
    "reparse",
  ]) {
    const buf = zip({ [member]: "OK" });
    const dir = buf.readUInt32LE(buf.length - 6);
    if (what === "link") buf.writeUInt16LE(0o120777, dir + 40);
    if (what === "crc") buf[dir + 16] ^= 1;
    if (what === "size") buf.writeUInt32LE(8 * 1024 * 1024 + 1, dir + 24);
    if (what === "name") buf[30] ^= 1;
    if (what === "encrypted") buf[dir + 8] |= 1;
    if (what === "count") buf.writeUInt16LE(1025, buf.length - 12);
    if (what === "reparse") buf.writeUInt16LE(0x400, dir + 38);
    put("bad.zip", buf);
    await assert.rejects(read("bad.zip", member));
  }
  put("bad.zip", zip({ [member]: "a".repeat(1024 * 1024) }));
  await assert.rejects(read("bad.zip", member));
  // A small declared size must not permit returning a truncated inflated stream.
  const forged = zip({ [member]: "a".repeat(1024 * 1024) });
  forged.writeUInt32LE(1, forged.readUInt32LE(forged.length - 6) + 24);
  put("bad.zip", forged);
  await assert.rejects(read("bad.zip", member));
});

test("F190 ignored and protected members stay hidden, table masking applies, invalid selections fail closed", async (t) => {
  const { root, put, read } = project(t);
  put(".dovetailignore", "dir/private.txt\ncase.zip/scoped.txt\n");
  put(".dovetail-columns.json", '{"hide":["phone"]}');
  put(
    "case.zip",
    zip({
      "dir/private.txt": "CANARY",
      "./scoped.txt": "CANARY",
      "dir/.env": "CANARY",
      "dir/data.csv": "name,phone\nAlice,CANARY",
      binary: "\x00",
      "dir/": "",
      "nested.zip": "not text",
    }),
  );
  assert.doesNotMatch(await read("case.zip"), /private|scoped|\.env|CANARY/);
  const csv = await read("case.zip", "dir/data.csv");
  assert.doesNotMatch(csv, /CANARY/);
  assert.match(csv, /Alice/);
  for (const bad of [
    "dir/private.txt",
    "scoped.txt",
    "dir/.env",
    "binary",
    "dir/",
    "nested.zip",
    "",
  ]) {
    await assert.rejects(read("case.zip", bad));
  }
  put("file.txt", "CANARY");
  await assert.rejects(read("file.txt", "file.txt"));
  linkSync(join(root, "case.zip"), join(root, "hard.zip"));
  await assert.rejects(read("hard.zip", "dir/data.csv"));
});

test("F190 terminal accepts quoted names only after trust and reads without unpacking", (t) => {
  const { root, put } = project(t);
  const home = mkdtempSync(join(tmpdir(), "dt-archive-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  put("my case.tar", packed);
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  function run(args: string[], input = "") {
    const p = spawnSync(process.execPath, [cli, ...args], {
      cwd: root,
      env: { ...process.env, DOVETAIL_HOME: home },
      encoding: "utf8",
      input,
      windowsHide: true,
      timeout: 30000,
    });
    assert.equal(p.status, 0, p.stdout + p.stderr);
    return p.stdout;
  }
  const commands =
    '/document "my case.tar" --member "dir/a note.txt" hello\n/exit\n';
  assert.doesNotMatch(run(["--plain"], commands), /Привет|CANARY/);
  run(["trust", "--root", "."]);
  const result = run(["--plain"], commands);
  assert.match(result, /2 hello Привет/);
  assert.doesNotMatch(result, /CANARY|other/);
  assert.deepEqual(readdirSync(root), ["my case.tar"]);
});
