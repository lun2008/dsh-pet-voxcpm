import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, realpathSync, renameSync, linkSync, symlinkSync, unlinkSync, mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const root = mkdtempSync(join(tmpdir(), "voxcpm test "));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
const voices = join(root, "voices");
mkdirSync(voices);
mkdirSync(join(root, "assets"));
const python = process.env.TEST_PYTHON || (process.platform === "win32" ? "python.exe" : "python3");
Object.assign(process.env, {
  TMPDIR: root, TEMP: root, TMP: root, PYTHONPATH: root, PYTHONIOENCODING: "utf-8",
  DSH_HOME: root, HF_HOME: join(root, "hf"), HF_HUB_OFFLINE: "1",
  PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1", GPU: "",
  VOXCPM_VOICES_DIR: voices, VOXCPM_PYTHON: python, VOXCPM_DEVICE: "auto",
  VOXCPM_MODEL: "mock/model", VOXCPM_PRELOAD: "0", VOXCPM_SHUTDOWN_MS: "250", VOXCPM_MAX_REQUESTS: "3", NUMBA_CACHE_DIR: join(root, "cache"),
});
for (const file of ["index.js", "tts-text.js", "tts-rules.js", "catalog.js", "voice-library.js", "worker.py", "package.json"]) copyFileSync(file, join(root, file));
const put = (path, data = "") => writeFileSync(join(root, path), data);
put("voices/小 明.WAV");
put("voices/小 明.prompt.txt", "你好");
put("voices/test.mp3");
put("voices/test.ogg");
put("assets/test.flac");
put("voices/skip.txt");
put("torch.py", `
import os, types
def available():
    if os.getenv("GPU") == "broken":
        raise RuntimeError("simulated CUDA driver error")
    return os.getenv("GPU") == "cuda"
cuda = types.SimpleNamespace(is_available=available, device_count=lambda: 2)
def mps_available():
    if os.getenv("GPU") == "mps-broken":
        raise OSError("mock MPS probe")
    return os.getenv("GPU") == "mps"
backends = types.SimpleNamespace(mps=types.SimpleNamespace(is_available=mps_available))
`);
put("huggingface_hub.py", `
def snapshot_download(repo_id):
    assert repo_id == "mock/model"
`);
put("soundfile.py", `
def write(buffer, wav, rate, format, subtype):
    assert (rate, format, subtype) == (48000, "WAV", "PCM_16")
    buffer.write(getattr(wav, "payload", wav))
`);
put("voxcpm.py", `
import os, sys, time, json, weakref
# Simulate a denied prompt without relying on the test user or filesystem ACLs.
original_open = os.open
def guarded_open(path, *args, **kw):
    if str(path).endswith("denied.prompt.txt"):
        raise PermissionError("synthetic permission failure")
    return original_open(path, *args, **kw)
os.open = guarded_open
class Wave:
    pass
class VoxCPM:
    @classmethod
    def from_pretrained(cls, model, **kw):
        print("library noise")
        if model == "missing":
            raise RuntimeError("cache miss")
        assert os.environ["HF_HUB_OFFLINE"] == "1" and kw["local_files_only"]
        assert not kw["load_denoiser"] and not kw["optimize"]
        obj = cls()
        obj.tts_model = type("T", (), {"sample_rate": 48000})
        return obj
    def generate(self, text, **kw):
        if text == "exit": os._exit(7)
        if text == "hang": time.sleep(15)
        if text == "slow": time.sleep(0.1)
        if text == "error": raise ValueError("mock inference")
        if text == "privacy-check":
            print("Authorization: Bearer test-marker-42", file=sys.stderr)
            raise RuntimeError("test-marker-42 " + kw["reference_wav_path"])
        paths = {key: os.getenv(key) for key in [
            "TMPDIR", "TMP", "TEMP", "NUMBA_CACHE_DIR", "CUDA_CACHE_PATH",
            "TORCHINDUCTOR_CACHE_DIR", "TRITON_CACHE_DIR", "TORCH_EXTENSIONS_DIR"]}
        payload = json.dumps(dict(text=text, pid=os.getpid(), cwd=os.getcwd(), paths=paths,
            script=os.path.dirname(os.path.abspath(sys.argv[0])), **kw)).encode()
        if text == "tracked-wave":
            wave = Wave()
            wave.payload = payload
            self.previous = weakref.ref(wave)
            return wave
        if text == "check-release" and self.previous() is not None:
            raise RuntimeError("previous waveform retained")
        return payload
`);
let diagnostics = "";
const { apply, pythonPath, workerEnvironment } = await import(pathToFileURL(join(root, "index.js")));

