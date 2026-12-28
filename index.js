import { execFile, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  watch,
  renameSync,
  realpathSync,
  lstatSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { win32, posix, basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

import { BUNDLED_ASSETS_DIR, listVoiceFiles, voiceIdFromFile } from "./catalog.js";
import { bindLibrary, unbindLibrary } from "./voice-library.js";
export { listVoiceFiles, voiceIdFromFile } from "./catalog.js";
export { getVoiceLibrary, VoiceLibraryError } from "./voice-library.js";

export const name = "dsh-pet-voxcpm";
export const inject = ["petApi7340"];

const HERE = dirname(fileURLToPath(import.meta.url));

// Keep apply() and FIFO admission synchronous, even if the optional converter
// is missing or broken. Load it once from this installation, never from cwd.
let processTtsText;
try {
  ({ processTtsText } = createRequire(import.meta.url)("./tts-text.js"));
} catch { /* Degrade to the original speech path. */ }

// dsh-pet rejects an empty response. A cue-only reply must not invoke the
// model with empty text or turn an otherwise valid chat into a playback error.
function silentReply() {
  const wav = Buffer.alloc(44 + 1600); // 50 ms, 16 kHz mono PCM16
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  return wav.toString("base64");
}

// Keep local paths independent of the worker's cwd. Windows GUI configuration
// sometimes stores the surrounding quotes or the literal %USERPROFILE% token.
function expandPath(value, path, home) {
  if (path === win32) {
    value = value.trim().replace(/^"([^"]+)"$/, "$1")
      .replace(/^%USERPROFILE%(?=[\\/]|$)/i, () => home);
  }
  if (value === "~") return home;
  return /^~[\\/]/.test(value) ? path.join(home, value.slice(2)) : value;
}

export function pythonPath(platform, home, env, exists = existsSync) {
  const windows = platform === "win32";
  const path = windows ? win32 : posix;
  if (env.VOXCPM_PYTHON) {
    const value = expandPath(env.VOXCPM_PYTHON, path, home);
    return /[\\/]/.test(value) ? path.resolve(value) : value;
  }
  const venvPython = windows ? "Scripts/python.exe" : "bin/python";
  const roots = [
    [path.join(home, "voxcpm-env"), venvPython],
    [env.VIRTUAL_ENV, venvPython],
    [env.CONDA_PREFIX, windows ? "python.exe" : "bin/python"],
  ];
  for (const [root, executable] of roots) {
    if (!root) continue;
    const candidate = path.resolve(expandPath(root, path, home), executable);
    if (exists(candidate)) return candidate;
  }
  return windows ? "python.exe" : "python3";
}

const CACHE_KEYS = [
  "HF_HOME", "HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE", "HF_ASSETS_CACHE",
  "TRANSFORMERS_CACHE", "TORCH_HOME", "XDG_CACHE_HOME", "NUMBA_CACHE_DIR", "CUDA_CACHE_PATH",
];

export function runtimePaths(platform, home, env, exists = existsSync) {
  const path = platform === "win32" ? win32 : posix;
  const local = value => path.resolve(expandPath(value, path, home));
  const dsh = env.DSH_HOME ? local(env.DSH_HOME) : path.join(home, ".dsh");
  const model = expandPath(env.VOXCPM_MODEL || "openbmb/VoxCPM2", path, home);
  const isLocal = path.isAbsolute(model) || model.startsWith(".") ||
    (path === win32 && model.includes("\\")) || exists(model);
  const cache = {};
  for (const key of CACHE_KEYS) {
    if (env[key]) cache[key] = local(env[key]);
  }
  return {
    python: pythonPath(platform, home, env, exists),
    modelArg: isLocal ? path.resolve(model) : model,
    voicesDir: env.VOXCPM_VOICES_DIR ? local(env.VOXCPM_VOICES_DIR) : path.join(dsh, name, "voices"),
    desktopLink: path.join(dsh, "profiles", "desktop", "node_modules", name),
    cache,
  };
}

// Explicit names only. Prefixes such as HF_* also match credentials.
const RUNTIME_KEYS = [
  "PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "LC_CTYPE",
  "SYSTEMROOT", "WINDIR", "PATHEXT", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "PYTHONHOME", "PYTHONPATH", "PYTHONNOUSERSITE", "PYTHONDONTWRITEBYTECODE",
  "VIRTUAL_ENV", "CONDA_PREFIX", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH",
  "DYLD_FALLBACK_LIBRARY_PATH", "OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS",
  "VECLIB_MAXIMUM_THREADS", "NUMBA_NUM_THREADS", "TOKENIZERS_PARALLELISM",
  "PYTORCH_ENABLE_MPS_FALLBACK", "PYTORCH_MPS_HIGH_WATERMARK_RATIO",
  "PYTORCH_MPS_LOW_WATERMARK_RATIO", "PYTORCH_MPS_FAST_MATH", "PYTORCH_MPS_PREFER_METAL",
  "CUDA_HOME", "CUDA_PATH", "CUDA_VISIBLE_DEVICES", "CUDA_DEVICE_ORDER", "CUDA_MODULE_LOADING",
  "CUDA_LAUNCH_BLOCKING", "CUBLAS_WORKSPACE_CONFIG", "PYTORCH_NVML_BASED_CUDA_CHECK",
  "PYTORCH_CUDA_ALLOC_CONF", "PYTORCH_ALLOC_CONF", "PYTORCH_NO_CUDA_MEMORY_CACHING",
];

export function workerEnvironment(env, cache) {
  const child = Object.create(null);
  for (const key of RUNTIME_KEYS) {
    if (env[key] !== undefined) child[key] = env[key];
  }
  for (const key of CACHE_KEYS) {
    if (cache[key]) child[key] = cache[key];
  }
  return Object.assign(child, {
    HF_HUB_OFFLINE: "1",
    HF_HUB_DISABLE_TELEMETRY: "1",
    HF_HUB_DISABLE_IMPLICIT_TOKEN: "1",
    TRANSFORMERS_OFFLINE: "1",
    PYTHONUNBUFFERED: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
  });
}

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 && number <= 2147483647 ? number : fallback;
}

