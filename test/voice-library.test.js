import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { reservationPath } from "../catalog.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { apply, getVoiceLibrary, VoiceLibraryError } from "dsh-pet-voxcpm";

function fixture(t, files = [], plugin = { apply, getVoiceLibrary }) {
  const root = fs.mkdtempSync(join(tmpdir(), "voice library "));
  const dir = join(root, "voices");
  fs.mkdirSync(dir);
  const put = f => fs.writeFileSync(join(dir, f), "synthetic-marker");
  files.forEach(put);
  const old = { ...process.env };
  const settings = { VOXCPM_VOICES_DIR: dir, VOXCPM_PRELOAD: "0", DSH_HOME: root };
  Object.assign(process.env, settings);
  const state = { registrations: 0, unregisters: 0, protected: [] };
  const ctx = {
    petApi7340: { voice: { register(p) {
      assert.ok(!state.provider);
      state.provider = p;
      state.registrations++;
      return () => { state.provider = null; state.unregisters++; };
    } } },
    effect(fn) { state.dispose = fn(); },
  };
  t.after(async () => {
    t.mock.restoreAll();
    await state.dispose?.();
    for (const key of Object.keys(settings)) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  plugin.apply(ctx);
  const lib = plugin.getVoiceLibrary(ctx, { getProtectedVoices: () => state.protected });
  return { state, ctx, lib, root, dir, put, names: () => fs.readdirSync(dir).sort() };
}

const confirm = (lib, ticket) => lib.confirmDelete({ ...ticket, confirmed: true });
const rejects = (fn, code) => assert.throws(fn, e => e instanceof VoiceLibraryError && e.code === code);

test("empty library, missing WAV, orphan prompt and re-registration follow the live provider", t => {
  const { lib, state, put, dir } = fixture(t);
  assert.deepEqual(lib.list(), []);
  assert.equal(state.registrations, 0);
  put("demo.wav");
  put("demo.prompt.txt");
  const [demo] = lib.refresh();
  assert.equal(state.registrations, 1);
  assert.equal(demo.audio.readable, true);
  assert.equal(demo.prompt.exists, true);
  fs.unlinkSync(join(dir, "demo.wav"));
  const [missing] = lib.list();
  assert.equal(missing.status, "missing");
  assert.equal(missing.audio.exists, false);
  assert.equal(missing.audio.readable, false);
  assert.equal(missing.editable, false);
  assert.deepEqual(lib.refresh(), []);
  assert.equal(state.unregisters, 1);
  assert.deepEqual(lib.listOrphanPrompts(), ["demo.prompt.txt"]);
  put("demo.wav");
  lib.refresh();
  assert.equal(state.registrations, 2);
  assert.deepEqual(lib.listOrphanPrompts(), []);
});

test("metadata only, missing optional prompts, blocked reads and file permissions", t => {
  const { lib, dir, root } = fixture(t, ["a.WAV", "b.mp3", "b.prompt.txt", "c.ogg", "d.flac"]);
  const access = fs.accessSync;
  t.mock.method(fs, "accessSync", (path, mode) => {
    if (path === join(dir, "a.WAV")) throw new Error(root);
    return access(path, mode);
  });
  const reads = [];
  for (const key of ["readFileSync", "openSync", "createReadStream"]) {
    const fn = fs[key];
    t.mock.method(fs, key, (path, ...rest) => {
      if (String(path).startsWith(dir)) reads.push(key);
      return fn(path, ...rest);
    });
  }
  const items = lib.list();
  assert.deepEqual(items.map(v => v.format), ["wav", "mp3", "ogg", "flac"]);
  assert.equal(items[0].status, "unavailable");
  assert.equal(items[0].audio.exists, true);
  assert.equal(items[0].audio.readable, false);
  rejects(() => lib.prepareDelete(items[0]), "UNSAFE_FILE");
  assert.equal(items[1].prompt.readable, true);
  assert.equal(items[2].prompt.exists, false);
  assert.equal(items[2].status, "ready");
  assert.ok(!JSON.stringify(items).includes(root));
  assert.ok(!JSON.stringify(items).includes("synthetic-marker"));
  assert.deepEqual(reads, []);
});

test("renaming an audio/prompt pair preserves identities and updates the same provider", t => {
  const { lib, dir, names, state } = fixture(t, ["声 音.WAV", "声 音.prompt.txt"]);
  const old = lib.list()[0];
  const provider = state.provider;
  const ino = f => fs.lstatSync(join(dir, f)).ino;
  const before = names().map(ino);
  const changed = lib.rename({ ...old, name: "新 音色" });
  assert.equal(changed.id, "新-音色");
  assert.equal(changed.prompt.readable, true);
  assert.equal(state.provider, provider);
  assert.deepEqual(provider.voices.map(v => v.id), [changed.id]);
  assert.equal(state.registrations, 1);
  assert.equal(state.unregisters, 0);
  const after = names().filter(f => !f.startsWith("."));
  assert.deepEqual(after, ["新 音色.WAV", "新 音色.prompt.txt"]);
  assert.deepEqual(after.map(ino), before);
  assert.equal(fs.lstatSync(join(dir, after[1])).nlink, 1);
  rejects(() => lib.prepareDelete(old), "NOT_FOUND");
});

test("reject traversal, unsafe filenames, colliding IDs and unrelated prompts", t => {
  const { lib, names } = fixture(t, ["original.wav", "demo.mp3", "demo.ogg", "other.prompt.txt", "test voice.wav"]);
  const original = lib.list().find(v => v.id === "original");
  const before = names();
  for (const name of ["../outside", "..", "/path", "a\\b", "con", "AUX.txt", "x:", "", ".dot", "foo.", " end", "a\0b"]) {
    rejects(() => lib.rename({ ...original, name }), "INVALID_NAME");
  }
  for (const name of ["DEMO", "demo-2", "other", "test-voice", "original"]) {
    rejects(() => lib.checkName(name), "NAME_CONFLICT");
    rejects(() => lib.rename({ ...original, name }), "NAME_CONFLICT");
  }
  for (const id of ["../original", "/absolute", "voxcpm/original"]) {
    rejects(() => lib.prepareDelete({ ...original, id }), "NOT_FOUND");
  }
  assert.deepEqual(names(), before);
});

test("duplicate stems with a shared prompt are protected; other IDs do not shift", t => {
  const { lib, dir, state } = fixture(t, ["d.wav", "d.mp3", "d.prompt.txt", "unrelated.wav"]);
  const [a, b] = lib.list();
  assert.ok(a.conflict && b.conflict && a.sharedPrompt && b.sharedPrompt);
  rejects(() => lib.rename({ ...a, name: "new" }), "SHARED_PROMPT");
  rejects(() => lib.prepareDelete(b), "SHARED_PROMPT");
  fs.unlinkSync(join(dir, "d.prompt.txt"));
  confirm(lib, lib.prepareDelete(lib.list()[0]));
  assert.deepEqual(state.provider.voices.map(v => v.id), [b.id, "unrelated"]);
});

test("deletion requires a matching single-use confirmation and also removes its prompt", t => {
  const { lib, state, names } = fixture(t, ["demo.wav", "demo.prompt.txt"]);
  const [v] = lib.list();
  const before = names();
  rejects(() => lib.confirmDelete(), "CONFIRMATION_REQUIRED");
  for (const wrong of [{ confirmed: false }, { confirmed: 1 }, { token: "bad" }, { id: "other" }]) {
    const ticket = lib.prepareDelete(v);
    rejects(() => lib.confirmDelete({ ...ticket, confirmed: true, ...wrong }), "CONFIRMATION_REQUIRED");
    rejects(() => confirm(lib, ticket), "CONFIRMATION_REQUIRED");
  }
  const first = lib.prepareDelete(v);
  rejects(() => lib.confirmDelete(first), "CONFIRMATION_REQUIRED");
  const second = lib.prepareDelete(v);
  lib.cancelDelete();
  rejects(() => confirm(lib, second), "CONFIRMATION_REQUIRED");
  assert.deepEqual(names(), before);
  const ticket = lib.prepareDelete(v);
  assert.equal(ticket.includesPrompt, true);
  assert.equal(confirm(lib, ticket).deleted, true);
  rejects(() => confirm(lib, ticket), "CONFIRMATION_REQUIRED");
  assert.deepEqual(lib.list(), []);
  assert.equal(state.unregisters, 1);
  assert.equal(names().length, 1);
  assert.match(names()[0], /^\.voxcpm-retired-[0-9a-f]{64}$/);
});

test("selection and playback protection checked again at confirmation, unknown usage fails closed", t => {
  const { ctx, lib, state, names } = fixture(t, ["demo.wav"]);
  const readOnly = getVoiceLibrary(ctx);
  const [v] = readOnly.list();
  assert.equal(v.inUse, null);
  rejects(() => readOnly.prepareDelete(v), "USAGE_UNKNOWN");
  const broken = getVoiceLibrary(ctx, { getProtectedVoices() { throw new Error("private"); } });
  rejects(() => broken.rename({ ...v, name: "new" }), "USAGE_UNKNOWN");
  for (const selection of [["voxcpm/demo"], ["demo"], ["edge/demo", "voxcpm/demo"]]) {
    state.protected = [];
    const ticket = lib.prepareDelete(v);
    state.protected = selection;
    assert.equal(lib.list()[0].inUse, true);
    rejects(() => confirm(lib, ticket), "VOICE_IN_USE");
    rejects(() => lib.rename({ ...v, name: "new" }), "VOICE_IN_USE");
  }
  assert.deepEqual(names(), ["demo.wav"]);
});

test("expired or stale confirmations cannot remove a replacement recording or new prompt", t => {
  const { lib, dir, put, names } = fixture(t, ["demo.wav"]);
  const [old] = lib.list();
  const expired = lib.prepareDelete(old);
  const clock = t.mock.method(Date, "now", () => expired.expiresAt);
  rejects(() => confirm(lib, expired), "CONFIRMATION_REQUIRED");
  clock.mock.restore();
  const swap = lib.prepareDelete(old);
  fs.renameSync(join(dir, "demo.wav"), join(dir, "keep"));
  put("demo.wav");
  rejects(() => confirm(lib, swap), "STALE_VOICE");
  rejects(() => lib.rename({ ...old, name: "new" }), "STALE_VOICE");
  const fresh = lib.prepareDelete(lib.list()[0]);
  put("demo.prompt.txt");
  rejects(() => confirm(lib, fresh), "STALE_VOICE");
  assert.deepEqual(names(), ["demo.prompt.txt", "demo.wav", "keep"]);
});

test("linked audio or prompt and replaced root are never mutated", t => {
  const { lib, root, dir, put } = fixture(t, ["demo.wav", "linked.wav"]);
  const outside = join(root, "outside");
  fs.writeFileSync(outside, "synthetic");
  fs.linkSync(outside, join(dir, "demo.prompt.txt"));
  fs.linkSync(join(dir, "linked.wav"), join(root, "second"));
  for (const item of lib.list()) rejects(() => lib.prepareDelete(item), "UNSAFE_FILE");
  fs.unlinkSync(join(dir, "demo.prompt.txt"));
  if (process.platform !== "win32") {
    fs.symlinkSync(outside, join(dir, "demo.prompt.txt"));
    rejects(() => lib.prepareDelete(lib.list()[0]), "UNSAFE_FILE");
    fs.unlinkSync(join(dir, "demo.prompt.txt"));
  }
  const pending = lib.prepareDelete(lib.list()[0]);
  fs.renameSync(dir, join(root, "moved"));
  fs.mkdirSync(dir);
  put("demo.wav");
  rejects(() => confirm(lib, pending), "UNSAFE_DIRECTORY");
  assert.ok(fs.existsSync(join(dir, "demo.wav")) && fs.existsSync(join(root, "moved", "demo.wav")));
});

test("bundled voices are read-only and handles stop working on dispose", async t => {
  const base = fs.mkdtempSync(join(tmpdir(), "library module "));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  for (const f of ["package.json", "index.js", "tts-text.js", "tts-rules.js", "catalog.js", "voice-library.js"]) fs.copyFileSync(f, join(base, f));
  fs.mkdirSync(join(base, "assets"));
  fs.writeFileSync(join(base, "assets", "demo.wav"), "fixture");
  const plugin = await import(pathToFileURL(join(base, "index.js")));
  const { lib, state } = fixture(t, [], plugin);
  const [item] = lib.list();
  assert.equal(item.source, "bundled");
  assert.equal(item.editable, false);
  assert.throws(() => lib.prepareDelete(item), { code: "READ_ONLY" });
  await state.dispose();
  assert.throws(() => lib.list(), { code: "DISPOSED" });
});

for (const action of ["rename", "delete"]) {
  test(action + " restores originals after a simulated second unlink failure", t => {
    const { lib, dir, names } = fixture(t, ["demo.wav", "demo.prompt.txt"]);
    const before = names();
    const item = lib.list()[0];
    const unlink = fs.unlinkSync;
    t.mock.method(fs, "unlinkSync", path => {
      if (path === join(dir, "demo.prompt.txt")) throw new Error("mock permission failure");
      unlink(path);
    });
    rejects(() => action === "rename" ? lib.rename({ ...item, name: "new" })
      : confirm(lib, lib.prepareDelete(item)), "IO_ERROR");
    assert.deepEqual(names(), before);
    assert.equal(lib.list()[0].id, "demo");
    for (const f of before) assert.equal(fs.lstatSync(join(dir, f)).nlink, 1);
  });
}

test("a directory scan failure prevents a write using stale provider data", t => {
  const { lib, dir, names } = fixture(t, ["a.wav"]);
  const item = lib.list()[0];
  const readdir = fs.readdirSync;
  const hook = t.mock.method(fs, "readdirSync", (path, ...args) => {
    if (path === fs.realpathSync(dir)) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return readdir(path, ...args);
  });
  // catalog.js uses named fs bindings.
  syncBuiltinESMExports();
  try {
    rejects(() => lib.prepareDelete(item), "REFRESH_FAILED");
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(names(), ["a.wav"]);
});

test("occupied reservation and last-minute competing targets stay untouched", t => {
  const { lib, dir, names } = fixture(t, ["demo.wav", "demo.prompt.txt"]);
  const [item] = lib.list();
  const lock = reservationPath(dir, "new");
  fs.mkdirSync(lock);
  rejects(() => lib.rename({ ...item, name: "new" }), "BUSY");
  assert.ok(fs.statSync(lock).isDirectory());
  fs.rmdirSync(lock);
  const link = fs.linkSync;
  t.mock.method(fs, "linkSync", (before, after) => {
    if (after.endsWith("new.prompt.txt")) fs.writeFileSync(after, "other", { flag: "wx" });
    return link(before, after);
  });
  rejects(() => lib.rename({ ...item, name: "new" }), "NAME_CONFLICT");
  assert.deepEqual(names(), ["demo.prompt.txt", "demo.wav", "new.prompt.txt"]);
  assert.equal(fs.statSync(join(dir, "new.prompt.txt")).size, 5);
});

test("retirement is durable before originals are removed and rollback removes only its own marker", t => {
  const { lib, names } = fixture(t, ["original.wav"]);
  const item = lib.list()[0];
  const unlink = fs.unlinkSync;
  let markerSeen = false;
  t.mock.method(fs, "unlinkSync", path => {
    if (path.endsWith("original.wav")) {
      markerSeen = names().some(name => name.startsWith(".voxcpm-retired-"));
      throw new Error("interrupted");
    }
    unlink(path);
  });
  rejects(() => lib.rename({ ...item, name: "new" }), "IO_ERROR");
  assert.equal(markerSeen, true);
  assert.deepEqual(names(), ["original.wav"]);
  assert.equal(lib.list()[0].id, "original");
});

test("retired name cannot claim an ID already reserved by another import", t => {
  const { lib, dir } = fixture(t, ["demo.wav", "other.wav"]);
  confirm(lib, lib.prepareDelete(lib.list().find(v => v.id === "demo")));
  const replacement = lib.checkName("demo").voiceId;
  assert.notEqual(replacement, "demo");
  fs.mkdirSync(reservationPath(dir, replacement));
  rejects(() => lib.rename({ ...lib.list()[0], name: "demo" }), "BUSY");
  assert.ok(fs.existsSync(join(dir, "other.wav")));
});

test("a failed final cleanup keeps recovery files protected and the old ID unavailable", t => {
  const { lib, dir, names } = fixture(t, ["demo.wav", "demo.prompt.txt"]);
  const ticket = lib.prepareDelete(lib.list()[0]);
  const unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", path => {
    if (path === join(reservationPath(dir, "demo"), "1")) throw new Error("locked");
    unlink(path);
  });
  rejects(() => confirm(lib, ticket), "RECOVERY_REQUIRED");
  assert.deepEqual(lib.list(), []);
  assert.ok(names().some(name => name.startsWith(".voxcpm-retired-")));
  assert.deepEqual(fs.readdirSync(reservationPath(dir, "demo")), ["1"]);
});

test("generated suffixes cannot silently take over a literal filename ID", t => {
  const { lib } = fixture(t, ["a.wav", "a.mp3", "a-2.wav"]);
  const list = lib.list();
  assert.equal(new Set(list.map(v => v.id)).size, 3);
  for (const item of list) {
    rejects(() => lib.checkName(item.id), "NAME_CONFLICT");
    if (item.name !== item.id) assert.ok(item.conflict);
  }
});

test("a delete ticket is scoped to one handle and invalidated by a new confirmation", t => {
  const { lib, ctx, names } = fixture(t, ["demo.wav"]);
  const other = getVoiceLibrary(ctx, { getProtectedVoices: () => [] });
  const first = lib.prepareDelete(lib.list()[0]);
  rejects(() => confirm(other, first), "CONFIRMATION_REQUIRED");
  lib.prepareDelete(lib.list()[0]);
  rejects(() => confirm(lib, first), "CONFIRMATION_REQUIRED");
  assert.deepEqual(names(), ["demo.wav"]);
});
