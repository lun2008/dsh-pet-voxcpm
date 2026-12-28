import { test } from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retirementPath } from "../catalog.js";
import { apply, getVoiceLibrary } from "dsh-pet-voxcpm";
import { importVoice, VoiceImportError } from "dsh-pet-voxcpm/media-import";

// Never send test URLs to a downloader. Use real pipes to a Node fixture.
const spawn = childProcess.spawn;
const url = "https://public.example.invalid/video?v=synthetic-marker";
const request = { name: "demo", url, rightsConfirmed: true };
const childCode = String.raw`
const fs = require("node:fs");
const [tool, mode] = process.argv.slice(1);
if (tool === "yt-dlp") {
  const input = fs.readFileSync(0, "utf8");
  if (input !== "https://public.example.invalid/video?v=synthetic-marker\n") process.exit(12);
  fs.writeFileSync("source.media", "fixture");
} else {
  if (mode === "invalid-wav") {
    fs.writeFileSync("voice.wav", Buffer.alloc(46));
    process.exit(0);
  }
  const header = Buffer.from("524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000100", "hex");
  fs.writeFileSync("voice.wav", header);
}
if (mode === "inherit") {
  require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(()=>{}, 3000)"], {
    cwd: require("node:path").dirname(process.execPath),
    stdio: ["ignore", "ignore", "inherit"],
  }).unref();
}
if (mode === "wait") setTimeout(() => {}, 15000);
if (mode.startsWith("error:")) {
  console.error(mode.slice(6), "synthetic-marker", process.cwd());
  process.exitCode = 1;
}
`;

