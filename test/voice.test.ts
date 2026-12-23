import test from "node:test";
import assert from "node:assert/strict";
import {
  voiceDraft,
  voiceRequest,
  voiceStatus,
  audioSamples,
} from "../src/voice.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";

test("F296 explicit local voice, no implicit microphone on invalid input", async () => {
  assert.deepEqual(voiceRequest("en-US file input data.wav"), {
    language: "en",
    file: "input data.wav",
  });
  assert.equal(voiceRequest("ru").language, "ru");
  for (const arg of [
    "file",
    "file   ",
    "file x.mp3",
    "file https://invalid/a.wav",
    "--help",
    "file ../out.wav",
    "file C:\\outside.wav",
  ])
    assert.throws(() => voiceRequest(arg));
  assert.match(voiceStatus().mode, /local/);
  const c = new AbortController();
  c.abort();
  let asked = 0;
  await assert.rejects(
    voiceDraft({
      root: tmpdir(),
      request: voiceRequest("en"),
      signal: c.signal,
      authorized: () => true,
      approve: async () => {
        asked++;
        return false;
      },
    }),
    /abort/i,
  );
  await assert.rejects(
    voiceDraft({
      root: tmpdir(),
      request: voiceRequest("en"),
      signal: new AbortController().signal,
      authorized: () => false,
      approve: async () => {
        asked++;
        return false;
      },
    }),
    /denied/,
  );
  assert.equal(asked, 0);
});

test("F296 a project cannot supply the privileged speech helper", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dt-voice-"));
  const old = process.env.DOVETAIL_VOICE_PYTHON;
  t.after(() => {
    if (old) process.env.DOVETAIL_VOICE_PYTHON = old;
    else delete process.env.DOVETAIL_VOICE_PYTHON;
    rmSync(root, { recursive: true, force: true });
  });
  const path = join(root, "python.exe");
  writeFileSync(path, "not executable");
  process.env.DOVETAIL_VOICE_PYTHON = path;
  const opts = {
    root,
    request: voiceRequest("en"),
    signal: new AbortController().signal,
    authorized: () => true,
    approve: async () => true,
  };
  await assert.rejects(voiceDraft(opts), /outside the project/);
  await assert.rejects(
    voiceDraft({
      ...opts,
      approve: async () => {
        process.env.DOVETAIL_VOICE_PYTHON = path + ".different";
        return true;
      },
    }),
    /settings changed/,
  );
});

test("F296 PCM length and format validated before decoding", () => {
  const b = Buffer.alloc(44 + 32000);
  b.write("RIFF");
  b.writeUInt32LE(b.length - 8, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24);
  b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(32000, 40);
  assert.equal(audioSamples(b).length, 32000);
  for (const off of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const bad = Buffer.from(b);
    bad[off] ^= 1;
    assert.throws(() => audioSamples(bad));
  }
  assert.throws(() => audioSamples(b.subarray(0, 40)));
});

test("F296 reject unsupported or unapproved data without invoking a helper", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dt-voice-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "bad.wav"), "malformed");
  const opts = {
    root,
    request: voiceRequest("file bad.wav"),
    signal: new AbortController().signal,
    authorized: () => true,
    approve: async () => false,
  };
  assert.equal(await voiceDraft(opts), undefined);
  await assert.rejects(
    voiceDraft({ ...opts, approve: async () => true }),
    /WAV/,
  );
  await assert.rejects(
    voiceDraft({
      ...opts,
      request: voiceRequest("file .env.wav"),
      approve: async () => true,
    }),
    /allowed scope/,
  );
  let live = true;
  await assert.rejects(
    voiceDraft({
      ...opts,
      authorized: () => live,
      approve: async () => {
        live = false;
        return true;
      },
    }),
    /denied/,
  );
});

test(
  "F296 real local transcription of synthetic speech",
  { skip: !process.env.DOVETAIL_TEST_VOICE_WAV },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "dt-transcribe-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(
      join(root, "sample.wav"),
      readFileSync(process.env.DOVETAIL_TEST_VOICE_WAV!),
    );
    let approved = 0;
    const text = await voiceDraft({
      root,
      request: voiceRequest("en file sample.wav"),
      signal: AbortSignal.timeout(90000),
      authorized: () => true,
      approve: async (m) => {
        assert.match(m, /sample.wav/);
        approved++;
        return true;
      },
    });
    assert.equal(approved, 1);
    assert.match(text!, /please\s+run\s+the\s+tests/i);
  },
);
