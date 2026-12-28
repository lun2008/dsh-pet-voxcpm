// Explicit, local user action only. Nothing starts on plugin load.
import childProcess from "node:child_process";
import {
  chmodSync, closeSync, linkSync, lstatSync, mkdirSync, openSync, readSync,
  realpathSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { runtimePaths } from "./index.js";
import { availableVoiceId, validVoiceName, reservationPath, voiceIdFromFile } from "./catalog.js";

const messages = {
  RIGHTS_REQUIRED: "请先确认有权获取该素材并使用其中的声音。",
  INVALID_SIGNAL: "请使用有效的 AbortSignal。",
  INVALID_SOURCE: "请指定一个媒体链接或本地普通文件的绝对路径。",
  INVALID_URL: "请输入不含账号密码的公开 HTTP 或 HTTPS 链接。",
  UNSUPPORTED_URL: "该协议或平台不受支持，请使用有权处理的本地视频。",
  INVALID_NAME: "请使用有效的音色名称，不能包含路径或系统保留名称。",
  INVALID_PROMPT: "参考文本须为有效 UTF-8，且不超过 1 MiB。",
  NAME_CONFLICT: "音色标识、文件或导入任务重名，请更换名称。",
  UNSAFE_DIRECTORY: "音色目录不可用或已发生变化。",
  FFMPEG_MISSING: "找不到 FFmpeg，请检查安装和 PATH。",
  YTDLP_MISSING: "找不到 yt-dlp，请检查安装和 PATH，或选择本地文件。",
  NETWORK_ERROR: "连接中断或超时，请检查网络。",
  DOWNLOAD_FAILED: "获取媒体失败，请检查链接、访问权限及 yt-dlp 版本。",
  NO_AUDIO: "视频没有可提取的音轨。",
  CONVERSION_FAILED: "音轨转换失败，请检查媒体格式及 FFmpeg。",
  TIMEOUT: "媒体处理超时。",
  CANCELLED: "已取消音色导入。",
  SAVE_FAILED: "保存失败，请检查目录权限、空间和硬链接支持。",
  CLEANUP_FAILED: "临时目录已变化或无法清理，请检查目录。",
};

export class VoiceImportError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "VoiceImportError";
    this.code = code;
  }
}

function sourceOf(url, filePath) {
  if ((url == null) === (filePath == null)) throw new VoiceImportError("INVALID_SOURCE");
  if (filePath != null) {
    if (typeof filePath !== "string" || !isAbsolute(filePath) || filePath.includes("\0") ||
        (process.platform === "win32" && /^[\\/]{2}/.test(filePath))) {
      throw new VoiceImportError("INVALID_SOURCE");
    }
    return filePath;
  }
  if (typeof url !== "string" || !url.isWellFormed() || /[\s\\\p{Cc}]/u.test(url)) {
    throw new VoiceImportError("INVALID_URL");
  }
  const parsed = URL.parse(url);
  if (!parsed) throw new VoiceImportError("INVALID_URL");
  if (!["https:", "http:"].includes(parsed.protocol)) throw new VoiceImportError("UNSUPPORTED_URL");
  const host = parsed.hostname.replace(/\.$/, "");
  if (!/^https?:\/\/[^/]/i.test(url) || parsed.username || parsed.password ||
      !host.includes(".") || isIP(host) || host.startsWith("[") || /\.(localhost|local)$/.test(host)) {
    throw new VoiceImportError("INVALID_URL");
  }
  return parsed.href;
}

const downloadArgs = [
  "--ignore-config", "--no-plugin-dirs", "--no-cookies", "--no-cookies-from-browser",
  "--no-js-runtimes", "--no-remote-components", "--no-cache-dir", "--no-exec", "--xff", "never",
  "--no-playlist", "--playlist-items", "1", "--match-filter", "!is_live",
  "--abort-on-error", "--abort-on-unavailable-fragments", "--no-overwrites", "--fixup", "never",
  "--downloader", "native", "--socket-timeout", "20", "--retries", "1", "--fragment-retries", "1",
  "--quiet", "--no-progress", "-f", "bestaudio/best/bestvideo", "-o", "source.media",
  "--batch-file", "-", // Send the URL on stdin, never on the command line.
];

function conversionArgs(input) {
  return [
    "-nostdin", "-n", "-v", "error", "-xerror", "-abort_on", "empty_output",
    "-protocol_whitelist", "file", "-format_whitelist",
    "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,asf,mpeg,mpegts,ogg,mp3,aac,flac,wav",
    "-i", input, "-map", "0:a:0", "-vn", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1",
    "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-bitexact", "-f", "wav", "voice.wav",
  ];
}

