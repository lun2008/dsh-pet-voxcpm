import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  watch,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const name = "dsh-pet-voxcpm";
export const inject = ["petApi7340"];

const HERE = dirname(fileURLToPath(import.meta.url));
const PYTHON =
  process.env.VOXCPM_PYTHON || join(homedir(), "voxcpm-env", "bin", "python");
const MODEL = process.env.VOXCPM_MODEL || "openbmb/VoxCPM2";
const DEVICE =
  process.env.VOXCPM_DEVICE || (process.platform === "darwin" ? "mps" : "cpu");
const LOG_FILE = join(tmpdir(), "dsh-pet-voxcpm.log");
// Reference recordings live in the user's data directory, never in the
// published package. A bundled `assets/` directory is still scanned if present
// (useful for examples), with user files taking precedence on name conflicts.
const VOICES_DIR =
  process.env.VOXCPM_VOICES_DIR ||
  join(homedir(), ".dsh", "dsh-pet-voxcpm", "voices");
const BUNDLED_ASSETS_DIR = join(HERE, "assets");
const AUDIO_EXTENSIONS = new Set([".wav", ".flac", ".ogg", ".mp3"]);

function log(message) {
  try {
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`);
  } catch {
    // Logging must never break synthesis.
  }
}

function voiceIdFromFile(filename) {
  const stem = basename(filename, extname(filename));
  return stem.trim().replace(/[\\/\s]+/g, "-") || "voice";
}

function voiceNameFromFile(filename) {
  return basename(filename, extname(filename));
}

export function apply(ctx) {
  const references = new Map();
  const voices = [];
  let watchers = [];
  let scanTimer = null;

  function scanVoices() {
    // User files first, then bundled assets; duplicate voice ids keep the
    // first (user) entry.
    const files = [];
    for (const dir of [VOICES_DIR, BUNDLED_ASSETS_DIR]) {
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (
            entry.isFile() &&
            AUDIO_EXTENSIONS.has(extname(entry.name).toLowerCase())
          ) {
            files.push({ name: entry.name, path: join(dir, entry.name) });
          }
        }
      } catch (error) {
        if (dir === VOICES_DIR && error?.code !== "ENOENT") {
          log(`无法扫描参考音频目录 ${dir}: ${String(error)}`);
        }
      }
    }
    files.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));

    const used = new Set();
    const nextReferences = new Map();
    const nextVoices = [];
    for (const file of files) {
      const baseId = voiceIdFromFile(file.name);
      let id = baseId;
      let suffix = 2;
      while (used.has(id)) id = `${baseId}-${suffix++}`;
      used.add(id);
      nextReferences.set(id, file.path);
      nextVoices.push({
        id,
        name: voiceNameFromFile(file.name),
        tag: "本地参考音",
      });
    }

    references.clear();
    for (const [id, file] of nextReferences) references.set(id, file);
    voices.splice(0, voices.length, ...nextVoices);
    log(`已加载 ${voices.length} 个 VoxCPM 音色: ${voices.map((v) => v.id).join(", ")}`);
  }

  scanVoices();
  try {
    mkdirSync(VOICES_DIR, { recursive: true });
  } catch (error) {
    log(`无法创建参考音频目录 ${VOICES_DIR}: ${String(error)}`);
  }

  const onDirChange = () => {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanVoices();
    }, 400);
    scanTimer.unref?.();
  };

  for (const dir of [VOICES_DIR, BUNDLED_ASSETS_DIR]) {
    if (!existsSync(dir)) continue;
    try {
      const current = watch(dir, { persistent: false }, onDirChange);
      current.on("error", (error) => {
        log(`参考音频目录监听错误 ${dir}: ${String(error)}`);
      });
      watchers.push(current);
    } catch (error) {
      log(`无法监听参考音频目录 ${dir}: ${String(error)}`);
    }
  }

  let child = null;
  let stdoutBuffer = "";
  let nextId = 0;
  const pending = new Map();

  function settleAll(error) {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  }

  function stopWorker() {
    const current = child;
    child = null;
    if (!current) return;
    try {
      current.stdin.end();
    } catch {
      // ignore
    }
    try {
      current.kill("SIGTERM");
    } catch {
      // ignore
    }
  }

  function onLine(line) {
    if (!line.startsWith("@@RESULT@@")) return;
    let message;
    try {
      message = JSON.parse(line.slice("@@RESULT@@".length));
    } catch (error) {
      log(`bad protocol line: ${line.slice(0, 300)} (${String(error)})`);
      return;
    }

    if (message.event === "loading") {
      log("worker loading model");
      return;
    }
    if (message.event === "ready") {
      log("worker ready");
      return;
    }
    if (message.event === "load-error") {
      log(`worker load error: ${message.error}\n${message.trace ?? ""}`);
      return;
    }

    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.ok) {
      entry.resolve(message.audioBase64);
    } else {
      log(`synthesis error: ${message.error}\n${message.trace ?? ""}`);
      entry.reject(new Error(message.error || "VoxCPM synthesis failed"));
    }
  }

  function ensureWorker() {
    if (child && child.exitCode === null) return child;
    if (!existsSync(PYTHON)) {
      throw new Error(
        `找不到 VoxCPM 的 Python 解释器：${PYTHON}。请安装 voxcpm 后设置环境变量 VOXCPM_PYTHON 指向它。`,
      );
    }

    const numbaDir = join(tmpdir(), "dsh-voxcpm-numba");
    try {
      mkdirSync(numbaDir, { recursive: true });
    } catch {
      // Python will surface a clearer error if the cache cannot be created.
    }

    log(`starting worker: ${PYTHON} ${join(HERE, "worker.py")}`);
    const current = spawn(
      PYTHON,
      [join(HERE, "worker.py"), "--model", MODEL, "--device", DEVICE],
      {
        cwd: HERE,
        env: {
          ...process.env,
          HF_HUB_OFFLINE: "1",
          NUMBA_CACHE_DIR: numbaDir,
          PYTHONUNBUFFERED: "1",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    child = current;
    stdoutBuffer = "";

    current.stdout.setEncoding("utf8");
    current.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk;
      let newline;
      while ((newline = stdoutBuffer.indexOf("\n")) >= 0) {
        const line = stdoutBuffer.slice(0, newline).trim();
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        onLine(line);
      }
    });

    current.stderr.setEncoding("utf8");
    current.stderr.on("data", (chunk) => {
      log(`[stderr] ${String(chunk).trimEnd()}`);
    });

    current.on("error", (error) => {
      log(`worker spawn error: ${String(error)}`);
      if (child === current) {
        child = null;
        settleAll(error);
      }
    });

    current.on("exit", (code, signal) => {
      log(`worker exited code=${code} signal=${signal}`);
      if (child === current) {
        child = null;
        settleAll(
          new Error(`VoxCPM worker exited (code=${code}, signal=${signal})`),
        );
      }
    });

    return current;
  }

  function synthesize(input) {
    const reference = references.get(input.voice);
    if (!reference) {
      return Promise.reject(new Error(`未知的 VoxCPM 音色: ${input.voice}`));
    }
    if (!existsSync(reference)) {
      return Promise.reject(new Error(`参考音频不存在: ${reference}`));
    }

    const worker = ensureWorker();
    const id = ++nextId;

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        if (input.signal) {
          input.signal.removeEventListener("abort", onAbort);
        }
      };
      const entry = {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      };
      const onAbort = () => {
        if (!pending.delete(id)) return;
        cleanup();
        reject(new Error("VoxCPM synthesis aborted"));
      };

      pending.set(id, entry);
      if (input.signal) {
        if (input.signal.aborted) {
          onAbort();
          return;
        }
        input.signal.addEventListener("abort", onAbort, { once: true });
      }

      try {
        worker.stdin.write(
          JSON.stringify({
            id,
            text: input.text,
            referenceWavPath: reference,
          }) + "\n",
        );
      } catch (error) {
        pending.delete(id);
        cleanup();
        reject(error);
      }
    });
  }

  const dispose = ctx.petApi7340.voice.register({
    id: "voxcpm",
    name: "VoxCPM 本地克隆",
    voices,
    format: "wav",
    timeoutMs: 180000,
    synthesize: async (input) => {
      const base64 = await synthesize(input);
      return new Uint8Array(Buffer.from(base64, "base64"));
    },
  });

  ctx.effect(
    () => () => {
      if (scanTimer) clearTimeout(scanTimer);
      for (const current of watchers) current.close();
      watchers = [];
      dispose();
      stopWorker();
    },
    "dsh-pet-voxcpm: voice provider and worker",
  );
}
