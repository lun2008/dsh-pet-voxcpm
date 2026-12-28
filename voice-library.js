// The registry owns the ID -> path mapping. Management callers never pass paths.
import fs from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  availableVoiceId, BUNDLED_ASSETS_DIR, fold, listVoiceFiles, reservationPath, retirementPath,
  validVoiceName, voiceIdFromFile,
} from "./catalog.js";

const bindings = new WeakMap();
const messages = {
  DISPOSED: "音色库尚未启用或已卸载。",
  UNSAFE_DIRECTORY: "音色目录不可访问或已被替换。",
  NOT_FOUND: "找不到已注册的音色。",
  READ_ONLY: "内置音色只读。",
  INVALID_NAME: "请使用有效的音色名称。",
  NAME_CONFLICT: "音色名称、ID 或文件已被占用。",
  VOICE_IN_USE: "请先切换或停止使用该音色。",
  USAGE_UNKNOWN: "无法确认当前使用状态，已禁止修改。",
  STALE_VOICE: "音色文件或注册状态已变更，请刷新后重新操作。",
  UNSAFE_FILE: "音频或参考文本不是安全可读的普通文件。",
  SHARED_PROMPT: "多个音色共用此提示文件，无法单独修改。",
  CONFIRMATION_REQUIRED: "删除需要有效的二次确认，请重新核对音色。",
  BUSY: "另一个任务正在处理该音色。",
  IO_ERROR: "音色文件操作失败，请检查目录权限与硬链接支持。",
  RECOVERY_REQUIRED: "文件操作未能完整恢复，已保留可用副本，请勿重试或清理暂存目录。",
  REFRESH_FAILED: "无法确认注册状态，请刷新音色列表后核对文件。",
};

export class VoiceLibraryError extends Error {
  constructor(code) {
    super(messages[code]);
    this.name = "VoiceLibraryError";
    this.code = code;
  }
}

function fail(code) { throw new VoiceLibraryError(code); }