function fixture(t, timeout = 4000, overrides = {}, install = apply) {
  const old = { ...process.env };
  Object.assign(process.env, { VOXCPM_TIMEOUT_MS: String(timeout) }, overrides);
  let provider, cleanup, unregisterCount = 0;
  try {
    install({
      logger: () => ({ debug(line) { diagnostics += line + "\n"; } }),
      petApi7340: { voice: { register(p) { provider = p; return () => { unregisterCount++; }; } } },
      effect(fn) { cleanup = fn(); },
    });
  } finally {
    for (const key of ["VOXCPM_TIMEOUT_MS", ...Object.keys(overrides)]) {
      if (key in old) process.env[key] = old[key];
      else delete process.env[key];
    }
  }
  t.after(async () => {
    await cleanup();
    assert.equal(unregisterCount, 1);
  });
  function run(text, signal, voice = "test") {
    return provider.synthesize({ voice, text, signal }).then(bytes => JSON.parse(Buffer.from(bytes)));
  }
  return { run, provider, cleanup };
}

function invoke(args, input = "", gpu = "") {
  return spawnSync(python, args, {
    cwd: root, input, encoding: "utf8", timeout: 5000,
    env: {
      ...workerEnvironment(process.env, { HF_HOME: join(root, "hf"), NUMBA_CACHE_DIR: join(root, "cache") }),
      GPU: gpu, VOXCPM_VOICES_DIR: voices,
    },
  });
}

test("Python syntax", () => {
  const r = invoke(["-m", "py_compile", "worker.py"]);
  assert.equal(r.status, 0, r.stderr || String(r.error));
});
test("OS paths and overrides (simulated)", () => {
  for (const os of ["darwin", "linux"]) {
    assert.equal(pythonPath(os, "/a", {}, () => true), "/a/voxcpm-env/bin/python");
    assert.equal(pythonPath(os, "/a", {}, () => false), "python3");
  }
  assert.equal(pythonPath("win32", "C:/A B", {}, () => true), "C:\\A B\\voxcpm-env\\Scripts\\python.exe");
  assert.equal(pythonPath("win32", "C:/A", {}, () => false), "python.exe");
  assert.equal(pythonPath("linux", "/a", { VOXCPM_PYTHON: "custom" }), "custom");
});
test("scan, source priority, prompt and live refresh", async t => {
  const { run, provider } = fixture(t);
  assert.equal(provider.voices.length, 4);
  assert.match((await run("ok")).reference_wav_path, /voices[/\\]test\.mp3$/);
  assert.match((await run("ok", null, "test-3")).reference_wav_path, /assets[/\\]test.flac$/);
  const result = await run("中文", null, "小-明");
  assert.equal(result.prompt_text, "你好");
  assert.deepEqual([result.cfg_value, result.inference_timesteps, result.seed], [2, 10, 42]);
  put("voices/new.wav");
  for (let i = 0; i < 70 && provider.voices.length === 4; i++) await delay(100);
  assert.equal(provider.voices.length, 5);
  await assert.rejects(run("x", null, "unknown"), /未知/);
});
test("bounded FIFO, reuse and recoverable inference error", async t => {
  const { run } = fixture(t);
  const order = [];
  const tasks = ["slow", "two", "three"].map(text => run(text).then(r => {
    order.push(r.text);
    return r.pid;
  }));
  await assert.rejects(run("four"), /queue full/);
  assert.equal(new Set(await Promise.all(tasks)).size, 1);
  assert.deepEqual(order, ["slow", "two", "three"]);
  await assert.rejects(run("error"), { message: "VoxCPM synthesis failed. Check reference audio and dependencies." });
  assert.equal((await run("ok")).text, "ok");
});
test("worker exit rejects active and restarts for next", async t => {
  const { run } = fixture(t);
  await Promise.all([assert.rejects(run("exit"), /exited/), run("ok")]);
});
test("timeout and recovery", async t => {
  const { run } = fixture(t, process.platform === "win32" ? 3500 : 1200);
  await run("prime");
  await assert.rejects(run("hang"), /timeout/);
  await run("ok");
});
test("queued abort, active abort, disposal and late calls", async t => {
  const { run, cleanup } = fixture(t);
  const a = new AbortController(), b = new AbortController();
  const first = assert.rejects(run("hang", a.signal), /aborted/);
  const second = assert.rejects(run("next", b.signal), /aborted/);
  b.abort();
  await second;
  a.abort();
  await first;
  await run("ok");
  const pending = [run("hang"), run("next")].map(p => assert.rejects(p, /disposed/));
  cleanup();
  await Promise.all(pending);
  await assert.rejects(run("late"), /disposed/);
});
test("missing interpreter", async t => {
  await assert.rejects(fixture(t, 3000, { VOXCPM_PYTHON: join(root, "missing") }).run("x"), /VOXCPM_PYTHON/);
});
test("load-error reaches all callers", async t => {
  const { run } = fixture(t, 3000, { VOXCPM_MODEL: "missing" });
  await Promise.all(["x", "y"].map(text => assert.rejects(run(text), {
    message: "Offline model load failed. Check VOXCPM_MODEL and local cache.",
  })));
});
test("mock download, device selection and malformed request recovery", () => {
  const download = invoke(["worker.py", "--download-only", "--model", "mock/model"]);
  assert.equal(download.status, 0, download.stderr);
  for (const gpu of ["cpu", "cuda", "mps", "cuda:1"]) {
    const request = { id: 4, text: "Hi", referenceWavPath: join(voices, "test.mp3"), steps: 0 };
    const result = invoke(["worker.py", "--device", gpu === "cuda:1" ? gpu : "auto"],
      "bad\n" + JSON.stringify(request) + "\n" + JSON.stringify({ ...request, steps: 5 }) + "\n", gpu.split(":")[0]);
    assert.equal(result.status, 0, result.stderr);
    const messages = result.stdout.trim().split("\n").map(line => JSON.parse(line.replace(/^@@RESULT@@/, "")));
    assert.equal(messages[1].device, gpu);
    assert.deepEqual(messages.slice(2).map(m => m.ok), [false, false, true]);
    assert.equal(messages[4].id, 4);
  }
  assert.match(invoke(["worker.py", "--device", "cuda"]).stdout, /unavailable/);
});
test("log rotation in a private worker directory", async t => {
  const { run } = fixture(t);
  const { cwd } = await run("prime");
  const file = join(cwd, "dsh-pet-voxcpm.log");
  assert.ok(existsSync(file));
  writeFileSync(file, "x".repeat(1024 * 1024));
  await run("rotate");
  assert.equal(statSync(file + ".1").size, 1024 * 1024);
});

