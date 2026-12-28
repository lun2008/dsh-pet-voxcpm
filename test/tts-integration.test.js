// Opt-in exercise of the host's actual voice service, plugin and Python worker.
// Only known source files are copied. Neither private voices nor a model are needed.
import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL, fileURLToPath } from "node:url";
const plugin = fileURLToPath(new URL("../", import.meta.url));

const { TEST_PET_VOICE_DIR: host, TEST_PYTHON: python } = process.env;
const fixtures = [
  ["provider filtering, cache, prompt, switch and action-only silence", null],
  ["missing processor", ""],
  ["throwing processor", 'export function processTtsText(){ throw Error("sensitive detail"); }'],
  ["malformed processor result", 'export function processTtsText(originalText){return {originalText, speechText:"", shouldSpeak:false, segments:[]};}'],
  ["ill-formed Unicode result", 'export function processTtsText(originalText){return {originalText, speechText:String.fromCharCode(0xd800), shouldSpeak:true};}'],
  ["oversized replacement", 'export function processTtsText(originalText){return {originalText, speechText:"X".repeat(2**20), shouldSpeak:true};}'],
];
for (const [title, substitute] of fixtures) test(title, {
  skip: !(host && python) && "set TEST_PET_VOICE_DIR and TEST_PYTHON",
  timeout: 30000,
}, async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tts 语音 ")));
  const voices = join(dir, "voices");
  const previous = { ...process.env };
  let dispose;
  t.after(async () => {
    try { await dispose?.(); }
    finally {
      for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
      rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
    }
  });
  mkdirSync(voices);
  Object.assign(process.env, {
    HOME: dir, USERPROFILE: dir, DSH_HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir,
    VOXCPM_PYTHON: python, VOXCPM_VOICES_DIR: voices, VOXCPM_DEVICE: "cpu",
    VOXCPM_PRELOAD: "0", VOXCPM_MODEL: "mock/fixture",
    HF_HOME: dir, HF_HUB_CACHE: dir, TORCH_HOME: dir, PYTHONPATH: dir,
    NUMBA_CACHE_DIR: dir, CUDA_CACHE_PATH: dir, PYTHONNOUSERSITE: "1",
    PYTHONDONTWRITEBYTECODE: "1", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1",
  });
  delete process.env.PYTHONHOME;
  const place = (name, data) => writeFileSync(join(dir, name), data, { flag: "wx" });
  for (const f of ["registry.ts", "speak.ts", "types.ts", "cache.ts"]) copyFileSync(join(host, f), join(dir, f));
  for (const f of ["index.js", "catalog.js", "voice-library.js", "worker.py"]) copyFileSync(join(plugin, f), join(dir, f));
  if (substitute === null) {
    for (const f of ["tts-text.js", "tts-rules.js"]) copyFileSync(join(plugin, f), join(dir, f));
  } else if (substitute) place("tts-text.js", substitute);
  place("package.json", JSON.stringify({ type: "module" }));
  place("voices/demo.wav", "fixture, never decoded");
  place("voices/other.wav", "fixture, never decoded");
  place("voices/demo.prompt.txt", "（微笑）这是参考文本");
  place("torch.py", "# CPU test double\n");
  place("huggingface_hub.py", "raise AssertionError('no hub access')\n");
  place("voxcpm.py", `
from pathlib import Path
import json, os
class VoxCPM:
    @classmethod
    def from_pretrained(cls, model, **options):
        assert model == "mock/fixture" and options["local_files_only"]
        assert os.environ["HF_HUB_OFFLINE"] == "1"
        return cls()

    tts_model = type("Fixture", (), {"sample_rate": 16000})
    def generate(self, text, **kwargs):
        with Path(__file__).with_name("calls.jsonl").open("a", encoding="utf8") as file:
            print(json.dumps([text, kwargs.get("prompt_text")]), file=file)
        return bytes(320)
`);
  place("soundfile.py", `
import wave
def write(buffer, data, sample_rate, **options):
    with wave.open(buffer, "wb") as stream:
        stream.setparams((1, 2, sample_rate, 0, "NONE", ""))
        stream.writeframes(data)
`);
  const load = name => import(pathToFileURL(join(dir, name)).href);
  const { registerVoiceProvider } = await load("registry.ts");
  const { createVoiceService } = await load("speak.ts");
  const { apply } = await load("index.js");
  const svc = createVoiceService({ userRoot: dir });
  const logs = [];
  apply({
    logger() { return { debug: msg => logs.push(msg) }; },
    petApi7340: { voice: { register: registerVoiceProvider } },
    effect(register) { dispose = register(); },
  });
  const calls = () => readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const original = "（开心地摇尾巴）主人，你终于回来啦！（蹭蹭）";
  const input = Object.freeze({ text: original, voice: "voxcpm/demo", rate: "+0%" });
  const run = async (text, overrides = {}) => {
    const response = await svc.speak(text === undefined ? input : { ...input, text, ...overrides });
    assert.ok(response.ok);
    assert.equal(response.contentType, "audio/wav");
    assert.equal(readFileSync(response.file).subarray(0, 4).toString(), "RIFF");
    return response.file;
  };
  const prompt = "（微笑）这是参考文本";
  const first = await run();
  assert.equal(input.text, original);
  assert.equal(await run(), first);
  if (substitute !== null) {
    await run("（点头）第二句");
    assert.deepEqual(calls(), [[original, prompt], ["（点头）第二句", prompt]]);
    assert.equal(logs.filter(s => s.includes("text processor unavailable")).length, title === "oversized replacement" ? 0 : 1);
    assert.doesNotMatch(logs.join("\n"), /sensitive detail|主人|第二句|参考文本/);
    return;
  }
  const spoken = "主人，你终于回来啦！";
  assert.notEqual(await run(spoken), first); // unmodified host key
  assert.notEqual(await run(original, { voice: "voxcpm/other" }), first);
  assert.notEqual(await run(original, { rate: "+10%" }), first);
  await run("(smiles) Welcome home!");
  await run("（挥手）Hello，明天（周六）见！");
  await run("请读出（蹭蹭）这两个字。");
  await run("（舞台提示：灯光渐暗）晚安。");
  const silence = readFileSync(await run("（蹭蹭）（点头）"));
  assert.equal(silence.length, 1644);
  assert.equal(silence.readUInt32LE(24), 16000);
  assert.equal(silence.readUInt32LE(40), 1600);
  assert.equal(silence.subarray(44).every(v => v === 0), true);
  assert.deepEqual(calls(), [
    [spoken, prompt], [spoken, prompt], [spoken, null], [spoken, prompt],
    ["Welcome home!", prompt], ["Hello，明天（周六）见！", prompt],
    ["请读出（蹭蹭）这两个字。", prompt], ["晚安。", prompt],
  ]);
});