function fixture(t, mode = {}) {
  const root = mkdtempSync(join(tmpdir(), "import fixture "));
  const voices = join(root, "voices");
  const filePath = join(root, "clip.mkv");
  mkdirSync(voices);
  writeFileSync(filePath, "fixture");
  const previous = process.env.VOXCPM_VOICES_DIR;
  process.env.VOXCPM_VOICES_DIR = voices;
  t.after(() => {
    if (previous === undefined) delete process.env.VOXCPM_VOICES_DIR;
    else process.env.VOXCPM_VOICES_DIR = previous;
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const calls = [];
  t.mock.method(childProcess, "spawn", (tool, args, options) => {
    const key = args.includes("-version") ? "probe" : tool;
    const policy = mode[key] || "success";
    calls.push({ tool, args, options });
    if (policy === "missing") return spawn(join(root, "missing-tool"), [], options);
    if (key === "probe") return spawn(process.execPath, ["--version"], options);
    const proc = spawn(process.execPath, ["-e", childCode, tool, policy], options);
    mode.started?.(proc);
    return proc;
  });
  return { root, voices, filePath, calls };
}

test("authorized URL is piped privately, one audio track is selected, no implicit prompt", async t => {
  const { voices, calls } = fixture(t);
  const events = [];
  const result = await importVoice({ ...request, onProgress: event => events.push(event) });
  assert.deepEqual(events.map(e => e.stage), ["validating", "downloading", "converting", "saving", "done"]);
  assert.deepEqual(result, { voiceId: "demo", wavFile: "demo.wav", promptFile: null });
  assert.deepEqual(readdirSync(voices), ["demo.wav"]);
  const download = calls.find(c => c.tool === "yt-dlp");
  const convert = calls.at(-1);
  for (const flag of ["--ignore-config", "--no-plugin-dirs", "--no-cookies", "--no-cookies-from-browser",
    "--no-exec", "--no-playlist", "--no-remote-components", "--batch-file", "--no-overwrites"]) {
    assert.ok(download.args.includes(flag));
  }
  assert.equal(convert.tool, "ffmpeg");
  assert.ok(convert.args.includes("0:a:0") && convert.args.includes("-n"));
  assert.equal(convert.args[convert.args.indexOf("-protocol_whitelist") + 1], "file");
  for (const { args, options } of calls) {
    assert.equal(options.shell, false);
    assert.ok(!existsSync(options.cwd));
    assert.equal(options.env.HOME, options.cwd);
    assert.ok(!Object.keys(options.env).some(k => /COOKIE|TOKEN|PROXY|PASSWORD|FFREPORT/.test(k)));
    assert.ok(!JSON.stringify(args).includes("synthetic-marker"));
  }
  assert.ok(!JSON.stringify(events).includes("synthetic-marker"));
});

test("consent, source, safe filename and prompt validation all precede any process", async t => {
  const { voices, calls, filePath } = fixture(t);
  const invalid = [
    [{ rightsConfirmed: false }, "RIGHTS_REQUIRED"], [{ filePath }, "INVALID_SOURCE"],
    [{ url: "not a url" }, "INVALID_URL"], [{ url: "file:///clip.mp4" }, "UNSUPPORTED_URL"],
    [{ url: "https://user:example@public.example.invalid/" }, "INVALID_URL"],
    [{ url: "http://127.1/" }, "INVALID_URL"], [{ url: url + "\n" + url }, "INVALID_URL"],
    [{ url: undefined, filePath: voices }, "INVALID_SOURCE"],
    [{ promptText: "界".repeat(350000) }, "INVALID_PROMPT"],
    ...["", "../demo", ".hidden", "clip.", " a", "AUX.txt", "a\\b", "nul", "a:track", "\ud800"]
      .map(name => [{ name }, "INVALID_NAME"]),
  ];
  for (const [bad, code] of invalid) await assert.rejects(importVoice({ ...request, ...bad }), { code });
  assert.equal(calls.length, 0);
  assert.deepEqual(readdirSync(voices), []);
});

test("existing files, normalized voice IDs and generated suffix IDs cannot be claimed", async t => {
  const { voices, calls } = fixture(t);
  const files = ["demo.prompt.txt", "录 音.mp3", "录 音.ogg", "a.WAV", "é.flac"];
  for (const f of files) writeFileSync(join(voices, f), "keep");
  for (const name of ["demo", "录-音", "录-音-2", "A", "e\u0301"]) {
    await assert.rejects(importVoice({ ...request, name }), { code: "NAME_CONFLICT" });
  }
  assert.equal(calls.length, 0);
  assert.equal(readdirSync(voices).length, files.length);
  for (const f of files) assert.equal(readFileSync(join(voices, f), "utf8"), "keep");
});

test("linked destination is rejected before download", async t => {
  const { voices, root, calls } = fixture(t);
  process.env.VOXCPM_VOICES_DIR = join(root, "alias");
  symlinkSync(voices, process.env.VOXCPM_VOICES_DIR, "junction");
  await assert.rejects(importVoice(request), { code: "UNSAFE_DIRECTORY" });
  assert.equal(calls.length, 0);
  assert.deepEqual(readdirSync(voices), []);
});

for (const [tool, mode, code] of [
  ["yt-dlp", "error:Unsupported URL", "UNSUPPORTED_URL"],
  ["yt-dlp", "error:Connection reset by peer", "NETWORK_ERROR"],
  ["yt-dlp", "error:access denied", "DOWNLOAD_FAILED"],
  ["yt-dlp", "missing", "YTDLP_MISSING"],
  ["ffmpeg", "missing", "FFMPEG_MISSING"],
  ["ffmpeg", "invalid-wav", "CONVERSION_FAILED"],
]) {
  test("isolated process failure is redacted and staging removed: " + code, async t => {
    const { root, voices, filePath } = fixture(t, { [tool]: mode });
    const input = tool === "yt-dlp" ? request : { ...request, url: undefined, filePath };
    await assert.rejects(importVoice(input), e => {
      assert.ok(e instanceof VoiceImportError);
      assert.equal(e.code, code);
      assert.ok(!String(e).includes(root) && !String(e).includes("synthetic-marker"));
      return true;
    });
    assert.deepEqual(readdirSync(voices), []);
  });
}

for (const tool of ["yt-dlp", "ffmpeg"]) {
  test("cancelling active " + tool + " waits for exit and releases the name", { timeout: 8000 }, async t => {
    const controller = new AbortController();
    let child;
    const mode = {
      [tool]: "wait",
      started(proc) {
        child = proc;
        proc.once("spawn", () => controller.abort("synthetic-marker"));
      },
    };
    const { voices, filePath } = fixture(t, mode);
    const input = tool === "yt-dlp" ? request : { ...request, url: undefined, filePath };
    await assert.rejects(importVoice({ ...input, signal: controller.signal }), { code: "CANCELLED" });
    assert.ok(child.signalCode || child.exitCode !== null);
    assert.deepEqual(readdirSync(voices), []);
    delete mode.started;
    delete mode[tool];
    assert.equal((await importVoice(input)).wavFile, "demo.wav");
  });
}

test("competing imports and a last-minute file creation never overwrite data", async t => {
  const { voices, filePath } = fixture(t);
  const local = { name: "test voice", filePath, rightsConfirmed: true };
  const first = importVoice(local);
  await assert.rejects(importVoice({ ...local, name: "test-voice" }), { code: "NAME_CONFLICT" });
  await first;
  const other = join(voices, "demo.wav");
  await assert.rejects(importVoice({
    ...request, promptText: "fixture",
    onProgress({ stage }) { if (stage === "saving") writeFileSync(other, "keep"); },
  }), { code: "NAME_CONFLICT" });
  assert.equal(readFileSync(other, "utf8"), "keep");
  assert.deepEqual(readdirSync(voices).sort(), ["demo.wav", "test voice.wav"]);
});

test("missing FFmpeg stops URL import before media acquisition", async t => {
  const { calls, voices } = fixture(t, { probe: "missing" });
  await assert.rejects(importVoice(request), { code: "FFMPEG_MISSING" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tool, "ffmpeg");
  assert.deepEqual(readdirSync(voices), []);
});

test("replaced local input cannot be passed to FFmpeg", async t => {
  const { root, voices, filePath, calls } = fixture(t);
  await assert.rejects(importVoice({
    filePath, rightsConfirmed: true, name: "voice",
    onProgress({ stage }) {
      if (stage === "converting") {
        fs.renameSync(filePath, join(root, "moved.mkv"));
        writeFileSync(filePath, "replacement");
      }
    },
  }), { code: "INVALID_SOURCE" });
  assert.equal(calls.length, 0);
  assert.deepEqual(readdirSync(voices), []);
});

test("failed WAV publication rolls back only the prompt this job created", async t => {
  const { voices, filePath } = fixture(t);
  const link = fs.linkSync;
  const hook = t.mock.method(fs, "linkSync", (from, to) => {
    if (to.endsWith(".wav")) writeFileSync(to, "other writer", { flag: "wx" });
    return link(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(importVoice({ filePath, rightsConfirmed: true, name: "race", promptText: "mock" }),
      { code: "NAME_CONFLICT" });
    assert.deepEqual(readdirSync(voices), ["race.wav"]);
    assert.equal(readFileSync(join(voices, "race.wav"), "utf8"), "other writer");
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test("invalid cancellation handle fails early and rejected observers do not affect success", async t => {
  const { voices, calls } = fixture(t);
  await assert.rejects(importVoice({ ...request, signal: {} }), { code: "INVALID_SIGNAL" });
  assert.equal(calls.length, 0);
  await importVoice({ ...request, onProgress: async () => { throw new Error("ignored"); } });
  assert.deepEqual(readdirSync(voices), ["demo.wav"]);
});

test("media tool exit bounds inherited stderr wait", { skip: process.platform === "win32" }, async t => {
  const { voices } = fixture(t, { "yt-dlp": "inherit" });
  const start = Date.now();
  await importVoice(request);
  assert.ok(Date.now() - start < 2700);
  assert.deepEqual(readdirSync(voices), ["demo.wav"]);
});

test("re-import after deletion returns the exact fresh ID used by the scanner", async t => {
  const { filePath } = fixture(t);
  const previous = process.env.VOXCPM_PRELOAD;
  process.env.VOXCPM_PRELOAD = "0";
  let dispose, provider;
  const ctx = {
    petApi7340: { voice: { register(p) { provider = p; return () => { provider = undefined; }; } } },
    effect(fn) { dispose = fn(); },
  };
  try {
    apply(ctx);
    const lib = getVoiceLibrary(ctx, { getProtectedVoices: () => [] });
    const input = { filePath, name: "new voice", rightsConfirmed: true, promptText: "mock" };
    const seen = new Set();
    for (let i = 0; i < 3; i++) {
      const expected = lib.checkName(input.name).voiceId;
      const result = await importVoice(input);
      assert.equal(result.voiceId, expected);
      const [item] = lib.refresh();
      assert.equal(item.id, expected);
      assert.equal(provider.voices[0].id, expected);
      assert.ok(!seen.has(item.id));
      seen.add(item.id);
      const ticket = lib.prepareDelete(item);
      lib.confirmDelete({ ...ticket, confirmed: true });
      assert.equal(provider, undefined);
    }
  } finally {
    await dispose?.();
    if (previous === undefined) delete process.env.VOXCPM_PRELOAD;
    else process.env.VOXCPM_PRELOAD = previous;
  }
});

test("same-name reimport and a literal suffixed ID cannot acquire the same cache key", async t => {
  const { voices, filePath } = fixture(t);
  mkdirSync(retirementPath(voices, "demo"));
  const first = importVoice({ filePath, name: "demo", rightsConfirmed: true });
  await assert.rejects(importVoice({ filePath, name: "demo-2", rightsConfirmed: true }), { code: "NAME_CONFLICT" });
  assert.equal((await first).voiceId, "demo-2");
  assert.ok(!existsSync(join(voices, "demo-2.wav")));
});
