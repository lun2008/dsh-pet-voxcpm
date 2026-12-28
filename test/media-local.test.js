import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { apply } from "../index.js";
import { importVoice } from "../media-import.js";

const probe = spawnSync("ffmpeg", ["-version"], { stdio: "ignore", timeout: 5000 });
const realFFmpeg = { skip: probe.error?.code === "ENOENT" && "FFmpeg not installed" };

function fixture(t, type = "stereo") {
  const root = mkdtempSync(join(tmpdir(), "media fixture "));
  const voices = join(root, "voices");
  const scratch = join(root, "scratch");
  mkdirSync(voices);
  mkdirSync(scratch);
  const env = {
    TMPDIR: scratch, TMP: scratch, TEMP: scratch, DSH_HOME: root,
    VOXCPM_VOICES_DIR: voices, VOXCPM_PRELOAD: "0",
  };
  const previous = { ...process.env };
  Object.assign(process.env, env);
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  const filePath = join(root, "虚构 素材.mkv");
  if (type === "invalid") writeFileSync(filePath, "not a video");
  else {
    const audio = type === "stereo"
      ? ["-f", "lavfi", "-i", "sine=frequency=447:sample_rate=44100:duration=0.5", "-ac", "2", "-c:a", "pcm_s16le"]
      : [];
    const result = spawnSync("ffmpeg", [
      "-nostdin", "-n", "-loglevel", "error", "-f", "lavfi", "-i", "color=size=64x64:rate=8:duration=0.5",
      ...audio, "-c:v", "mpeg4", filePath,
    ], { timeout: 10000, stdio: "ignore" });
    assert.equal(result.status, 0, "FFmpeg should create the synthetic video");
  }
  const original = readFileSync(filePath);
  function checkFiles(expected = []) {
    assert.deepEqual(readdirSync(scratch), []);
    assert.deepEqual(readdirSync(voices).sort(), expected.sort());
    assert.ok(original.equals(readFileSync(filePath)), "source video changed");
  }
  return { voices, checkFiles, input: { filePath, name: "演示 音色", rightsConfirmed: true } };
}

// Read RIFF chunks, allowing FFmpeg to include optional metadata before PCM data.
function checkWave(bytes) {
  assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
  assert.equal(bytes.toString("ascii", 8, 12), "WAVE");
  let format, samples;
  for (let i = 12; i + 8 <= bytes.length;) {
    const id = bytes.toString("ascii", i, i + 4);
    const size = bytes.readUInt32LE(i + 4);
    const body = bytes.subarray(i + 8, i + 8 + size);
    assert.equal(body.length, size);
    if (id === "fmt ") format = body;
    if (id === "data") samples = body;
    i += 8 + size + (size % 2);
  }
  assert.ok(format && samples);
  assert.equal(format.readUInt16LE(0), 1); // linear PCM
  assert.equal(format.readUInt16LE(2), 1);
  assert.equal(format.readUInt32LE(4), 16000);
  assert.equal(format.readUInt16LE(14), 16);
  assert.ok(samples.length > 0 && samples.some(byte => byte !== 0));
}

test("local FFmpeg converts stereo video, publishes prompt, registers once and refuses overwrite", realFFmpeg, async t => {
  const { input, voices, checkFiles } = fixture(t);
  let registrations = 0, provider, dispose;
  apply({
    petApi7340: { voice: { register(p) {
      registrations++;
      provider = p;
      return () => { provider = undefined; };
    } } },
    effect(fn) { dispose = fn(); },
  });
  try {
    assert.equal(registrations, 0);
    const stages = [];
    const promptText = "虚构测试文本";
    const result = await importVoice({ ...input, promptText, onProgress: e => stages.push(e.stage) });
    assert.deepEqual(stages, ["validating", "converting", "saving", "done"]);
    assert.equal(result.voiceId, "演示-音色");
    assert.equal(result.wavFile, "演示 音色.wav");
    assert.equal(result.promptFile, "演示 音色.prompt.txt");
    const prompt = join(voices, result.promptFile);
    const wav = join(voices, result.wavFile);
    const bytes = readFileSync(wav);
    checkWave(bytes);
    assert.equal(statSync(prompt).nlink, 1);
    assert.equal(readFileSync(prompt, "utf8").trim(), promptText);
    for (let n = 0; n < 80 && !provider; n++) await delay(100);
    assert.equal(registrations, 1);
    assert.deepEqual(provider.voices.map(v => v.id), [result.voiceId]);
    await assert.rejects(importVoice({ ...input, promptText: "other" }), { code: "NAME_CONFLICT" });
    assert.ok(bytes.equals(readFileSync(wav)));
    assert.equal(readFileSync(prompt, "utf8").trim(), promptText);
    checkFiles([result.wavFile, result.promptFile]);
  } finally {
    await dispose();
  }
});

for (const [type, code] of [["silent", "NO_AUDIO"], ["invalid", "CONVERSION_FAILED"]]) {
  test("local FFmpeg cleans up after " + code, realFFmpeg, async t => {
    const { input, checkFiles } = fixture(t, type);
    await assert.rejects(importVoice({ ...input, promptText: "fixture" }), { code });
    checkFiles();
  });
}

test("local FFmpeg cancellation after conversion publishes neither file", realFFmpeg, async t => {
  const { input, checkFiles } = fixture(t);
  const controller = new AbortController();
  await assert.rejects(importVoice({
    ...input, promptText: "fixture", signal: controller.signal,
    onProgress({ stage }) { if (stage === "saving") controller.abort(); },
  }), { code: "CANCELLED" });
  checkFiles();
});

test("mock URL acquisition feeds a real FFmpeg process without network access", realFFmpeg, async t => {
  const { input, voices, checkFiles } = fixture(t);
  const spawn = childProcess.spawn;
  let downloads = 0;
  t.mock.method(childProcess, "spawn", (tool, args, options) => {
    if (tool === "ffmpeg") return spawn(tool, args, options);
    if (tool !== "yt-dlp") throw new Error("unexpected tool");
    downloads++;
    return spawn(process.execPath, ["-e", `
      const fs = require("node:fs");
      if (fs.readFileSync(0, "utf8").trim() !== "https://video.example.invalid/demo") process.exit(2);
      fs.copyFileSync(process.argv[1], "source.media");
    `, input.filePath], options);
  });
  const result = await importVoice({
    name: "demo", url: "https://video.example.invalid/demo", rightsConfirmed: true,
  });
  assert.equal(downloads, 1);
  assert.equal(result.promptFile, null);
  checkWave(readFileSync(join(voices, result.wavFile)));
  checkFiles(["demo.wav"]);
});