test("bad worker frames and closed stdin reject without hanging", async t => {
  t.after(() => copyFileSync("worker.py", join(root, "worker.py")));
  const { run } = fixture(t);
  for (const [frame, pattern] of [
    ["{", /Invalid worker JSON/],
    ["null", /Invalid worker response/],
    ['{"id":3,"ok":true,"audioBase64":"!!!!"}', /audioBase64/],
  ]) {
    put("worker.py", `import sys
print('@@RESULT@@{"event":"ready"}', flush=True)
sys.stdin.readline()
print('@@RESULT@@${frame}', flush=True)
`);
    await assert.rejects(run("bad"), pattern);
  }
  put("worker.py", `import os, time
os.close(0)
print('@@RESULT@@{"event":"ready"}', flush=True)
time.sleep(10)
`);
  await assert.rejects(run("closed".repeat(50000)), /EPIPE|ECONNRESET|closed|EOF|broken pipe|ECANCELED/i);
});

test("startup timeout settles queued requests and allows a fresh start", async t => {
  t.after(() => copyFileSync("worker.py", join(root, "worker.py")));
  put("worker.py", "import time\ntime.sleep(15)\n");
  const timeout = process.platform === "win32" ? 3000 : 1200;
  const { run } = fixture(t, timeout);
  const times = await Promise.all(["one", "two"].map(async text => {
    await assert.rejects(run(text), /timeout/);
    return Date.now();
  }));
  assert.ok(Math.abs(times[1] - times[0]) < timeout / 2, "queue wait must count toward timeout");
  copyFileSync("worker.py", join(root, "worker.py"));
  await run("ok");
});

const logs = () => diagnostics;

test("three preload cycles reach ready before synthesis and exit through EOF", async t => {
  for (let i = 0; i < 3; i++) {
    const offset = logs().length;
    const { run, cleanup } = fixture(t, 4000, { VOXCPM_PRELOAD: "1", VOXCPM_SHUTDOWN_MS: "3000" });
    for (let n = 0; n < 100 && !logs().slice(offset).includes("worker ready"); n++) await delay(25);
    assert.match(logs().slice(offset), /worker ready/);
    await run("ok");
    await cleanup();
    const segment = logs().slice(offset);
    assert.equal(segment.match(/worker starting/g)?.length, 1);
    assert.match(segment, /exited code=0 signal=null/);
    assert.doesNotMatch(segment, /resource_tracker|SIGTERM|SIGKILL/);
  }
});

test("dispose delivers in-flight reply, rejects waiting entries and unregisters once", async t => {
  const { run, cleanup } = fixture(t, 3000, { VOXCPM_SHUTDOWN_MS: "2000" });
  await run("prime");
  const active = run("slow");
  const waiting = assert.rejects(run("never"), /disposed/);
  const stopped = cleanup();
  assert.equal(cleanup(), stopped);
  assert.equal((await active).text, "slow");
  await Promise.all([stopped, waiting]);
  await assert.rejects(run("late"), /disposed/);
});

test("host deadline, explicit cancellation and FIFO recovery", async t => {
  const { run } = fixture(t);
  await run("prime");
  const timed = assert.rejects(run("hang", AbortSignal.timeout(50)), /timeout/);
  const next = run("two");
  await timed;
  assert.equal((await next).text, "two");
  const c = new AbortController();
  const active = assert.rejects(run("slow", c.signal), /aborted/);
  const queued = run("three");
  c.abort();
  await active;
  assert.equal((await queued).text, "three");
});