const stat = path => fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const version = info => info ? [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(":") : null;
const stem = file => basename(file, extname(file));

function metadata(file) {
  const info = stat(file);
  const safe = Boolean(info?.isFile() && info.nlink === 1n);
  let readable = false;
  if (safe) {
    try { fs.accessSync(file, fs.constants.R_OK); readable = true; } catch {}
  }
  return { info, public: { exists: Boolean(info), readable, safe } };
}

export function bindLibrary(ctx, binding) {
  const { voicesDir } = binding;
  // Pin the directory, not its modification time: normal imports change mtime.
  try {
    const info = stat(voicesDir);
    if (info?.isDirectory()) {
      binding.root = fs.realpathSync(voicesDir);
      binding.info = info;
    }
  } catch { /* Management stays unavailable without a trusted directory. */ }
  bindings.set(ctx, binding);
}

export function unbindLibrary(ctx) { bindings.delete(ctx); }

function assertRoot(binding) {
  const { root, voicesDir, info } = binding;
  if (!root || !same(info, stat(voicesDir)) || fs.realpathSync(voicesDir) !== root ||
      !same(info, stat(root)) || root === BUNDLED_ASSETS_DIR) fail("UNSAFE_DIRECTORY");
}

// Hard links reserve targets without clobbering existing files. If a subsequent
// unlink fails, restore the missing originals before removing any backup links.
function transfer(binding, entry, dest, reservation) {
  const { root } = binding;
  const removing = !dest;
  const pairs = entry.files.map(({ source, info, suffix }, i) => ({
    source, info, target: removing ? join(reservation, String(i)) : join(root, dest + suffix),
  }));
  const created = [];
  const marker = retirementPath(root, entry.view.id);
  let markerInfo;
  try {
    for (const pair of pairs) {
      if (version(stat(pair.source)) !== version(pair.info)) fail("STALE_VOICE");
      fs.linkSync(pair.source, pair.target);
      created.push(pair);
    }
    // Retire the cache key before the source name can become available again.
    fs.mkdirSync(marker, { mode: 0o700 });
    markerInfo = stat(marker);
    for (const pair of pairs) {
      if (!same(stat(pair.source), pair.info) || !same(stat(pair.target), pair.info)) fail("STALE_VOICE");
      fs.unlinkSync(pair.source);
    }
  } catch (error) {
    try {
      assertRoot(binding);
      for (const { source, target, info } of created.reverse()) {
        if (!same(stat(target), info)) fail("RECOVERY_REQUIRED");
        if (!stat(source)) fs.linkSync(target, source);
        if (!same(stat(source), info)) fail("RECOVERY_REQUIRED");
        fs.unlinkSync(target);
      }
      if (markerInfo) {
        if (!same(stat(marker), markerInfo)) fail("RECOVERY_REQUIRED");
        fs.rmdirSync(marker);
      }
    } catch { fail("RECOVERY_REQUIRED"); }
    if (error.code === "EEXIST") fail("NAME_CONFLICT");
    throw error;
  }

  if (removing) {
    for (const { target, info } of pairs) {
      if (!same(stat(target), info)) fail("RECOVERY_REQUIRED");
      fs.unlinkSync(target);
    }
  }
}

function mutate(binding, entry, name, targetId) {
  const { root } = binding;
  const locks = [];
  let committed = false;
  try {
    const ids = [entry.base, entry.view.id];
    if (name) ids.push(voiceIdFromFile(name + entry.ext), targetId);
    for (const path of new Set(ids.map(id => reservationPath(root, id)))) {
      try { fs.mkdirSync(path, { mode: 0o700 }); }
      catch (error) { if (error.code === "EEXIST") fail("BUSY"); throw error; }
      locks.push({ path, info: stat(path) });
    }
    if (name && availableVoiceId(root, name, entry.ext) !== targetId) fail("NAME_CONFLICT");
    assertRoot(binding);
    transfer(binding, entry, name, locks[0].path);
    committed = true;
  } finally {
    // Never recursively remove a directory or discard an unverified backup.
    let clean = true;
    for (const { path, info } of locks) {
      try {
        assertRoot(binding);
        if (!same(info, stat(path))) fail("RECOVERY_REQUIRED");
        fs.rmdirSync(path);
      } catch { clean = false; }
    }
    const updated = binding.refresh();
    if (!clean) fail("RECOVERY_REQUIRED");
    if (committed && !updated) fail("REFRESH_FAILED");
  }
}

export function getVoiceLibrary(ctx, { getProtectedVoices } = {}) {
  const binding = bindings.get(ctx);
  if (!binding) fail("DISPOSED");
  const { root, voices, references, busy } = binding;
  function refresh() {
    if (!binding.refresh()) fail("REFRESH_FAILED");
  }
  let pending;

  function active() {
    if (bindings.get(ctx) !== binding) fail("DISPOSED");
    assertRoot(binding);
  }

  function protection() {
    try {
      const values = getProtectedVoices?.();
      if (values instanceof Promise) values.catch(() => {});
      if (Array.isArray(values) && values.every(v => typeof v === "string" &&
          v.trim() && v === v.trim() && /^(?:[^/]+\/)?[^/]+$/.test(v))) {
        return new Set(values);
      }
    } catch { /* Fail closed when the host cannot supply a selection. */ }
    return null;
  }

  function snapshot() {
    const protectedIds = protection();
    active();
    const counts = new Map(), stems = new Map();
    const assigned = new Set([...references.keys()].map(fold));
    for (const file of references.values()) {
      const base = fold(voiceIdFromFile(basename(file)));
      counts.set(base, (counts.get(base) || 0) + 1);
      if (dirname(file) === root) {
        const key = fold(stem(file));
        stems.set(key, (stems.get(key) || 0) + 1);
      }
    }
    return voices.map(({ id, name }) => {
      const path = references.get(id);
      const local = dirname(path) === root;
      const base = voiceIdFromFile(basename(path));
      const ext = extname(path);
      const prompt = join(dirname(path), stem(path) + ".prompt.txt");
      const audio = metadata(path), text = metadata(prompt);
      const shared = local && text.public.exists && stems.get(fold(stem(path))) > 1;
      const inUse = busy(path) || (protectedIds ? protectedIds.has(id) || protectedIds.has("voxcpm/" + id) : null);
      const revision = createHash("sha256").update(JSON.stringify([
        id, basename(path), version(audio.info), version(text.info),
      ])).digest("hex");
      const valid = audio.public.readable && (!text.public.exists ||
        (text.public.readable && text.info.size <= 1048576n));
      const view = {
        id, name, format: ext.slice(1).toLowerCase(), source: local ? "user" : "bundled",
        audio: audio.public, prompt: text.public, revision, inUse,
        conflict: counts.get(fold(base)) > 1 || (fold(base) !== fold(id) &&
          (assigned.has(fold(base)) || counts.has(fold(id)))),
        sharedPrompt: shared,
        status: !audio.public.exists ? "missing" : valid ? "ready" : "unavailable",
        editable: local && valid && !shared && inUse === false,
      };
      const files = [{ source: path, info: audio.info, suffix: ext }];
      if (text.info) files.push({ source: prompt, info: text.info, suffix: ".prompt.txt" });
      return { view, base, ext, files };
    });
  }

  function writable({ id, revision }) {
    // Reconcile changes since the UI rendered, including ID reassignment.
    active();
    refresh();
    const entry = snapshot().find(item => item.view.id === id);
    if (!entry) fail("NOT_FOUND");
    const v = entry.view;
    if (v.source !== "user") fail("READ_ONLY");
    if (v.inUse === null) fail("USAGE_UNKNOWN");
    if (v.inUse) fail("VOICE_IN_USE");
    if (v.revision !== revision) fail("STALE_VOICE");
    if (v.status !== "ready") fail("UNSAFE_FILE");
    if (v.sharedPrompt) fail("SHARED_PROMPT");
    return entry;
  }

  function checkName(name, ext = ".wav") {
    if (!validVoiceName(name)) fail("INVALID_NAME");
    const id = availableVoiceId(root, name, ext);
    if (!id) fail("NAME_CONFLICT");
    if (stat(reservationPath(root, voiceIdFromFile(name + ext))) || stat(reservationPath(root, id))) fail("BUSY");
    return id;
  }

  // No absolute paths, OS exception messages, or prompt contents cross this API.
  const guard = fn => (...args) => {
    try { active(); return fn(...args); }
    catch (error) {
      if (error instanceof VoiceLibraryError) throw error;
      fail("IO_ERROR");
    }
  };
  return Object.freeze({
    list: guard(() => snapshot().map(item => item.view)),
    refresh: guard(() => { refresh(); return snapshot().map(item => item.view); }),
    listOrphanPrompts: guard(() => {
      const paired = new Set(listVoiceFiles(root).map(f => fold(stem(f.name) + ".prompt.txt")));
      return fs.readdirSync(root, { withFileTypes: true })
        .filter(f => f.isFile() && f.name.endsWith(".prompt.txt") && !paired.has(fold(f.name)))
        .map(f => f.name).sort();
    }),
    checkName: guard(name => ({ voiceId: checkName(name) })),
    rename: guard(({ id, revision, name }) => {
      const entry = writable({ id, revision });
      const target = checkName(name, entry.ext);
      mutate(binding, entry, name, target);
      const renamed = snapshot().find(item => item.view.id === target);
      if (!renamed || references.has(id)) fail("REFRESH_FAILED");
      return renamed.view;
    }),
    prepareDelete: guard(({ id, revision }) => {
      pending = undefined;
      const { view } = writable({ id, revision });
      pending = { id, revision, token: randomUUID(), expiresAt: Date.now() + 30000 };
      return { id, name: view.name, includesPrompt: view.prompt.exists,
        token: pending.token, expiresAt: pending.expiresAt };
    }),
    confirmDelete: guard(({ id, token, confirmed } = {}) => {
      const ticket = pending;
      pending = undefined;
      if (confirmed !== true || !ticket || ticket.id !== id || ticket.token !== token ||
          Date.now() >= ticket.expiresAt) fail("CONFIRMATION_REQUIRED");
      const entry = writable(ticket);
      mutate(binding, entry);
      if (references.has(id)) fail("REFRESH_FAILED");
      return { deleted: true, id };
    }),
    cancelDelete: guard(() => { pending = undefined; }),
  });
}
