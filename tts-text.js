import { classify } from "./tts-rules.js";

const brackets = new Map([["(", ")"], ["（", "）"], ["[", "]"], ["【", "】"]]);
const closers = new Set(brackets.values());
const quotes = new Map([["“", "”"], ["‘", "’"], ["「", "」"], ["『", "』"],
  ["《", "》"], ['"', '"'], ["'", "'"]]);
const speech = reason => ({ type: "speech", reason });

// Inspect only top-level annotations. An unknown outer phrase owns all its
// nested text. Mismatched delimiters protect the remainder, not just one token.
function bracketSpan(text, start) {
  const stack = [brackets.get(text[start])];
  let nested = false;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") { i++; continue; }
    if (brackets.has(ch)) {
      nested = true;
      stack.push(brackets.get(ch));
    } else if (closers.has(ch)) {
      if (stack.pop() !== ch) break;
      if (!stack.length) return { end: i + 1, protectedBy: nested ? "nested" : null };
    }
  }
  return { end: text.length, protectedBy: "unbalanced" };
}

function literalEnd(text, at, close) {
  for (let i = at; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text.startsWith(close, i)) return i + close.length;
  }
  return text.length;
}

function contextual(text, start, end) {
  const before = text.slice(Math.max(0, start - 40), start);
  const after = text.slice(end, end + 36);
  // Function arguments, links, explicit examples and choices can be literal.
  return /(?:请读|朗读|读出|念出|原样念|不要读|不要念|解释|翻译|输入|写下|保留|输出|举例|例如|比如|单词|词语|符号|括号|选项|选择|请|或者|还是|或|和|与|是指|表示|指令|命令|参数|动作名|意思是)(?:一下)?\s*[:：]?\s*$/u.test(before)
    || /(?:^|[。？！,!.?，])\s*(?:[我你他她它]们?|i|you|he|she|it|we|they)\s*$/iu.test(before)
    || /^(?:[着了过]|是(?:名词|动词|形容词|一个词|什么意思))/u.test(after)
    || /(?:\*\*|__)$/u.test(before)
    || /\b(?:read|say|print|type|spell|pronounce|translate|word|term|example|means|called|write|or|function)\s*:?\s*$/iu.test(before)
    || /^\s*(?:的(?:意思|含义|用法|读音|拼写|英文|中文|时候|语法)|是什么意思|怎么读|这个词|这个动作|或者|还是|或|表示|指的是|means?\b|is (?:a |the )?(?:word|verb|noun)\b)/iu.test(after)
    || (text[start] === "(" && /[\w./@)\]]$/u.test(before))
    || (text[start] === "[" && (/[\w./@!]$/u.test(before) || after.startsWith("(")))
    || (text[start] === "*" && (/\w$/u.test(before) || /^\w/u.test(after)));
}

function scan(text) {
  const segments = [];
  let cursor = 0;
  function append(end, kind) {
    if (cursor < end) segments.push({ ...kind, start: cursor, end, raw: text.slice(cursor, end) });
    cursor = end;
  }
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    let end, protectedBy;
    if (ch === "`" || text.startsWith("~~~", i)) {
      const fence = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) :
        text.startsWith("``", i) ? "``" : "`";
      end = literalEnd(text, i + fence.length, fence);
      protectedBy = "code";
    } else if (quotes.has(ch) && !(ch === "'" && /\w/u.test(text[i - 1] ?? ""))) {
      end = literalEnd(text, i + 1, quotes.get(ch));
      protectedBy = "quoted";
    } else if (brackets.has(ch)) {
      ({ end, protectedBy } = bracketSpan(text, i));
    } else if (ch === "*" && text[i - 1] !== "*" && text[i + 1] !== "*") {
      // Bound the search to one short, unambiguous role-play cue.
      const distance = text.slice(i + 1, i + 82).indexOf("*");
      if (distance < 1 || text[i + distance + 2] === "*") { i++; continue; }
      end = i + distance + 2;
    } else {
      i++;
      continue;
    }
    append(i, speech("text"));
    if (!protectedBy && text[i - 1] === "\\") protectedBy = "escaped";
    if (!protectedBy && contextual(text, i, end)) protectedBy = "context";
    const kind = protectedBy ? speech(protectedBy) :
      classify(text.slice(i + 1, end - 1)) ?? speech("uncertain");
    append(end, kind);
    i = end;
  }
  append(text.length, speech("text"));
  return segments;
}

// Change spaces only at the seams left by removed annotations.
function joinSpeech(segments) {
  // Coalesce adjacent speech records first. Protected spans can split a
  // sentence into several records, including isolated whitespace.
  const runs = [];
  let run = [];
  for (const part of segments) {
    if (part.type === "speech") run.push(part.raw);
    else if (run.length) {
      runs.push(run.join(""));
      run = [];
    }
  }
  if (run.length) runs.push(run.join(""));
  const pieces = [];
  let space = false, newline = false;
  for (const raw of runs) {
    let value = raw.trim();
    if (!pieces.length && segments[0].type !== "speech") value = value.replace(/^[,，、]\s*/u, "");
    const leading = raw.slice(0, raw.length - raw.trimStart().length);
    space ||= leading.length > 0;
    newline ||= /[\r\n]/u.test(leading);
    if (!value) continue;
    const left = pieces.at(-1);
    if (left && !/^[,，.。!！?？;；:：、…]/u.test(value)) {
      if (newline) pieces.push("\n");
      else if (space || (/[a-z0-9]$/iu.test(left) && /^[a-z0-9]/iu.test(value))) pieces.push(" ");
    }
    pieces.push(value);
    const trailing = raw.slice(raw.trimEnd().length);
    space = trailing.length > 0;
    newline = /[\r\n]/u.test(trailing);
  }
  const joined = pieces.join("");
  return /^[\s,，.。!！?？;；:：、…]*$/u.test(joined) ? "" : joined;
}

/** Pure, local analysis. Offsets use JavaScript UTF-16 units, end exclusive. */
export function processTtsText(text, { mode = "llm" } = {}) {
  if (typeof text !== "string") throw new TypeError("text must be a string");
  if (!text.isWellFormed()) throw new TypeError("text must be well-formed Unicode");
  if (mode !== "llm" && mode !== "verbatim") throw new TypeError("unknown mode");
  const segments = mode === "llm" ? scan(text) :
    text ? [{ ...speech("verbatim"), raw: text, start: 0, end: text.length }] : [];
  const changed = segments.some(s => s.type !== "speech");
  const speechText = changed ? joinSpeech(segments) : text;
  return { originalText: text, segments, speechText, shouldSpeak: !!speechText.trim() };
}

/** Prepare the dsh-pet POST body only. Keep the analysis local to the caller. */
export function prepareTtsRequest({ text, voice, rate }, options) {
  if (typeof text === "string" && text.trim().length > 500) throw new RangeError("text exceeds 500 UTF-16 units");
  const analysis = processTtsText(text, options);
  const request = analysis.shouldSpeak ? { text: analysis.speechText } : null;
  if (request && voice !== undefined) request.voice = voice;
  if (request && rate !== undefined) request.rate = rate;
  return { request, analysis };
}