test("relocated desktop link follows new script and private cwd after crash", async t => {
  const before = join(root, "original");
  const after = join(root, "移动 plugin");
  const modules = join(root, "profiles", "desktop", "node_modules");
  const link = join(modules, "dsh-pet-voxcpm");
  mkdirSync(modules, { recursive: true });
  mkdirSync(before);
  for (const file of ["index.js", "tts-text.js", "tts-rules.js", "catalog.js", "voice-library.js", "worker.py", "package.json"]) copyFileSync(file, join(before, file));
  symlinkSync(before, link, "junction");
  const plugin = await import(pathToFileURL(join(link, "index.js")));
  const { run } = fixture(t, 4000, { DSH_HOME: root }, plugin.apply);
  const first = await run("prime");
  assert.equal(realpathSync(first.script), realpathSync(before));
  const offset = logs().length;
  await assert.rejects(run("exit"), /exited/);
  // EOF can reject the request before Windows releases the worker's cwd.
  for (let i = 0; i < 120 && !logs().slice(offset).includes("worker exited code="); i++) {
    await delay(25);
  }
  assert.match(logs().slice(offset), /worker exited code=7/);
  unlinkSync(link);
  renameSync(before, after);
  symlinkSync(after, link, "junction");
  const second = await run("again");
  assert.equal(realpathSync(second.script), realpathSync(after));
  assert.notEqual(first.pid, second.pid);
  assert.notEqual(first.cwd, second.cwd);
  assert.ok(!existsSync(first.cwd));
});

test("stuck worker uses platform-specific escalation only after EOF grace", async t => {
  t.after(() => copyFileSync("worker.py", join(root, "worker.py")));
  const start = logs().length;
  put("worker.py", `import signal,time,sys
signal.signal(signal.SIGTERM,signal.SIG_IGN)
print('@@RESULT@@{"event":"ready"}',flush=True)
sys.stdin.readline()
time.sleep(20)
`);
  const { run, cleanup } = fixture(t);
  const pending = assert.rejects(run("hang"), /disposed/);
  for (let n = 0; n < 100 && !logs().slice(start).includes("worker ready"); n++) await delay(20);
  await Promise.all([cleanup(), pending]);
  if (process.platform === "win32") {
    assert.match(logs().slice(start), /EOF grace expired, terminating Windows worker tree/);
    assert.doesNotMatch(logs().slice(start), /ignored SIGTERM/);
  } else {
    assert.match(logs().slice(start), /EOF grace expired[\s\S]*ignored SIGTERM[\s\S]*signal=SIGKILL/);
  }
});

test("failed preload leaves the next request able to restart", async t => {
  t.after(() => copyFileSync("worker.py", join(root, "worker.py")));
  const start = logs().length;
  put("worker.py", "raise SystemExit(9)\n");
  const { run } = fixture(t, 3000, { VOXCPM_PRELOAD: "1" });
  for (let n = 0; n < 100 && !logs().slice(start).includes("exited code=9"); n++) await delay(25);
  assert.match(logs().slice(start), /exited code=9/);
  copyFileSync("worker.py", join(root, "worker.py"));
  assert.equal((await run("ok")).text, "ok");
});

test("auto recovers from a CUDA probe error, explicit CUDA refuses a silent fallback", () => {
  const auto = invoke(["worker.py"], "", "broken");
  assert.equal(auto.status, 0, auto.stderr);
  assert.match(auto.stdout, /"device": "cpu"/);
  assert.match(auto.stderr, /CUDA probe failed/);
  for (const [device, gpu] of [["cuda", "broken"], ["cuda:2", "cuda"], ["cuda:-1", "cuda"]]) {
    const r = invoke(["worker.py", "--device", device], "", gpu);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /load-error/);
    assert.doesNotMatch(r.stdout, /"event": "ready"/);
  }
});

test("UTF-8 BOM and CRLF input, non-ASCII prompt, large payload, EOF and clean stdout", () => {
  const path = join(voices, "小 明.WAV");
  put("voices/小 明.prompt.txt", "\uFEFF第一行\r\n第二行\r\n");
  const text = "测试🎤 ".repeat(12000);
  const frame = JSON.stringify({ id: 25, text, referenceWavPath: path });
  const r = invoke(["worker.py", "--device", "cpu"], "\uFEFF" + frame + "\r\n");
  assert.equal(r.status, 0, r.stderr || String(r.error));
  assert.match(r.stderr, /library noise/);
  assert.ok(!r.stdout.includes("\r"));
  const messages = r.stdout.trimEnd().split("\n").map(line => {
    assert.ok(line.startsWith("@@RESULT@@"));
    return JSON.parse(line.slice(10));
  });
  assert.deepEqual(messages.slice(0, 2).map(row => row.event), ["loading", "ready"]);
  assert.equal(messages.length, 3);
  assert.equal(messages[2].id, 25);
  const payload = JSON.parse(Buffer.from(messages[2].audioBase64, "base64"));
  assert.equal(payload.text, text);
  assert.equal(payload.prompt_text, "第一行\n第二行");
  assert.equal(payload.prompt_wav_path, path);
});