const MAX_REQUEST_BYTES = 1024 * 1024; // UTF-8, including LF
const MAX_REPLY_BYTES = 64 * 1024 * 1024; // excluding LF

function isReference(file) {
  try { return lstatSync(file).isFile(); } catch { return false; }
}

// Only directories created for this spawn are disposable. A configured JIT
// directory is a parent, never a cleanup target. Model caches stay untouched.
function workspace(base, env, log) {
  const owned = [];
  function allocate(parent) {
    mkdirSync(parent, { recursive: true });
    const dir = mkdtempSync(join(realpathSync(parent), "dsh-voxcpm-"));
    owned.push([dir, lstatSync(dir)]);
    return dir;
  }
  function cleanup() {
    for (const [dir, info] of owned) {
      try {
        const now = lstatSync(dir);
        if (!now.isDirectory() || now.dev !== info.dev || now.ino !== info.ino ||
            realpathSync(dir) !== dir) {
          log("worker cleanup skipped: directory changed");
          continue;
        }
        rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 25 });
      } catch (error) {
        log(`worker cleanup failed: ${systemCode(error)}`);
      }
    }
  }
  try {
    const cwd = allocate(base);
    const child = { ...env, TMP: cwd, TEMP: cwd, TMPDIR: cwd, VOXCPM_MANAGED_WORKSPACE: "1" };
    for (const key of ["NUMBA_CACHE_DIR", "CUDA_CACHE_PATH", "TORCHINDUCTOR_CACHE_DIR",
      "TRITON_CACHE_DIR", "TORCH_EXTENSIONS_DIR"]) {
      child[key] = env[key] ? allocate(env[key]) : join(cwd, key);
      if (!env[key]) mkdirSync(child[key], { mode: 0o700 });
    }
    return { cwd, env: child, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
// Never persist foreign exception strings, paths, source lines or credentials.
// Accept only the frame format produced by worker.py, including for older workers.
function debugTrace(trace) {
  const safe = /^Traceback (?:FileNotFoundError|PermissionError|ImportError|MemoryError|OSError|ValueError|TypeError|RuntimeError|Exception)(?: (?:worker|dependency):[0-9]{1,7}){1,12}$/;
  return typeof trace === "string" && trace.length < 300 && safe.test(trace)
    ? trace : "[trace redacted]";
}

function systemCode(error) {
  const codes = ["EPIPE", "ECONNRESET", "ECANCELED", "EOF", "ENOENT", "EPERM",
    "EACCES", "EBUSY", "EISDIR", "ENOTDIR", "EMFILE", "ENOSPC", "ERR_STREAM_DESTROYED"];
  return codes.includes(error?.code) ? error.code : "unknown";
}

function pipeError(error) {
  return new Error(`Worker pipe closed (${systemCode(error)})`);
}

function loadError(message) {
  // Choose a local message even when an older worker includes raw exception text.
  if (typeof message === "string" && message.startsWith("VOXCPM_DEVICE ")) {
    return new Error("VOXCPM_DEVICE invalid or unavailable. Check the device and driver.");
  }
  if (typeof message === "string" && message.startsWith("Offline model load failed.")) {
    return new Error("Offline model load failed. Check VOXCPM_MODEL and local cache.");
  }
  return new Error("VoxCPM load failed. Check VOXCPM_PYTHON, dependencies and model cache.");
}

// Library stderr may contain arbitrary data, even credentials split across chunks.
// Record known warning categories only, without storing or replaying raw lines.
function monitorStderr(stream, log) {
  let tail = "";
  const warnings = new Set(["resource_tracker", "CUDA probe failed", "MPS probe failed", "worker stdin failed"]);
  stream.setEncoding("utf8").on("data", chunk => {
    const text = tail + chunk;
    for (const warning of warnings) {
      if (text.includes(warning)) {
        log(`[stderr] ${warning}`);
        warnings.delete(warning);
      }
    }
    tail = text.slice(-32);
  });
}

function appendLog(filePath, message) {
  try {
    const line = `${new Date().toISOString()} ${String(message).slice(0, 4096).replace(/[\r\n]+/g, " ")}\n`;
    const file = lstatSync(filePath, { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.nlink !== 1)) return;
    const size = file?.size ?? 0;
    if (size + Buffer.byteLength(line) > 1024 * 1024) renameSync(filePath, filePath + ".1");
    appendFileSync(filePath, line, { mode: 0o600 });
  } catch {
    // Logging must never break synthesis.
  }
}

function voiceNameFromFile(filename) {
  return basename(filename, extname(filename));
}

export function apply(ctx) {
  // Read by name to keep Windows' case-insensitive process.env lookup.
  const env = process.env;
  const { python, modelArg, voicesDir, desktopLink, cache } =
    runtimePaths(process.platform, homedir(), env);
  const childEnv = workerEnvironment(env, cache);
  const tempBase = tmpdir();
  let logFile;
  let logger;
  try { if (typeof ctx.logger === "function") logger = ctx.logger(name); } catch {}
  function log(message) {
    if (logFile) appendLog(logFile, message);
    // Preserve only bounded, sanitized diagnostics after the working dir is gone.
    try {
      if (logger?.debug) logger.debug(message);
      else if (/worker (?:failure|cleanup|exited code=(?!0 ))/.test(message)) console.warn(name, message);
    } catch {}
  }
  const preload = env.VOXCPM_PRELOAD === "1";
  // Follow a moved development link only if it originally identified this module.
  let installDir = HERE;
  try {
    if (realpathSync(desktopLink) === realpathSync(HERE)) installDir = desktopLink;
  } catch {
    // Standalone installs have no desktop profile.
  }
  const device = env.VOXCPM_DEVICE || "auto";
  const timeoutMs = positiveInt(env.VOXCPM_TIMEOUT_MS, 180000);
  const capacity = positiveInt(env.VOXCPM_MAX_REQUESTS, 32);
  let disposed = false;
  const references = new Map();
  const voices = [];
  let watchers = [];
  let scanTimer = null;

  const authorized = new Map();
  function scanVoices() {
    // Sort within each source so user files always claim unsuffixed IDs first.
    if (disposed) return;
    const files = [];
    const retired = new Set();
    for (const dir of new Set([voicesDir, BUNDLED_ASSETS_DIR])) {
      try {
        if (!lstatSync(dir).isDirectory()) continue;
        const root = realpathSync(dir);
        if (authorized.has(dir) && authorized.get(dir) !== root) {
          log("voice directory changed, reload required");
          continue;
        }
        authorized.set(dir, root);
        files.push(...listVoiceFiles(root, dir === voicesDir ? retired : undefined));
      } catch (error) {
        if (error?.code !== "ENOENT") {
          log(`无法扫描参考音频目录 (${systemCode(error)})`);
          return false;
        }
      }
    }

    const used = new Set();
    const nextReferences = new Map();
    const nextVoices = [];
    for (const file of files) {
      const id = voiceIdFromFile(file.name, used, retired);
      nextReferences.set(id, file.path);
      nextVoices.push({
        id,
        name: voiceNameFromFile(file.name).trim() || id,
        tag: "本地参考音",
      });
    }

    if (references.size === nextReferences.size &&
        [...nextReferences].every(([id, file]) => references.get(id) === file)) return;
    references.clear();
    for (const [id, file] of nextReferences) references.set(id, file);
    voices.splice(0, voices.length, ...nextVoices);
    log(`已加载 ${voices.length} 个 VoxCPM 音色`);
  }

  const queue = [];
  let nextId = 0;
  let worker = null;
  let closing = null;
  const shutdownMs = positiveInt(env.VOXCPM_SHUTDOWN_MS, 5000);

  function finish(entry, error, audio) {
    const index = queue.indexOf(entry);
    if (index < 0) return;
    queue.splice(index, 1);
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener("abort", entry.abort);
    if (error) entry.reject(error);
    else entry.resolve(audio);
  }

  function failAll(error) {
    for (const entry of [...queue]) finish(entry, error);
  }

  // Keep reading the last reply while stdin drains. Do not overlap two models.
  function stopWorker(drain = false) {
    if (closing || !worker) return closing;
    const state = worker;
    const { child } = state;
    clearTimeout(state.startTimer);
    if (!drain) state.active = null;
    if (!state.active) worker = null;
    closing = new Promise(resolveClose => {
      let force;
      const terminate = setTimeout(() => {
        if (drain && state.active) finish(state.active, new Error("VoxCPM disposed: shutdown timeout"));
        if (child.exitCode !== null || child.signalCode !== null) return;
        if (process.platform === "win32") {
          // Windows venv launchers can start a second Python holding our pipes.
          // Terminate only this owned tree, and only after EOF has failed.
          log("worker EOF grace expired, terminating Windows worker tree");
          const killDirect = () => {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          };
          if (!childEnv.SYSTEMROOT || !child.pid) return killDirect();
          const taskkill = join(childEnv.SYSTEMROOT, "System32", "taskkill.exe");
          execFile(taskkill, ["/PID", String(child.pid), "/T", "/F"],
            { windowsHide: true, timeout: 3000, env: { SYSTEMROOT: childEnv.SYSTEMROOT } }, error => {
              if (error && !state.closed) {
                log(`worker tree termination failed: ${systemCode(error)}`);
                killDirect();
              }
            });
          return;
        }
        log("worker EOF grace expired, sending SIGTERM");
        child.kill("SIGTERM");
        force = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            log("worker ignored SIGTERM, sending SIGKILL");
            child.kill("SIGKILL");
          }
        }, 2000);
      }, drain ? shutdownMs : Math.min(1000, shutdownMs));
      child.once("close", () => {
        clearTimeout(terminate);
        clearTimeout(force);
        if (worker === state) worker = null;
        closing = null;
        resolveClose();
        queueMicrotask(pump);
      });
      child.stdin.end();
    });
    return closing;
  }

  function failWorker(state, error) {
    if (state !== worker) return;
    clearTimeout(state.startTimer);
    log(`worker failure: ${error.message}`);
    if (!state.ready) failAll(error);
    else if (state.active) finish(state.active, error);
    if (state.closed || closing) worker = null;
    else stopWorker();
    queueMicrotask(pump);
  }

  function onLine(state, line) {
    if (!line.startsWith("@@RESULT@@")) return;
    let message;
    try {
      message = JSON.parse(line.slice("@@RESULT@@".length));
    } catch {
      return failWorker(state, new Error("Invalid worker JSON"));
    }
    if (message?.event === "loading") return;
    if (message?.event === "load-error") {
      log(`model load failed: ${debugTrace(message.trace)}`);
      return failWorker(state, loadError(message.error));
    }
    if (message?.event === "ready" && !state.ready) {
      const selected = message.device || device;
      const valid = typeof selected === "string" && /^(?:auto|cpu|mps|cuda(?::\d{1,4})?)$/.test(selected);
      log(`worker ready device=${valid ? selected : "unknown"}`);
      clearTimeout(state.startTimer);
      state.ready = true;
      pump();
      return;
    }
    const entry = state.active;
    if (!entry || message?.id !== entry.id || typeof message.ok !== "boolean") {
      return failWorker(state, new Error("Invalid worker response or request id"));
    }
    const audio = message.audioBase64;
    if (message.ok && (typeof audio !== "string" || !audio || audio.length % 4 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(audio))) {
      return failWorker(state, new Error("Invalid worker audioBase64"));
    }
    state.active = null;
    if (disposed) worker = null;
    log(`request #${entry.id} ${message.ok ? "ok" : "failed"} elapsedMs=${Date.now() - entry.started}`);
    if (message.ok) finish(entry, null, audio);
    else {
      log(`synthesis #${entry.id}: ${debugTrace(message.trace)}`);
      finish(entry, new Error("VoxCPM synthesis failed. Check reference audio and dependencies."));
    }
    queueMicrotask(pump);
  }

  function startWorker(preload = false) {
    const dir = existsSync(installDir) ? realpathSync(installDir) : HERE;
    const script = join(dir, "worker.py");
    if (!existsSync(script)) throw new Error("找不到 worker.py，请检查插件安装链接并重新加载插件");
    const space = workspace(tempBase, childEnv, log);
    logFile = join(space.cwd, "dsh-pet-voxcpm.log");
    log(`worker starting preload=${preload}`);
    let child;
    try {
      const roots = [...new Set(authorized.values())].flatMap(root => ["--voices-dir", root]);
      child = spawn(python, [script, "--model", modelArg, "--device", device, ...roots], {
        cwd: space.cwd, windowsHide: true, shell: false, env: space.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      logFile = undefined;
      space.cleanup();
      throw error;
    }
    const state = { child, ready: false, active: null };
    worker = state;
    const fail = (error) => failWorker(state, error);
    if (preload) {
      state.startTimer = setTimeout(() => fail(new Error("VoxCPM preload timeout")), timeoutMs);
    }
    child.on("error", error => fail(new Error(`检查 VOXCPM_PYTHON (${systemCode(error)})`)));
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      stream.on("error", error => fail(pipeError(error)));
    }
    child.once("exit", () => {
      state.exited = true;
      // A descendant can inherit a pipe and delay "close" past process exit.
      // Allow buffered frames to drain, then release only our own descriptors.
      state.pipeTimer = setTimeout(() => {
        log("worker pipe drain timeout");
        for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy();
      }, 1000);
      state.pipeTimer.unref();
    });
    child.on("close", (code, signal) => {
      clearTimeout(state.pipeTimer);
      const reason = `worker exited code=${code} signal=${signal}`;
      state.closed = true;
      log(reason);
      if (worker === state && (!closing || state.active)) fail(new Error(reason));
      logFile = undefined;
      space.cleanup();
    });
    monitorStderr(child.stderr, log);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let pieces = [], length = 0;
    child.stdout.on("data", chunk => {
      let start = 0;
      while (worker === state && start < chunk.length) {
        const end = chunk.indexOf(10, start);
        const piece = chunk.subarray(start, end < 0 ? chunk.length : end);
        length += piece.length;
        if (length > MAX_REPLY_BYTES) return fail(new Error("Worker frame too large"));
        pieces.push(piece);
        if (end < 0) return;
        let line;
        try {
          line = decoder.decode(pieces.length === 1 ? piece : Buffer.concat(pieces, length));
        } catch {
          return fail(new Error("Invalid worker UTF-8"));
        }
        pieces = [];
        length = 0;
        start = end + 1;
        onLine(state, line.trim());
      }
    });
    child.stdout.on("end", () => {
      if (!closing || state.active) fail(new Error("worker exited or closed stdout"));
    });
  }

  function pump() {
    if (disposed || closing || !queue.length || worker?.active) return;
    if (!worker) {
      try {
        startWorker();
      } catch (error) {
        failAll(new Error(`无法启动 worker.py，请检查插件安装及 VOXCPM_PYTHON (${systemCode(error)})`));
      }
      return;
    }
    if (!worker.ready || worker.exited) return;
    if (!isReference(queue[0].referenceWavPath)) {
      finish(queue[0], new Error("参考音频不存在，请检查音色目录"));
      return queueMicrotask(pump);
    }
    const state = worker;
    state.active = queue[0];
    try {
      state.child.stdin.write(state.active.line, error => {
        if (error) failWorker(state, pipeError(error));
      });
      state.active.line = null;
    } catch (error) {
      failWorker(state, pipeError(error));
    }
  }

  let warnedAboutText = false;
  function spokenText(original) {
    try {
      const result = processTtsText(original);
      const spoken = result.speechText;
      if (result.originalText === original && typeof spoken === "string" && spoken.isWellFormed()) {
        if (result.shouldSpeak === true && spoken.trim()) return spoken;
        if (result.shouldSpeak === false && spoken === "" &&
            result.segments.some(s => s.type === "action" || s.type === "stage_direction")) return null;
      }
    } catch { /* Never log the input or a third-party error message. */ }
    if (!warnedAboutText) {
      warnedAboutText = true;
      log("text processor unavailable: using original text");
    }
    return original;
  }

  async function synthesize({ voice, text, signal }) {
    if (disposed) throw new Error("VoxCPM disposed");
    const abortReason = () => signal?.reason?.name === "TimeoutError" ? "timeout" : "aborted";
    if (signal?.aborted) throw new Error(`VoxCPM synthesis ${abortReason()}`);
    const referenceWavPath = references.get(voice);
    if (!referenceWavPath) throw new Error("未知的 VoxCPM 音色");
    if (!isReference(referenceWavPath)) throw new Error("参考音频不存在，请检查音色目录");
    if (typeof text === "string" && text.length > MAX_REQUEST_BYTES) throw new Error("Request frame too large");
    if (typeof text !== "string" || !text.trim()) throw new Error("text is required");
    if (!text.isWellFormed()) throw new Error("Invalid UTF-8 text");
    if (queue.length >= capacity) throw new Error("VoxCPM queue full");
    const id = ++nextId;
    let line = JSON.stringify({ id, text, referenceWavPath }) + "\n";
    if (Buffer.byteLength(line) > MAX_REQUEST_BYTES) throw new Error("Request frame too large");
    const spoken = spokenText(text);
    if (spoken === null) return silentReply();
    if (spoken !== text) {
      const processed = JSON.stringify({ id, text: spoken, referenceWavPath }) + "\n";
      if (Buffer.byteLength(processed) <= MAX_REQUEST_BYTES) line = processed;
    }
    return new Promise((resolve, reject) => {
      const entry = { id, line, referenceWavPath, signal, resolve, reject, started: Date.now() };
      const cancel = reason => {
        log(`request #${id} ${reason} elapsedMs=${Date.now() - entry.started}`);
        if (worker?.active === entry || (!worker?.ready && queue.length === 1)) stopWorker();
        finish(entry, new Error(`VoxCPM synthesis ${reason}`));
        queueMicrotask(pump);
      };
      entry.abort = () => cancel(abortReason());
      entry.timer = setTimeout(() => cancel("timeout"), timeoutMs);
      signal?.addEventListener("abort", entry.abort, { once: true });
      queue.push(entry);
      pump();
    });
  }

  const provider = {
    id: "voxcpm",
    name: "VoxCPM 本地克隆",
    voices,
    format: "wav",
    timeoutMs,
    synthesize: async (input) => {
      const base64 = await synthesize(input);
      return new Uint8Array(Buffer.from(base64, "base64"));
    },
  };

  // dsh-pet rejects an empty voice list. A new install must still watch for
  // the first recording and stop advertising a removed last voice.
  let unregister;
  function syncProvider() {
    if (!voices.length) {
      unregister?.();
      unregister = undefined;
      return;
    }
    if (unregister) return;
    unregister = ctx.petApi7340.voice.register(provider);
    if (preload && !worker && !closing) {
      try {
        startWorker(true);
      } catch (error) {
        log(`preload failed: ${systemCode(error)}`);
      }
    }
  }

  try {
    mkdirSync(voicesDir, { recursive: true });
  } catch (error) {
    log(`无法创建参考音频目录 (${systemCode(error)})`);
  }

  scanVoices();
  syncProvider();
  function refresh() {
    if (disposed) return;
    try {
      if (scanVoices() === false) return false;
      syncProvider();
      return true;
    } catch (error) {
      log(`voice refresh failed: ${systemCode(error)}`);
      return false;
    }
  }
  bindLibrary(ctx, {
    voicesDir, references, voices, refresh,
    busy: path => Boolean(closing) || queue.some(entry => entry.referenceWavPath === path),
  });
  const poll = setInterval(refresh, 5000);
  poll.unref();
  const onDirChange = () => {
    if (disposed) return;
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      scanTimer = null;
      refresh();
    }, 400);
    scanTimer.unref?.();
  };

  for (const dir of new Set([voicesDir, BUNDLED_ASSETS_DIR])) {
    if (!authorized.has(dir)) continue;
    try {
      const current = watch(dir, { persistent: false }, onDirChange);
      current.on("error", (error) => {
        log(`参考音频目录监听错误 (${systemCode(error)})`);
      });
      watchers.push(current);
    } catch (error) {
      log(`无法监听参考音频目录 (${systemCode(error)})`);
    }
  }

  ctx.effect(
    () => () => {
      if (disposed) return closing;
      disposed = true;
      unbindLibrary(ctx);
      clearInterval(poll);
      for (const entry of [...queue]) {
        if (entry !== worker?.active) finish(entry, new Error("VoxCPM disposed"));
      }
      const stopped = stopWorker(true);
      if (scanTimer) clearTimeout(scanTimer);
      for (const current of watchers) current.close();
      watchers = [];
      unregister?.();
      return stopped;
    },
    "dsh-pet-voxcpm: voice provider and worker",
  );
}
