import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

test("voice mutations protect active, queued and cancelled-but-still-running synthesis", async t => {
  const root = mkdtempSync(join(tmpdir(), "library busy "));
  const voices = join(root, "voices");
  const env = {
    VOXCPM_PYTHON: process.env.TEST_PYTHON || (process.platform === "win32" ? "python.exe" : "python3"),
    VOXCPM_VOICES_DIR: voices, VOXCPM_PRELOAD: "0", VOXCPM_MAX_REQUESTS: "3",
    VOXCPM_MODEL: "fixture/model", VOXCPM_TIMEOUT_MS: "20000", VOXCPM_SHUTDOWN_MS: "2000",
    NUMBA_CACHE_DIR: join(root, "jit"), CUDA_CACHE_PATH: join(root, "cuda"),
    TMPDIR: root, TMP: root, TEMP: root, DSH_HOME: root, PYTHONNOUSERSITE: "1", PYTHONPATH: root,
  };
  const old = { ...process.env };
  let provider, dispose, exited = false;
  Object.assign(process.env, env);
  t.after(async () => {
    await dispose?.();
    for (const key of Object.keys(env)) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  mkdirSync(voices);
  for (const file of ["index.js", "tts-text.js", "tts-rules.js", "catalog.js", "voice-library.js", "package.json"]) {
    copyFileSync(file, join(root, file));
  }
  for (const id of ["active", "waiting"]) writeFileSync(join(voices, id + ".wav"), "synthetic");
  writeFileSync(join(root, "worker.py"), `import sys, time
from pathlib import Path
root = Path(__file__).parent
print('@@RESULT@@{"event":"ready"}', flush=True)
if sys.stdin.readline():
    (root / "received").touch()
    while not (root / "release").exists():
        time.sleep(.01)
`);
  const ctx = {
    petApi7340: { voice: { register(p) { provider = p; return () => {}; } } },
    logger: () => ({ debug(line) { if (line.includes("worker exited code=0")) exited = true; } }),
    effect(fn) { dispose = fn(); },
  };
  const { apply, getVoiceLibrary } = await import(pathToFileURL(join(root, "index.js")));
  apply(ctx);
  const library = getVoiceLibrary(ctx, { getProtectedVoices: () => [] });
  const entry = id => library.list().find(item => item.id === id);
  const checkBlocked = id => {
    const { revision } = entry(id);
    assert.throws(() => library.rename({ id, revision, name: "new" }), { code: "VOICE_IN_USE" });
    assert.throws(() => library.prepareDelete({ id, revision }), { code: "VOICE_IN_USE" });
  };
  const active = new AbortController(), waiting = new AbortController();
  const submit = (voice, { signal }) => assert.rejects(
    provider.synthesize({ text: "fixture", voice, signal }), /aborted/);
  const requests = [submit("active", active), submit("waiting", waiting)];
  try {
    for (let i = 0; i < 300 && !existsSync(join(root, "received")); i++) await delay(25);
    assert.ok(existsSync(join(root, "received")));
    checkBlocked("active");
    checkBlocked("waiting");
    waiting.abort();
    active.abort();
    await Promise.all(requests);
    assert.equal(exited, false);
    checkBlocked("active");
  } finally {
    waiting.abort();
    active.abort();
    writeFileSync(join(root, "release"), "");
    await Promise.all(requests);
  }
  for (let i = 0; i < 200 && !exited; i++) await delay(25);
  assert.ok(exited);
  const { id, revision } = entry("active");
  assert.ok(library.prepareDelete({ id, revision }).token);
});