test("worker allowlist preserves runtime settings but excludes unrelated secrets", () => {
  const required = {
    PATH: "bin", SYSTEMROOT: "system", USERPROFILE: "profile", HOME: "home",
    PYTHONPATH: "modules", PYTHONHOME: "interpreter", VIRTUAL_ENV: "venv", CONDA_PREFIX: "conda",
    PYTORCH_ENABLE_MPS_FALLBACK: "1", PYTORCH_MPS_HIGH_WATERMARK_RATIO: "1.5",
    CUDA_VISIBLE_DEVICES: "0", CUDA_PATH: "cuda", PYTORCH_CUDA_ALLOC_CONF: "expandable_segments:True",
    LD_LIBRARY_PATH: "lib", DYLD_LIBRARY_PATH: "lib", OMP_NUM_THREADS: "2",
  };
  const cache = { HF_HOME: "hub", NUMBA_CACHE_DIR: "jit", TORCH_HOME: "torch", HF_HUB_CACHE: "snapshots" };
  const forbidden = {
    HF_TOKEN: "dummy", HF_TOKEN_PATH: "dummy", CUDA_API_KEY: "dummy", PYTHON_PRIVATE_KEY: "dummy",
    OPENAI_API_KEY: "dummy", GITHUB_TOKEN: "dummy", HTTPS_PROXY: "dummy", UNRELATED: "dummy",
  };
  const env = workerEnvironment({ ...required, ...forbidden, HF_HUB_OFFLINE: "0" },
    { ...cache, ...forbidden });
  for (const [key, value] of Object.entries({ ...required, ...cache })) assert.equal(env[key], value);
  for (const key of Object.keys(forbidden)) assert.equal(Object.hasOwn(env, key), false);
  for (const key of ["HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_HUB_DISABLE_IMPLICIT_TOKEN",
    "HF_HUB_DISABLE_TELEMETRY", "PYTHONUTF8"]) assert.equal(env[key], "1");
});

test("native plugin subprocess receives only selected host variables", async t => {
  t.after(() => copyFileSync("worker.py", join(root, "worker.py")));
  put("worker.py", `import base64,json,os,sys
print('@@RESULT@@{"event":"ready"}', flush=True)
for line in sys.stdin:
    req = json.loads(line)
    observed = {
        "clean": all(k not in os.environ for k in
            ["HF_TOKEN", "GITHUB_TOKEN", "DSH_PRIVATE", "CUDA_SECRET", "HTTPS_PROXY", "VOXCPM_PYTHON"]),
        "runtime": os.getenv("CUDA_VISIBLE_DEVICES") == "2" and
            os.getenv("PYTORCH_ENABLE_MPS_FALLBACK") == "1" and
            os.getenv("HF_HUB_OFFLINE") == "1" and
            os.getenv("PYTHONUTF8") == "1" and
            os.path.isabs(os.environ["HF_HOME"]) and bool(os.getenv("PYTHONPATH")),
    }
    audio = base64.b64encode(json.dumps(observed).encode()).decode()
    print("@@RESULT@@" + json.dumps(dict(id=req["id"],ok=True,audioBase64=audio)), flush=True)
`);
  const { run } = fixture(t, 4000, {
    HF_TOKEN: "dummy", GITHUB_TOKEN: "dummy", DSH_PRIVATE: "dummy", CUDA_SECRET: "dummy",
    HTTPS_PROXY: "dummy", HF_HUB_OFFLINE: "0", CUDA_VISIBLE_DEVICES: "2", PYTORCH_ENABLE_MPS_FALLBACK: "1",
  });
  assert.deepEqual(await run("probe"), { clean: true, runtime: true });
});

test("Python limits tracebacks to frame labels and never sends exception text over IPC", () => {
  const frame = { id: 63, text: "privacy-check", referenceWavPath: join(voices, "test.mp3") };
  const r = invoke(["worker.py"], JSON.stringify(frame) + "\n");
  assert.equal(r.status, 0);
  const result = JSON.parse(r.stdout.trim().split("\n").at(-1).slice(10));
  assert.equal(result.ok, false);
  assert.equal(result.id, frame.id);
  assert.equal(result.error, "VoxCPM synthesis failed. Check reference audio and dependencies.");
  assert.match(result.trace, /^Traceback RuntimeError worker:\d+ dependency:\d+$/);
  assert.ok(!result.trace.includes(root) && !r.stdout.includes("test-marker-42"));
  const miss = invoke(["worker.py", "--model", "missing"]);
  assert.equal(miss.status, 1);
  assert.match(miss.stdout, /Traceback RuntimeError worker:\d+ dependency:\d+/);
  assert.doesNotMatch(miss.stdout, /cache miss/);
});

