import test from "node:test";
import assert from "node:assert/strict";
import { processTtsText as processText, prepareTtsRequest } from "../tts-text.js";

const examples = [
  ["（开心地摇尾巴）主人，你终于回来啦！（蹭蹭）", "主人，你终于回来啦！", ["action", "action"]],
  ["（蹭了蹭）早安！", "早安！", ["action"]],
  ["（点了点头）豆腐鱼来啦！", "豆腐鱼来啦！", ["action"]],
  ["我在哦（轻轻地摇了摇尾巴）！", "我在哦！", ["action"]],
  ["（豆腐鱼吐泡泡）今天过得好吗？", "今天过得好吗？", ["action"]],
  ["（开心地眨了眨眼睛）豆腐鱼来了", "豆腐鱼来了", ["action"]],
  ["（轻轻晃了晃尾巴）嗨", "嗨", ["action"]],
  ["（轻轻点头），好的。", "好的。", ["action"]],
  ["（停顿一秒）继续。", "继续。", ["stage_direction"]],
  ["谢谢你（微笑）！", "谢谢你！", ["action"]],
  ["Thank you (smiles)!", "Thank you!", ["action"]],
  ["（微笑着挥手）你好！", "你好！", ["action"]],
  ["（微笑，挥手）你好。", "你好。", ["action"]],
  ["Hello (Waves) world!", "Hello world!", ["action"]],
  ["(smiles warmly) Let's go!", "Let's go!", ["action"]],
  ["*nods* Yes, I'm here.", "Yes, I'm here.", ["action"]],
  ["[SFX: footsteps] Come in.", "Come in.", ["stage_direction"]],
  ["【舞台提示：灯光渐暗】（温柔地说）晚安。", "晚安。", ["stage_direction", "stage_direction"]],
  ["[动作:抬起鱼鳍] 嗨！", "嗨！", ["action"]],
  ["[softly] 你好（眨眨眼）！See you. (waves)", "你好！See you.", ["stage_direction", "action", "action"]],
  ["A（挥手）B（轻声）C", "A B C", ["action", "stage_direction"]],
  ["Hi (waves) (smiles)!", "Hi!", ["action", "action"]],
  ["Hi（微笑） （点头）there.", "Hi there.", ["action", "action"]],
  ["第一行\n（点头）\n第二行", "第一行\n第二行", ["action"]],
  ["第一行  （停顿 1.5 秒）  第二行。", "第一行 第二行。", ["stage_direction"]],
  ["(pauses for 2 seconds) OK.", "OK.", ["stage_direction"]],
  ["[小声地] 我在。（挥挥手）", "我在。", ["stage_direction", "action"]],
  ["你好（点头）！版本（v1.0）没变。", "你好！版本（v1.0）没变。", ["action"]],
  ["😀（挥手）你好", "😀你好", ["action"]],
  ["（轻轻点头）你好！(smiles) See you.", "你好！ See you.", ["action", "action"]],
  ["（挥手）[低声]……", "", ["action", "stage_direction"]],
  ["（点头） （挥手）", "", ["action", "action"]],
  ["（点头）[小声]（微笑）", "", ["action", "stage_direction", "action"]],
];

function verify(source, result) {
  assert.equal(result.originalText, source);
  assert.equal(result.segments.map(s => s.raw).join(""), source);
  let at = 0;
  for (const s of result.segments) {
    assert.equal(s.start, at);
    assert.ok(s.end > at);
    assert.equal(source.slice(s.start, s.end), s.raw);
    assert.ok(s.reason);
    at = s.end;
  }
  assert.equal(at, source.length);
  assert.equal(result.shouldSpeak, !!result.speechText.trim());
}

for (const [source, expected, types] of examples) {
  test("cue: " + JSON.stringify(source), () => {
    const r = processText(source);
    verify(source, r);
    assert.equal(r.speechText, expected);
    assert.deepEqual(r.segments.filter(s => s.type !== "speech").map(s => s.type), types);
    assert.equal(processText(r.speechText).speechText, r.speechText);
  });
}

