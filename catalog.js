// One allocation policy for directory scans, imports and library edits.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const BUNDLED_ASSETS_DIR = join(dirname(fileURLToPath(import.meta.url)), "assets");
const extensions = new Set([".wav", ".flac", ".ogg", ".mp3"]);
const retiredPrefix = ".voxcpm-retired-";
export const fold = value => value.normalize("NFC").toLowerCase();
const hash = value => createHash("sha256").update(value).digest("hex");
export const retirementPath = (root, id) => join(root, retiredPrefix + hash(id));
export const reservationPath = (root, id) => join(root, ".voxcpm-import-" + hash(fold(id)));

export function validVoiceName(name) {
  return typeof name === "string" && name.isWellFormed() && name === name.trim() &&
    name.length > 0 && Buffer.byteLength(name) <= 180 && !/^[.]|[.]$|[<>:"/\\|?*\p{Cc}\p{Cf}]/u.test(name) &&
    !/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name);
}

// Host cache lookup uses the public ID before calling the plugin. An ID retired
// by a library operation must never alias another voice, even after restart.
export function voiceIdFromFile(filename, used = new Set(), retired) {
  const stem = basename(filename, extname(filename));
  const base = stem.trim().replace(/[\\/\s]+/g, "-") || "voice";
  let id = base;
  let suffix = 2;
  while (used.has(id) || (retired?.size && retired.has(hash(id)))) id = base + "-" + suffix++;
  used.add(id);
  return id;
}

export function listVoiceFiles(root = BUNDLED_ASSETS_DIR, retired) {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  const entries = readdirSync(root, { withFileTypes: true });
  if (retired) {
    for (const entry of entries) {
      if (entry.name.startsWith(retiredPrefix)) retired.add(entry.name.slice(retiredPrefix.length));
    }
  }
  return entries.filter(entry => entry.isFile() && extensions.has(extname(entry.name).toLowerCase()))
    .sort((a, b) => a.name.localeCompare(b.name, "zh-CN") ||
      (a.name < b.name ? -1 : Number(a.name > b.name)))
    .map(entry => ({ name: entry.name, path: join(root, entry.name) }));
}

// Never displace another voice, including generated suffixes and bundled IDs.
export function availableVoiceId(root, name, extension = ".wav") {
  const used = new Set(), retired = new Set();
  const files = [...listVoiceFiles(root, retired), ...listVoiceFiles()];
  const filename = name + extension;
  const base = fold(voiceIdFromFile(filename));
  const id = voiceIdFromFile(filename, new Set(), retired);
  const reserved = new Set([base, fold(id)]);
  for (const file of files) {
    const existing = voiceIdFromFile(file.name, used, retired);
    if (reserved.has(fold(existing)) || reserved.has(fold(voiceIdFromFile(file.name)))) return null;
  }
  // Include dangling links, directories and orphaned transcripts.
  const targets = [fold(filename), fold(name + ".prompt.txt")];
  return readdirSync(root).some(f => targets.includes(fold(f))) ? null : id;
}