test("plugin keeps safe internal frames and excludes raw stderr, paths and caller input", async t => {
  const offset = logs().length;
  const { run, cleanup } = fixture(t);
  await assert.rejects(run("privacy-check"), {
    message: "VoxCPM synthesis failed. Check reference audio and dependencies.",
  });
  await assert.rejects(run("ok", null, "test-marker-42"), { message: "未知的 VoxCPM 音色" });
  await cleanup();
  const segment = logs().slice(offset);
  assert.match(segment, /Traceback RuntimeError worker:\d+ dependency:\d+/);
  assert.doesNotMatch(segment, /test-marker-42|Authorization|library noise|privacy-check/);
  assert.ok(!segment.includes(root));
});

test("legacy frames, split stderr credentials and device fields cannot leak into logs", async t => {
  t.after(() => copyFileSync("worker.py", join(root, "worker.py")));
  const offset = logs().length;
  put("worker.py", `import json,sys,time
private = "demo-private-marker"
def emit(**fields):
    print("@@RESULT@@" + json.dumps(fields),flush=True)
print("CUDA probe failed api_key=", end="", file=sys.stderr, flush=True)
time.sleep(0.04)
print(private, file=sys.stderr, flush=True)
if "legacy-load" in sys.argv:
    emit(event="load-error", error=private, trace="Traceback RuntimeError worker:12 " + private)
else:
    emit(event="ready", device=private)
    req = json.loads(sys.stdin.readline())
    emit(id=req["id"], ok=False, error=private, trace=private)
`);
  const first = fixture(t, 4000, { VOXCPM_MODEL: "legacy-load" });
  await assert.rejects(first.run("x"), {
    message: "VoxCPM load failed. Check VOXCPM_PYTHON, dependencies and model cache.",
  });
  await first.cleanup();
  const second = fixture(t);
  await assert.rejects(second.run("x"), {
    message: "VoxCPM synthesis failed. Check reference audio and dependencies.",
  });
  await second.cleanup();
  const segment = logs().slice(offset);
  assert.match(segment, /CUDA probe failed/);
  assert.match(segment, /\[trace redacted\]/);
  assert.match(segment, /worker ready device=unknown/);
  assert.doesNotMatch(segment, /demo-private-marker|api_key/);
});

test("RC: MPS probe exceptions fall back only in auto mode", () => {
  const auto = invoke(["worker.py"], "", "mps-broken");
  assert.equal(auto.status, 0);
  assert.match(auto.stdout, /"device": "cpu"/);
  assert.match(auto.stderr, /MPS probe failed/);
  assert.ok(!auto.stderr.includes("mock MPS probe"));
  for (const gpu of ["mps-broken", "cpu"]) {
    const result = invoke(["worker.py", "--device", "mps"], "", gpu);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /load-error/);
    assert.doesNotMatch(result.stdout, /"event": "ready"/);
  }
});

test("RC: blank voice name cannot invalidate a provider, deletion before dispatch is handled", async t => {
  const file = join(voices, "   .wav");
  writeFileSync(file, "");
  t.after(() => { if (existsSync(file)) unlinkSync(file); });
  const { run, provider } = fixture(t);
  const v = provider.voices.find(x => x.id === "voice");
  assert.equal(v?.name, "voice");
  const { pid } = await run("prime");
  const first = run("slow");
  const waiting = assert.rejects(run("unused", null, v.id), /参考音频不存在/);
  unlinkSync(file);
  await Promise.all([first, waiting]);
  assert.equal((await run("still available")).pid, pid);
});

test("RC: repeated crashes do not replay the active request or drop duplicate FIFO entries", async t => {
  const { run } = fixture(t);
  for (let i = 0; i < 3; i++) {
    const rejected = assert.rejects(run("exit"), /exited|EPIPE|closed/);
    const [, a, b] = await Promise.all([rejected, run("same"), run("same")]);
    assert.equal(a.text, "same");
    assert.equal(b.text, a.text);
    assert.equal(a.pid, b.pid);
  }
});

test("RC: completed waveform is released before the next generation", async t => {
  const { run } = fixture(t);
  const first = await run("tracked-wave");
  assert.equal((await run("check-release")).pid, first.pid);
});

test("RC: oversized requests are rejected before spawn even with multi-byte text", async t => {
  const { provider, run } = fixture(t);
  const before = logs().length;
  await assert.rejects(provider.synthesize({ voice: "test", text: "界".repeat(360000) }), /too large/);
  assert.doesNotMatch(logs().slice(before), /worker starting/);
  assert.equal((await run("after limit")).text, "after limit");
});

test("RC: Python rejects invalid UTF-8, long frames and unsafe IDs without losing the next frame", () => {
  const good = JSON.stringify({ id: 8, text: "ok", referenceWavPath: join(voices, "test.mp3") });
  const stream = Buffer.concat([
    Buffer.from([0xff, 10]), Buffer.from("z".repeat(1024 * 1024 + 5) + "\n"),
    Buffer.from('{"id":NaN}\n{"id":"\\ud800"}\n[]\n' + good + "\n"),
  ]);
  const r = invoke(["worker.py"], stream);
  assert.equal(r.status, 0);
  const rows = r.stdout.trim().split("\n").map(s => JSON.parse(s.slice(10))).slice(2);
  assert.deepEqual(rows.map(x => [x.id, x.ok]), [...Array(5).fill([null, false]), [8, true]]);
  assert.doesNotMatch(r.stderr, /Traceback|UnicodeDecodeError/);
});