function toolError(download, stderr) {
  if (!download) return /matches no streams|does not contain any stream/i.test(stderr)
    ? "NO_AUDIO" : "CONVERSION_FAILED";
  if (/unsupported url|no suitable extractor/i.test(stderr)) return "UNSUPPORTED_URL";
  if (/timed? out|timeout|network|connection|name resolution|incomplete ?read|remote end closed/i.test(stderr)) {
    return "NETWORK_ERROR";
  }
  return "DOWNLOAD_FAILED";
}

function runTool(cwd, signal, args, url) {
  const download = url != null;
  const env = {
    HOME: cwd, USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd, XDG_CONFIG_HOME: cwd,
    TMPDIR: cwd, TMP: cwd, TEMP: cwd, PYTHONUTF8: "1", PYTHONNOUSERSITE: "1", LC_ALL: "C",
  };
  for (const key of ["PATH", "SYSTEMROOT", "WINDIR", "PATHEXT"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(download ? "yt-dlp" : "ffmpeg", args, {
      cwd, env, shell: false, windowsHide: true, stdio: [download ? "pipe" : "ignore", "ignore", "pipe"],
    });
    let failure, drain, tail = "";
    const stop = code => {
      failure ??= code;
      if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
    };
    const cancel = () => stop("CANCELLED");
    signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => stop("TIMEOUT"), download ? 600000 : 300000);
    child.on("error", error => {
      failure ??= error.code === "ENOENT" ? (download ? "YTDLP_MISSING" : "FFMPEG_MISSING")
        : toolError(download, "");
    });
    child.stderr.on("data", chunk => { tail = (tail + chunk.toString()).slice(-4096); });
    child.stderr.on("error", () => stop(toolError(download, "")));
    // An inherited pipe may delay close even after the tool itself has exited.
    child.once("exit", () => {
      drain = setTimeout(() => {
        child.stdin?.destroy();
        child.stderr.destroy();
      }, 1000);
      drain.unref();
    });
    child.on("close", code => {
      clearTimeout(drain);
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      if (failure || code !== 0) reject(new VoiceImportError(failure || toolError(download, tail)));
      else resolve();
    });
    if (download) {
      child.stdin.on("error", () => { failure ??= "DOWNLOAD_FAILED"; });
      child.stdin.end(url + "\n");
    }
    if (signal?.aborted) cancel();
  });
}

function sameObject(path, info) {
  const now = lstatSync(path, { throwIfNoEntry: false });
  return now && now.dev === info.dev && now.ino === info.ino && !now.isSymbolicLink();
}

function verifyWave(file) {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 1 || info.size <= 44) throw new VoiceImportError("CONVERSION_FAILED");
  const fd = openSync(file, "r");
  try {
    // -bitexact, no metadata, PCM16 mono produces a standard 44-byte WAV header.
    const h = Buffer.alloc(44);
    if (readSync(fd, h) !== 44 || h.toString("ascii", 0, 4) !== "RIFF" ||
        h.readUInt32LE(4) !== info.size - 8 || h.toString("ascii", 8, 16) !== "WAVEfmt " ||
        h.readUInt32LE(16) !== 16 || h.readUInt16LE(20) !== 1 ||
        h.readUInt16LE(22) !== 1 || h.readUInt32LE(24) !== 16000 || h.readUInt16LE(34) !== 16 ||
        h.toString("ascii", 36, 40) !== "data" || h.readUInt32LE(40) !== info.size - 44) {
      throw new VoiceImportError("CONVERSION_FAILED");
    }
  } finally {
    closeSync(fd);
  }
}

// Same-filesystem hard links publish complete files without rename's overwrite
// semantics. Publish the WAV last: its appearance is the scanner's commit point.
function publish(root, job, result, text) {
  const wav = join(job, "voice.wav");
  verifyWave(wav);
  chmodSync(wav, 0o600);
  const prompt = join(root, result.promptFile || "");
  let published;
  try {
    if (text) {
      const staged = join(job, "voice.txt");
      writeFileSync(staged, text, { flag: "wx", mode: 0o600 });
      const info = lstatSync(staged);
      linkSync(staged, prompt);
      published = info;
      unlinkSync(staged); // Worker requires a single link before the WAV appears.
    }
    linkSync(wav, join(root, result.wavFile));
  } catch (error) {
    if (published && sameObject(prompt, published)) unlinkSync(prompt);
    if (error.code === "EEXIST") throw new VoiceImportError("NAME_CONFLICT");
    throw error;
  }
}