const keep = [
  "", " \n\t ", "普通文本。English too!", "我（微笑）着回答。", "He (smiles) at you.",
  "请读出（蹭蹭）这两个字。", "（蹭蹭，我想你了）", "（这个周六）去吗？", "药量（每次 2 片）", "折扣（50%）", "VoxCPM（本地语音模型）",
  "我说的是（我点头是因为同意）", "（点头，我同意）", "(smiles, I agree)", "（动作：点头，我同意）",
  "（我不想微笑）", "（不确定（点头））", "（点头）或（摇头）", "这是（未知动作）", "谢谢（笑死我了）",
  "请把“（点头）”读出来", "请读（微笑）", "请解释 (smiles) 的语法", "The word (waves) is plural.",
  "我说（点头）是动词。", "**(smiles)**", "（不要微笑）", "请读出（点头）这两个字。",
  "请原样念（微笑）。", "翻译一下（点头）。", "The word (nods) is a verb.",
  "What does (smiles) mean?", "“你好（点头）”", "「[低声]」", "He said '(smiles)'.",
  "set(smiles) + sin(π/2)", "array[waves]", "1 + (2 * 3)", "[smiles](https://example.invalid)",
  "![微笑](local.png)", "https://example.invalid/(smiles)", "`(smiles)`", "```js\n(whispers)\n```",
  "~~~\n（挥手）\n~~~", "`（微笑）", "*important*", "**bold**", "\\（点头）", "（）【】[]()",
  "（错误[微笑）", "（不确定（点头）", "[waves", "x（点头\n）", "“（微笑）", "文本\n  普通段落  \n",
];
for (const source of keep) {
  test("keep: " + JSON.stringify(source), () => {
    const r = processText(source);
    verify(source, r);
    assert.equal(r.speechText, source);
    assert.ok(r.segments.every(s => s.type === "speech"));
  });
}

test("offsets count UTF-16 units and retain ambiguous annotations with reasons", () => {
  const r = processText("😀（挥手）呀（注释）");
  assert.deepEqual(r.segments[1], { type: "action", reason: "cue", start: 2, end: 6, raw: "（挥手）" });
  assert.equal(r.segments.at(-1).reason, "uncertain");
  assert.equal(processText("（点头").segments[0].reason, "unbalanced");
});
test("code and literal quotes do not suppress a later valid cue", () => {
  const raw = '`（点头）` “（点头）” (waves) OK';
  assert.equal(processText(raw).speechText, '`（点头）` “（点头）” OK');
});
test("literal opt-out for notices, reading aloud, or non-LLM requests", () => {
  const t = "（点头） (whispers) 请原样读取。";
  const literal = processText(t, { mode: "verbatim" });
  assert.equal(literal.speechText, t);
  assert.equal(literal.segments[0].reason, "verbatim");
});
test("reject invalid input without echoing its contents", () => {
  for (const t of [undefined, 7, null, [], {}, "secret\ud800"]) {
    assert.throws(() => processText(t), e => e instanceof TypeError && !e.message.includes("secret"));
  }
  assert.throws(() => processText("hi", { mode: "typo" }), TypeError);
});
test("long or deeply nested brackets are not truncated or recursively parsed", () => {
  for (const t of ["（".repeat(30000) + "（点头）", "(".repeat(30000) + "waves" + ")".repeat(30000),
    "（" + "微笑".repeat(30000) + "）", "（动作：" + "点".repeat(90) + "）"]) {
    const r = processText(t);
    verify(t, r);
    assert.equal(r.speechText, t);
  }
});
test("mixed delimiters and emoji reconstruct exactly for 1000 seeded fixtures", () => {
  let seed = 7;
  const tokens = ["中", "（", "(", ")", "]", "）", "🎣", "e\u0301", "（点头）", "*", "`", " ", "'", "\r\n", "[pause]", "OK"];
  for (let i = 0; i < 1000; i++) {
    let text = "";
    for (let j = 0; j < 35; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      text += tokens[seed >>> 28];
    }
    verify(text, processText(text));
  }
});

test("request keeps routing and excludes raw annotations, debug data and unrelated properties", () => {
  const input = Object.freeze({ text: "（挥手）你好", voice: "voxcpm/test", rate: "+10%", secret: "omit" });
  const { request, analysis } = prepareTtsRequest(input);
  assert.deepEqual(request, { text: "你好", voice: input.voice, rate: "+10%" });
  assert.equal(analysis.originalText, input.text);
  assert.deepEqual(prepareTtsRequest({ text: "Ok" }).request, { text: "Ok" });
  assert.equal(prepareTtsRequest(input, { mode: "verbatim" }).request.text, input.text);
});
test("pure action or blank returns null, never a silent cache item", () => {
  for (const text of ["", "\t", "(nods)", "（微笑）……", "[stage direction: lights dim]"]) {
    assert.equal(prepareTtsRequest({ text }).request, null);
  }
});
test("adapter preserves the original host limit even if the result is shorter", () => {
  assert.equal(prepareTtsRequest({ text: "😀".repeat(250) }).request.text.length, 500);
  assert.throws(() => prepareTtsRequest({ text: "A".repeat(498) + "（点头）" }), RangeError);
  assert.equal(processText("A".repeat(510)).speechText.length, 510);
});