test("RC: invalid UTF-8 replies cannot become successful JSON via replacement characters", async t => {
  t.after(() => copyFileSync("worker.py", join(root, "worker.py")));
  put("worker.py", String.raw`import sys
print('@@RESULT@@{"event":"ready"}', flush=True)
sys.stdin.readline()
sys.stdout.buffer.write(b'@@RESULT@@{"id":1,"ok":true,"audioBase64":"e30=","x":"\xff"}\n')
`);
  await assert.rejects(fixture(t).run("bad"), /UTF-8/);
});

test("RC: oversized or non-regular prompt cannot block or leak into a later request", async t => {
  const prompt = join(voices, "test.prompt.txt");
  t.after(() => { if (existsSync(prompt)) unlinkSync(prompt); });
  const { run } = fixture(t);
  const first = await run("prime");
  writeFileSync(prompt, "p".repeat(1024 * 1024 + 1));
  await assert.rejects(run("too large"), /synthesis failed/);
  unlinkSync(prompt);
  if (process.platform !== "win32") {
    symlinkSync(join(root, "package.json"), prompt);
    await assert.rejects(run("linked"), /synthesis failed/);
    unlinkSync(prompt);
  }
  assert.equal((await run("again")).pid, first.pid);
});

test("RC: deny outside roots, traversal, junctions, inaccessible prompts and linked references", t => {
  const outside = join(root, "outside");
  mkdirSync(outside);
  put("outside/fake.wav");
  put("outside/fake.prompt.txt", "outside-marker");
  put("voices/denied.wav");
  put("voices/denied.prompt.txt", "denied-marker");
  const link = join(voices, "redirect");
  symlinkSync(outside, link, "junction");
  const denied = [join(outside, "fake.wav"), join(link, "fake.wav"),
    voices + "/../voices/test.mp3", join(voices, "denied.wav"), join(voices, "missing.wav")];
  if (process.platform !== "win32") {
    symlinkSync(denied[0], join(voices, "linked.wav"));
    denied.push(join(voices, "linked.wav"));
  }
  t.after(() => {
    for (const f of ["redirect", "linked.wav", "denied.wav", "denied.prompt.txt"]) {
      if (existsSync(join(voices, f))) unlinkSync(join(voices, f));
    }
  });
  const paths = [...denied, denied[0], join(voices, "test.mp3")];
  const input = paths.map((referenceWavPath, id) => JSON.stringify({
    referenceWavPath, id, text: "ok", promptText: id === denied.length ? "explicit" : "",
  })).join("\n");
  const result = invoke(["worker.py"], input + "\n");
  assert.equal(result.status, 0);
  const rows = result.stdout.trim().split("\n").slice(2).map(line => JSON.parse(line.slice(10)));
  assert.deepEqual(rows.map(r => r.ok), [...Array(paths.length - 1).fill(false), true]);
  assert.doesNotMatch(result.stdout + result.stderr, /marker|synthetic permission|fake\.wav/);
});

test("RC: parallel workers have private temp, log and compiler caches and preserve user files", async t => {
  const opts = { CUDA_CACHE_PATH: join(root, "custom cuda") };
  put("cache/keep", "fixture");
  const a = fixture(t, 5000, opts), b = fixture(t, 5000, opts);
  const [x, y] = await Promise.all([a.run("alpha"), b.run("beta")]);
  assert.notEqual(x.pid, y.pid);
  assert.notEqual(x.cwd, y.cwd);
  for (const key of Object.keys(x.paths)) {
    assert.ok(x.paths[key] && y.paths[key]);
    assert.notEqual(x.paths[key], y.paths[key]);
    assert.ok(existsSync(x.paths[key]) && existsSync(y.paths[key]));
  }
  for (const w of [x, y]) {
    assert.equal(realpathSync(w.paths.TMPDIR), realpathSync(w.cwd));
    assert.ok(existsSync(join(w.cwd, "dsh-pet-voxcpm.log")));
    if (process.platform !== "win32") assert.equal(statSync(w.cwd).mode & 0o077, 0);
  }
  await a.cleanup();
  assert.ok([x.cwd, ...Object.values(x.paths)].every(p => !existsSync(p)));
  assert.equal((await b.run("again")).pid, y.pid);
  await assert.rejects(b.run("exit"), /exited/);
  await b.cleanup();
  assert.ok([y.cwd, ...Object.values(y.paths)].every(p => !existsSync(p)));
  assert.equal(readFileSync(join(root, "cache", "keep"), "utf8"), "fixture");
  assert.match(logs(), /worker exited code=7/);
});