/** Import one authorized URL or absolute local path. Progress contains stage names only. */
export async function importVoice({ url, filePath, name, promptText, rightsConfirmed, signal, onProgress } = {}) {
  function progress(stage) {
    try {
      Promise.resolve(onProgress?.({ stage })).catch(() => {});
    } catch { /* Observers cannot change the outcome. */ }
    if (stage !== "done" && signal?.aborted) throw new VoiceImportError("CANCELLED");
  }
  let job, jobInfo, root, rootInfo, saved;
  let fallback = "INVALID_SOURCE";
  const safeJob = () => sameObject(root, rootInfo) && realpathSync(root) === root && sameObject(job, jobInfo);
  try {
    if (signal != null && !(signal instanceof AbortSignal)) throw new VoiceImportError("INVALID_SIGNAL");
    progress("validating");
    if (rightsConfirmed !== true) throw new VoiceImportError("RIGHTS_REQUIRED");
    const source = sourceOf(url, filePath);
    let inputInfo = url == null ? lstatSync(source) : null;
    if (inputInfo && !inputInfo.isFile()) throw new VoiceImportError("INVALID_SOURCE");
    if (!validVoiceName(name)) throw new VoiceImportError("INVALID_NAME");
    if (promptText != null && (typeof promptText !== "string" || !promptText.isWellFormed() ||
        promptText.includes("\0") || Buffer.byteLength(promptText) > 1024 * 1024)) {
      throw new VoiceImportError("INVALID_PROMPT");
    }
    const text = promptText?.trim();
    const wavFile = name + ".wav";
    fallback = "UNSAFE_DIRECTORY";
    const { voicesDir } = runtimePaths(process.platform, homedir(), process.env);
    mkdirSync(voicesDir, { recursive: true, mode: 0o700 });
    rootInfo = lstatSync(voicesDir);
    if (!rootInfo.isDirectory()) throw new VoiceImportError(fallback);
    root = realpathSync(voicesDir);
    const voiceId = availableVoiceId(root, name);
    if (!voiceId) throw new VoiceImportError("NAME_CONFLICT");
    const result = { voiceId, wavFile, promptFile: text ? name + ".prompt.txt" : null };

    // A new, exclusive subdirectory doubles as a per-ID reservation across
    // processes. Never reuse or remove a directory left by another invocation.
    job = reservationPath(root, voiceId);
    const baseJob = reservationPath(root, voiceIdFromFile(wavFile));
    if (baseJob !== job && lstatSync(baseJob, { throwIfNoEntry: false })) {
      throw new VoiceImportError("NAME_CONFLICT");
    }
    try {
      mkdirSync(job, { mode: 0o700 });
    } catch (error) {
      if (error.code === "EEXIST") throw new VoiceImportError("NAME_CONFLICT");
      throw error;
    }
    jobInfo = lstatSync(job);
    let input = source;
    if (url != null) {
      fallback = "CONVERSION_FAILED";
      await runTool(job, signal, ["-version"]);
      progress("downloading");
      if (!safeJob()) throw new VoiceImportError("UNSAFE_DIRECTORY");
      fallback = "DOWNLOAD_FAILED";
      await runTool(job, signal, downloadArgs, source);
      input = join(job, "source.media");
      inputInfo = lstatSync(input, { throwIfNoEntry: false });
      if (!inputInfo?.isFile() || inputInfo.nlink !== 1 || !inputInfo.size) throw new VoiceImportError(fallback);
    }
    progress("converting");
    if (!safeJob()) throw new VoiceImportError("UNSAFE_DIRECTORY");
    fallback = url == null ? "INVALID_SOURCE" : "DOWNLOAD_FAILED";
    if (!sameObject(input, inputInfo)) throw new VoiceImportError(fallback);
    fallback = "CONVERSION_FAILED";
    await runTool(job, signal, conversionArgs(input));
    progress("saving");
    if (!safeJob()) throw new VoiceImportError("UNSAFE_DIRECTORY");
    fallback = "SAVE_FAILED";
    if (availableVoiceId(root, name) !== voiceId) throw new VoiceImportError("NAME_CONFLICT");
    publish(root, job, result, text);
    saved = result;
  } catch (error) {
    throw error instanceof VoiceImportError ? error : new VoiceImportError(fallback);
  } finally {
    if (jobInfo) {
      try {
        if (!safeJob()) throw new Error();
        rmSync(job, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        if (!saved) throw new VoiceImportError("CLEANUP_FAILED");
        saved.warning = "CLEANUP_FAILED";
      }
    }
  }
  progress("done");
  return saved;
}
