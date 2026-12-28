// This file runs in its own Node test process. No installed model, torch, DSH,
// user profile or personal recordings are used, even when run on a developer Mac.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  readdirSync, rmdirSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { pythonPath, runtimePaths, workerEnvironment } from "../index.js";

const windows = process.platform === "win32";
const systemTemp = tmpdir();
const basePython = process.env.TEST_PYTHON || (windows ? "python.exe" : "python3");

test("Windows path rules: profile, explicit executable, venv, Conda and PATH", () => {
  const home = "C:\\Profiles\\用户 Name";
  const venv = win32.join(home, "voxcpm-env", "Scripts", "python.exe");
  const other = "D:\\External Env";
  const env = { VIRTUAL_ENV: other, CONDA_PREFIX: "E:\\conda" };
  const find = (args, files) => pythonPath("win32", home, args, path => files.includes(path));
  const active = win32.join(other, "Scripts", "python.exe");
  const conda = "E:\\conda\\python.exe";
  assert.equal(find(env, [venv, active, conda]), venv);
  assert.equal(find(env, [active, conda]), active);
  assert.equal(find(env, [conda]), conda);
  assert.equal(find(env, []), "python.exe");
  assert.equal(find({ VOXCPM_PYTHON: "custom.exe" }, [venv]), "custom.exe");
  assert.equal(find({ VOXCPM_PYTHON: '"%userprofile%/custom dir/python.exe"' }, [venv]),
    win32.join(home, "custom dir", "python.exe"));
  assert.equal(find({ VOXCPM_PYTHON: "~\\env\\Scripts\\python.exe" }, []),
    win32.join(home, "env", "Scripts", "python.exe"));
  assert.equal(find({ VIRTUAL_ENV: other, CONDA_PREFIX: other }, [active]), active);
});

test("Windows local paths, UNC, DSH_HOME and model identifiers remain distinct", () => {
  const home = "C:\\Profiles\\演示";
  const settings = env => runtimePaths("win32", home, env, () => false);
  assert.equal(settings({}).voicesDir, win32.join(home, ".dsh", "dsh-pet-voxcpm", "voices"));
  assert.equal(settings({}).modelArg, "openbmb/VoxCPM2");
  const opts = settings({
    DSH_HOME: "D:/Pet Data",
    VOXCPM_MODEL: '"D:\\Model Files\\版本 2"',
    NUMBA_CACHE_DIR: "~/缓存",
    HF_HOME: "%USERPROFILE%/hub root",
  });
  assert.equal(opts.modelArg, "D:\\Model Files\\版本 2");
  assert.equal(opts.voicesDir, "D:\\Pet Data\\dsh-pet-voxcpm\\voices");
  assert.equal(opts.cache.NUMBA_CACHE_DIR, win32.join(home, "缓存"));
  assert.equal(opts.cache.HF_HOME, win32.join(home, "hub root"));
  const share = "\\\\server\\share\\Voice Bank";
  assert.equal(settings({ VOXCPM_VOICES_DIR: share }).voicesDir, share);
  assert.equal(settings({ VOXCPM_MODEL: share }).modelArg, share);
});

async function assertGone(pid) {
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(pid, 0); // existence probe only, never signal a process
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    await delay(50);
  }
  assert.fail(`Worker PID ${pid} survived shutdown`);
}

async function waitFor(check) {
  for (let n = 0; n < 80; n++) {
    if (check()) return;
    await delay(100);
  }
  assert.fail("expected event did not occur within 8 seconds");
}