test("RC: partial and combined UTF-8 frames, escaped newlines and exact byte limit", async t => {
  const frame = JSON.stringify({ id: 4, text: "ok", referenceWavPath: join(voices, "test.mp3") });
  const exact = frame + " ".repeat(1024 * 1024 - 1 - Buffer.byteLength(frame)) + "\n";
  const r = invoke(["worker.py"], exact + " " + exact + frame + "\n");
  assert.equal(r.status, 0);
  assert.deepEqual(r.stdout.trim().split("\n").slice(2).map(l => JSON.parse(l.slice(10)).ok),
    [true, false, true]);
  t.after(() => copyFileSync("worker.py", join(root, "worker.py")));
  put("worker.py", String.raw`import sys, time, json
out = sys.stdout.buffer
out.write('@@RESULT@@{"event":"loading"}\n@@RESULT@@{"event":"ready","x":"'.encode()+b'\xe4')
out.flush()
time.sleep(.05)
out.write(b'\xb8\xad"}\r\n')
out.flush()
assert json.loads(sys.stdin.readline())["text"] == "one\ntwo"
print('@@RESULT@@{"id":1,"ok":true,"audioBase64":"e30="}',flush=True)
`);
  assert.deepEqual(await fixture(t).run("one\ntwo"), {});
});

test("RC: stalled stdin is bounded and queued work recovers", async t => {
  t.after(() => copyFileSync("worker.py", join(root, "worker.py")));
  put("worker.py", `import time
print('@@RESULT@@{"event":"ready"}',flush=True)
time.sleep(15)
`);
  const { run } = fixture(t, process.platform === "win32" ? 3500 : 1300);
  await assert.rejects(run("z".repeat(900000)), /timeout/);
  copyFileSync("worker.py", join(root, "worker.py"));
  assert.equal((await run("next")).text, "next");
});

test("RC: inherited pipes do not stall close after worker exit", { skip: process.platform === "win32" }, async t => {
  t.after(() => copyFileSync("worker.py", join(root, "worker.py")));
  put("worker.py", `import subprocess,sys
print('@@RESULT@@{"event":"ready"}',flush=True)
sys.stdin.readline()
subprocess.Popen([sys.executable,"-c","import time; time.sleep(3)"], cwd=sys.base_prefix, stdin=subprocess.DEVNULL)
raise SystemExit(7)
`);
  const { run, cleanup } = fixture(t, 5000);
  const start = Date.now();
  await assert.rejects(run("exit"), /exited/);
  await cleanup();
  assert.ok(Date.now() - start < 2700);
});

test("RC: reject incomplete EOF, invalid Unicode, hardlinked prompts and symlink roots", async t => {
  const good = JSON.stringify({ id: 1, text: "demo", referenceWavPath: join(voices, "test.mp3") });
  const partial = invoke(["worker.py"], good);
  assert.match(partial.stdout, /Incomplete request/);
  assert.doesNotMatch(partial.stdout, /audioBase64/);
  const { run } = fixture(t);
  const offset = logs().length;
  await assert.rejects(run("\ud800"), /UTF-8/);
  assert.doesNotMatch(logs().slice(offset), /worker starting/);
  const prompt = join(voices, "test.prompt.txt");
  linkSync(join(root, "package.json"), prompt);
  t.after(() => unlinkSync(prompt));
  await assert.rejects(run("blocked"), /synthesis failed/);
  const alias = join(root, "linked-root");
  symlinkSync(voices, alias, "junction");
  const attempt = invoke(["worker.py", "--voices-dir", alias], good + "\n");
  assert.doesNotMatch(attempt.stdout, /audioBase64/);
  const { provider } = fixture(t, 4000, { VOXCPM_VOICES_DIR: alias });
  assert.deepEqual(provider.voices.map(v => v.id), ["test"]); // bundled asset only
});

test("RC: reject oversized reply even when LF follows the excess byte", async t => {
  t.after(() => copyFileSync("worker.py", join(root, "worker.py")));
  put("worker.py", String.raw`import sys
print('@@RESULT@@{"event":"ready"}',flush=True)
sys.stdin.readline()
for i in range(64):
    sys.stdout.buffer.write(b" " * (1024 * 1024))
sys.stdout.buffer.write(b"X\n")
sys.stdout.buffer.flush()
`);
  await assert.rejects(fixture(t, 12000).run("large reply"), /frame too large/);
});

test("RC: standalone worker isolates scratch space and cleans it on EOF", () => {
  const frame = { id: 1, text: "standalone", referenceWavPath: join(voices, "test.mp3") };
  const r = invoke(["worker.py"], JSON.stringify(frame) + "\n");
  assert.equal(r.status, 0);
  const data = JSON.parse(r.stdout.trim().split("\n").at(-1).slice(10));
  const { cwd, paths } = JSON.parse(Buffer.from(data.audioBase64, "base64"));
  assert.notEqual(cwd, root);
  assert.ok([cwd, ...Object.values(paths)].every(p => p && !existsSync(p)));
  assert.ok(existsSync(join(root, "cache")));
});
