// Only an entire, short annotation can match. Never search inside dialogue.
const actions = new Set([
  "笑", "笑了笑", "笑着说", "微笑", "微笑着说", "微微一笑", "露出微笑", "轻笑",
  "偷笑", "嘿嘿一笑", "咧嘴笑", "大笑", "笑出声", "叹气", "叹了口气", "叹了一口气",
  "点头", "点点头", "点了点头", "点头微笑", "摇头", "摇摇头", "摇了摇头",
  "歪头", "歪着头", "歪歪头", "歪了歪头", "抬头", "低头", "低下头", "转头",
  "眨眼", "眨眨眼", "眨了眨眼", "眨眼睛", "眨眨眼睛", "眨了眨眼睛", "眨巴眼睛", "眨巴眨巴眼睛",
  "歪着小脑袋", "歪了歪脑袋", "微笑着挥手", "微笑着点头", "挥了挥小手", "打了个哈欠",
  "挥手", "挥挥手", "挥了挥手", "挥手告别", "招手", "招招手", "拍拍手", "鼓掌",
  "叉腰", "摊手", "捂脸", "脸红", "挠头", "挠挠头", "打哈欠", "伸懒腰", "伸了个懒腰",
  "凑近", "靠近", "凑过来", "转圈", "转了个圈", "跳起来", "蹦蹦跳跳",
  "摇尾巴", "摇摇尾巴", "摇了摇尾巴", "摇着尾巴", "摆尾", "摆摆尾巴", "摆了摆尾巴",
  "甩尾巴", "甩了甩尾巴", "摆动鱼尾", "摇动尾巴", "晃了晃尾巴", "摇晃着尾巴", "扑腾鱼鳍", "拍打鱼鳍",
  "吐泡泡", "吐了个泡泡", "吐出一串泡泡", "游过来", "游来游去", "冒泡", "蹭蹭", "蹭了蹭",
  "smiles", "smiling", "grins", "laughs", "giggles", "chuckles", "nods", "nods head",
  "nods in agreement", "shakes head", "tilts head", "waves", "waves hello", "waves goodbye",
  "waves a hand", "sighs", "blinks", "winks", "shrugs", "claps", "yawns", "blushes",
  "looks up", "looks down", "leans closer", "wags tail", "swims closer", "blows bubbles",
]);

const directions = new Set([
  "轻声", "低声", "小声", "轻声地", "小声地", "轻声说", "小声说", "低声说", "低声耳语",
  "压低声音", "提高声音", "轻声细语", "温柔地说", "大声说", "语气温柔", "语气轻快",
  "语气认真", "语气严肃", "语气欢快", "声音渐弱", "停顿", "停顿一下", "停顿片刻",
  "短暂停顿", "沉默片刻", "稍作停顿", "深吸一口气", "背景音乐响起", "灯光渐暗",
  "whispers", "whispering", "in a whisper", "softly", "quietly", "speaks softly",
  "lowers voice", "raises voice", "pause", "pauses", "brief pause", "pauses briefly",
  "long pause", "beat of silence", "music fades", "music fades in", "music fades out",
  "stage lights dim", "lights dim", "sound of footsteps",
]);

function phrase(text) {
  if (directions.has(text) ||
      /^(?:停顿|暂停)\s*(?:[0-9]{1,2}(?:\.[0-9])?|[一二两三四五六七八九十半])\s*秒$/u.test(text) ||
      /^pauses? (?:for )?[0-9]{1,2}(?:\.[0-9])? (?:s|seconds?)$/u.test(text)) {
    return "stage_direction";
  }
  if (actions.has(text)) return "action";
  const bare = text
    .replace(/^豆腐鱼/u, "")
    .replace(/^(?:轻轻|缓缓|慢慢|微微|用力|开心|高兴|害羞|俏皮|调皮|兴奋|温柔|无奈|认真|默默|悄悄)地?/u, "")
    .replace(/^(?:gently|softly|slowly|happily|quietly) /u, "")
    .replace(/ (?:gently|softly|slowly|happily|quietly|warmly|shyly|excitedly)$/u, "");
  return actions.has(bare) ? "action" : null;
}

export function classify(inner) {
  if (inner.length > 80 || /[\r\n]/u.test(inner)) return null;
  const value = inner.trim().toLowerCase().replace(/[ \t]+/gu, " ");
  // An explicit label permits a short cue outside the vocabulary, but never a
  // quotation, multi-clause sentence or embedded block of dialogue.
  const tag = /^(动作|action|舞台提示|舞台说明|stage[ _-]direction|音效|sfx|语气|tone)\s*[:：]\s*([\p{L}\p{M}\p{N} -]{1,40})$/u.exec(value);
  if (tag && tag[2].trim() && !/^(?:我|你|他|她|它|请|i |you |we |they )/u.test(tag[2])) {
    return { type: /^(?:动作|action)$/u.test(tag[1]) ? "action" : "stage_direction", reason: "label" };
  }
  const parts = value.split(/\s*[,，、]\s*| and |并且|然后/u);
  if (parts.length > 3) return null;
  const type = phrase(parts[0]);
  if (!type || !parts.every(part => phrase(part) === type)) return null;
  return { type, reason: "cue" };
}
