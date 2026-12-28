import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { apply, getVoiceLibrary } from "../index.js";

const source = process.env.TEST_PET_VOICE_DIR;

test("dsh-pet 0.4.14 rejects retired IDs before cache lookup, including after re-registration",
  { skip: !source && "requires the pinned dsh-pet voice modules" }, async t => {
    const root = mkdtempSync(join(tmpdir(), "library cache "));
    const voices = join(root, "voices");
    const settings = { VOXCPM_PRELOAD: "0", VOXCPM_VOICES_DIR: voices, DSH_HOME: root };
    const previous = { ...process.env };
    let dispose;
    t.after(async () => {
      await dispose?.();
      for (const key of Object.keys(settings)) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    });
    Object.assign(process.env, settings);
    mkdirSync(voices);
    writeFileSync(join(voices, "old.wav"), "fixture");
    writeFileSync(join(voices, "other.wav"), "unrelated fixture");

    // Real host registry, lookup and cache. Only synthesis is a test double.
    writeFileSync(join(root, "package.json"), '{"type":"module"}');
    for (const file of ["registry.ts", "speak.ts", "types.ts", "cache.ts"]) {
      copyFileSync(join(source, file), join(root, file));
    }
    const { registerVoiceProvider } = await import(pathToFileURL(join(root, "registry.ts")));
    const { createVoiceService } = await import(pathToFileURL(join(root, "speak.ts")));
    const host = createVoiceService({ userRoot: root });
    const generated = [];
    function start() {
      const ctx = {
        petApi7340: { voice: { register(provider) {
          return registerVoiceProvider({
            ...provider,
            async synthesize({ voice }) {
              generated.push(voice);
              return Uint8Array.of(generated.length);
            },
          });
        } } },
        effect(fn) { dispose = fn(); },
      };
      apply(ctx);
      return getVoiceLibrary(ctx, { getProtectedVoices: () => [] });
    }
    const speak = id => host.speak({ text: "same request", voice: "voxcpm/" + id });
    async function retired(id, file) {
      assert.ok(existsSync(file), "existing cache file stays host-owned");
      assert.equal((await speak(id)).reason, "bad-request");
    }

    let lib = start();
    const first = await speak("old");
    const other = await speak("other");
    assert.ok(first.ok && other.ok);
    assert.deepEqual(await speak("old"), first);
    const { id, revision } = lib.list().find(v => v.id === "old");
    const renamed = lib.rename({ id, revision, name: "new" });
    await retired(id, first.file);
    const next = await speak(renamed.id);
    assert.ok(next.ok && next.file !== first.file);
    assert.deepEqual(await speak(renamed.id), next);
    const ticket = lib.prepareDelete({ id: renamed.id, revision: renamed.revision });
    lib.confirmDelete({ id: ticket.id, token: ticket.token, confirmed: true });
    await retired(renamed.id, next.file);
    assert.deepEqual(await speak("other"), other);
    assert.deepEqual(generated, ["old", "other", renamed.id]);

    await dispose();
    assert.deepEqual(host.list().providers, []);
    for (const name of ["old", "new"]) {
      writeFileSync(join(voices, name + ".wav"), "replacement fixture", { flag: "wx" });
    }
    lib = start();
    await retired(id, first.file);
    await retired(renamed.id, next.file);
    for (const name of ["old", "new"]) {
      const fresh = lib.list().find(v => v.name === name);
      assert.ok(fresh && fresh.id !== id && fresh.id !== renamed.id);
      const played = await speak(fresh.id);
      assert.ok(played.ok && played.file !== first.file && played.file !== next.file);
      assert.deepEqual(await speak(fresh.id), played);
    }
    assert.deepEqual(await speak("other"), other);
    assert.equal(generated.length, 5, "each replacement generates once and unrelated audio remains cached");
  });