test("empty installation watches for the first recording, removal and re-registration", async t => {
  const root = mkdtempSync(join(tmpdir(), "empty voices "));
  const voices = join(root, "voices");
  const reference = join(voices, "测 试.WAV");
  let cleanup, registered;
  t.after(async () => {
    await cleanup?.();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  Object.assign(process.env, {
    TMPDIR: root, TMP: root, TEMP: root, DSH_HOME: root,
    VOXCPM_VOICES_DIR: voices, VOXCPM_PRELOAD: "0",
  });
  for (const file of ["index.js", "tts-text.js", "tts-rules.js", "catalog.js", "voice-library.js", "package.json"]) copyFileSync(file, join(root, file));
  const { apply } = await import(pathToFileURL(join(root, "index.js")));
  let calls = 0;
  apply({
    petApi7340: { voice: { register(p) {
      assert.ok(p.voices.length);
      assert.equal(registered, undefined);
      registered = p;
      calls++;
      return () => { registered = undefined; };
    } } },
    effect(fn) { cleanup = fn(); },
  });
  assert.equal(calls, 0);
  writeFileSync(reference, "");
  await waitFor(() => registered?.voices[0]?.id === "测-试");
  unlinkSync(reference);
  await waitFor(() => !registered);
  writeFileSync(reference, "");
  await waitFor(() => calls === 2);
  await cleanup();
  assert.equal(registered, undefined);
});

// Exercise dsh-pet itself when its pinned source is supplied. Only these four
// dependency-free modules are loaded, in an isolated ESM directory.
async function loadVoiceService(root, source) {
  const dir = join(root, "service");
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  for (const file of ["registry.ts", "speak.ts", "types.ts", "cache.ts"]) {
    copyFileSync(join(source, file), join(dir, file));
  }
  const { registerVoiceProvider } = await import(pathToFileURL(join(dir, "registry.ts")));
  const { createVoiceService } = await import(pathToFileURL(join(dir, "speak.ts")));
  const messages = [];
  const service = createVoiceService({
    userRoot: dir, log: { info: line => messages.push(line) },
  });
  return { registerVoiceProvider, messages, service, dir };
}

// A real venv is important on Windows: Scripts/python.exe may redirect to a
// second process. Verify the PID reported inside Python, not just child.pid.
test(`native ${process.platform}/${process.arch} venv: discovery, offline cache, CPU, IPC and lifecycle`,
  { timeout: 90000 }, async t => {
    const root = realpathSync(mkdtempSync(join(systemTemp, "语音 test ")));
    const home = join(root, "home");
    const venv = join(home, "voxcpm-env");
    const plugin = join(root, "plugin 中文");
    const dsh = join(home, "DSH data");
    const voices = join(dsh, "dsh-pet-voxcpm", "voices");
    const cache = join(home, "模型 cache");
    const stamp = join(cache, "mock.snapshot");
    const records = join(cache, "events.jsonl");
    let diagnostics = "";
    let cleanup;
    t.after(async () => {
      await cleanup?.();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    for (const dir of [plugin, voices, cache]) mkdirSync(dir, { recursive: true });
    for (const file of ["index.js", "tts-text.js", "tts-rules.js", "catalog.js", "voice-library.js", "worker.py", "package.json"]) {
      copyFileSync(file, join(plugin, file));
    }
    for (const key of ["VOXCPM_PYTHON", "VOXCPM_VOICES_DIR", "VIRTUAL_ENV", "CONDA_PREFIX", "PYTHONHOME"]) {
      delete process.env[key];
    }
    Object.assign(process.env, {
      USERPROFILE: home, HOME: home, DSH_HOME: dsh, TMP: root, TEMP: root, TMPDIR: root,
      PYTHONPATH: plugin, PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1",
      VOXCPM_MODEL: "fixture/model", VOXCPM_DEVICE: "cpu", VOXCPM_PRELOAD: "0",
      VOXCPM_TIMEOUT_MS: "12000", VOXCPM_SHUTDOWN_MS: "1000", VOXCPM_MAX_REQUESTS: "4",
      HF_HOME: cache, HF_HUB_CACHE: "~/模型 cache", NUMBA_CACHE_DIR: "~/jit cache",
      HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", PIP_NO_INDEX: "1",
    });
    assert.equal(homedir(), home);
    const setup = spawnSync(basePython, ["-m", "venv", "--without-pip", venv], {
      encoding: "utf8", timeout: 30000, env: workerEnvironment(process.env, { HF_HOME: cache }),
    });
    assert.equal(setup.status, 0, setup.stderr || String(setup.error));
    const interpreter = join(venv, windows ? "Scripts/python.exe" : "bin/python");
    assert.ok(existsSync(interpreter));
    assert.equal(pythonPath(process.platform, home, {}), interpreter);

    // Fail closed on any attempt to use a network connection.
    const put = (name, content) => writeFileSync(join(plugin, name), content);
    put("torch.py", `
class cuda:
    @staticmethod
    def is_available():
        raise AssertionError("explicit CPU should not probe CUDA")
`);
    put("huggingface_hub.py", `
def snapshot_download(**kwargs):
    raise AssertionError("test must never download")
`);
    put("voxcpm.py", `
import json, os, sys, time
from pathlib import Path
cache = Path(os.environ["HF_HUB_CACHE"])
def record(**fields):
    with (cache / "events.jsonl").open("a", encoding="utf-8") as out:
        print(json.dumps(dict(pid=os.getpid(), **fields)), file=out)

class VoxCPM:
    @classmethod
    def from_pretrained(cls, model, **opts):
        assert opts["device"] == "cpu" and opts["local_files_only"]
        assert os.environ["HF_HUB_OFFLINE"] == os.environ["TRANSFORMERS_OFFLINE"] == "1"
        assert os.environ["HF_HUB_DISABLE_TELEMETRY"] == "1"
        assert sys.flags.utf8_mode == 1
        assert Path(os.environ["NUMBA_CACHE_DIR"]).is_dir()
        assert model == "fixture/model"
        if not (cache / "mock.snapshot").is_file():
            raise RuntimeError("offline mock cache missing")
        record(event="load", prefix=sys.prefix, python=sys.executable)
        obj = cls()
        obj.tts_model = type("T", (), {"sample_rate": 16000})
        return obj

    def generate(self, text, **opts):
        record(event="generate", text=text, reference=opts["reference_wav_path"])
        if text == "crash":
            os._exit(17)
        if text == "block":
            (cache / "blocked").touch()
            time.sleep(30)
        return bytes(640)
`);
    put("soundfile.py", `
import wave
def write(buffer, wav, rate, format, subtype):
    assert format == "WAV" and subtype == "PCM_16"
    with wave.open(buffer, "wb") as out:
        out.setparams((1, 2, rate, 0, "NONE", ""))
        out.writeframes(wav)
`);
    const reference = join(voices, "本地 声音.WaV");
    writeFileSync(reference, "synthetic fixture");
    const { apply } = await import(pathToFileURL(join(plugin, "index.js")));
    const host = process.env.TEST_PET_VOICE_DIR &&
      await loadVoiceService(root, process.env.TEST_PET_VOICE_DIR);
    let provider;
    apply({
      logger: () => ({ debug(line) { diagnostics += line + "\n"; } }),
      petApi7340: { voice: { register(p) {
        const unregister = host ? host.registerVoiceProvider(p) : null;
        provider = p;
        return () => { unregister?.(); provider = null; };
      } } },
      effect(fn) { cleanup = fn(); },
    });
    assert.deepEqual(provider.voices.map(v => v.id), ["本地-声音"]);
    const run = (text, signal) => provider.synthesize({ text, voice: "本地-声音", signal });
    const events = () => readFileSync(records, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
    const loads = () => events().filter(e => e.event === "load");
    await assert.rejects(run("miss"), {
      message: "Offline model load failed. Check VOXCPM_MODEL and local cache.",
    });
    assert.equal(existsSync(stamp), false);
    writeFileSync(stamp, "fixture only");
    const input = "测试引号 \"，换行\n和表情 🎤";
    const audio = Buffer.from(await run(input));
    assert.equal(audio.toString("ascii", 0, 4), "RIFF");
    assert.equal(audio.toString("ascii", 8, 12), "WAVE");
    assert.equal(audio.readUInt32LE(24), 16000);
    assert.equal(events().at(-1).text, input);
    assert.equal(events().at(-1).reference, reference);
    assert.equal(realpathSync(loads()[0].prefix), realpathSync(venv));
    assert.equal(realpathSync(loads()[0].python), realpathSync(interpreter));
    await run("reuse");
    assert.equal(loads().length, 1);
    const crash = assert.rejects(run("crash"), /exited|EPIPE|ECONNRESET/);
    await Promise.all([crash, run("recovered")]);
    assert.equal(loads().length, 2);
    const blocked = loads()[1].pid;
    const deadline = new AbortController();
    const aborted = assert.rejects(run("block", deadline.signal), /timeout/);
    // Trigger the deadline only after the interpreter is inside generate().
    await waitFor(() => existsSync(join(cache, "blocked")));
    deadline.abort(new DOMException("test deadline", "TimeoutError"));
    await Promise.all([aborted, run("after deadline")]);
    assert.equal(loads().length, 3);
    assert.ok(events().some(e => e.text === "block" && e.pid === blocked));
    await assertGone(blocked);
    if (host) {
      await t.test("dsh-pet 0.4.14 registry and WAV cache: miss, hit, switch voice", async () => {
        const { service, messages, dir } = host;
        writeFileSync(join(voices, "切换.flac"), "fixture");
        await waitFor(() => service.list().providers[0]?.voices.length === 2);
        const count = () => events().filter(e => e.event === "generate").length;
        const initial = count();
        const input = { voice: "voxcpm/本地-声音", text: "缓存测试" };
        const first = await service.speak(input);
        assert.equal(first.ok, true);
        assert.equal(first.contentType, "audio/wav");
        assert.equal(readFileSync(first.file).toString("ascii", 0, 4), "RIFF");
        assert.equal(count(), initial + 1);
        assert.deepEqual(await service.speak(input), first);
        assert.equal(count(), initial + 1);
        const other = await service.speak({ ...input, voice: "voxcpm/切换" });
        assert.equal(other.ok, true);
        assert.notEqual(other.file, first.file);
        assert.equal(count(), initial + 2);
        assert.equal(loads().length, 3);
        assert.deepEqual(messages.map(m => m.match(/cache=(\w+)/)[1]), ["miss", "hit", "miss"]);
        assert.equal(readdirSync(join(dir, "voice-cache")).length, 2);
      });
      await t.test("dsh-pet 0.4.14 recovers from an empty cache entry and a blocked atomic write", async () => {
        const { service, dir } = host;
        const input = { voice: "voxcpm/本地-声音", text: "临时缓存恢复" };
        const generated = () => events().filter(e => e.event === "generate" && e.text === input.text).length;
        const first = await service.speak(input);
        assert.equal(first.ok, true);
        assert.equal(dirname(first.file), join(dir, "voice-cache"));
        assert.equal(generated(), 1);
        const expected = readFileSync(first.file);
        assert.ok(expected.length > 44);
        writeFileSync(first.file, "");

        // A directory obstructs the staging file on all platforms, even as root.
        const staging = first.file + ".part";
        mkdirSync(staging);
        try {
          const blocked = await service.speak(input);
          assert.deepEqual(blocked, { ok: false, reason: "generate-error", message: "voice synthesis failed" });
          assert.equal(generated(), 2);
          assert.equal(readFileSync(first.file).length, 0);
        } finally {
          rmdirSync(staging);
        }

        assert.deepEqual(await service.speak(input), first);
        assert.deepEqual(readFileSync(first.file), expected);
        assert.equal(existsSync(staging), false);
        assert.equal(generated(), 3);
        assert.deepEqual(await service.speak(input), first);
        assert.equal(generated(), 3);
        assert.equal(loads().length, 3);
      });
    }
    const last = loads()[2].pid;
    await cleanup();
    assert.equal(provider, null);
    if (host) assert.deepEqual(host.service.list().providers, []);
    await assertGone(last);
    assert.match(diagnostics, /worker exited code=0 signal=null/);
  });
