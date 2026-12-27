// Removes screenshots of a person's own screen from agents' session files (wiki features/person-computer-use §
// Screenshots): each one sits beside PERSON_SCREEN_MARK in the same content array (one tool result), and is
// replaced by a line of text when the turn ends. Plain JavaScript with no imports: tavya runs it on the host and
// ships it into cloud computers, where Claude Code and Codex keep their sessions (`node person-screen-scrub.mjs
// <folder> <since ms>` prints {files, replaced}).
import fs from 'node:fs';
import path from 'node:path';

export const PERSON_SCREEN_MARK = 'tavya:person-screen';
export const SCRUBBED_TEXT = '[screenshot of the person’s screen removed when the turn ended; take a new one]';

const IMAGE_TYPES = new Set(['image', 'input_image', 'image_url']);
const isImagePart = (part) => !!part && typeof part === 'object' && !Array.isArray(part)
  && ((typeof part.type === 'string' && IMAGE_TYPES.has(part.type)) || (typeof part.mimeType === 'string' && part.mimeType.startsWith('image/') && 'data' in part));
const mentionsMark = (part) => typeof part === 'string' ? part.includes(PERSON_SCREEN_MARK)
  : !!part && typeof part === 'object' && !Array.isArray(part)
    && ['text', 'content', 'output'].some((k) => typeof part[k] === 'string' && part[k].includes(PERSON_SCREEN_MARK));

/** Replace, in place, every image beside the marker in any JSON a rail stores. Returns how many. */
export function scrubPersonScreenshots(value) {
  let replaced = 0;
  const walk = (node) => {
    if (Array.isArray(node)) {
      if (node.some(mentionsMark)) for (let i = 0; i < node.length; i++) if (isImagePart(node[i])) {
        // Each rail's own text part, so the session still reads as one of its own.
        node[i] = node[i].type === 'input_image' ? { type: 'input_text', text: SCRUBBED_TEXT } : { type: 'text', text: SCRUBBED_TEXT };
        replaced++;
      }
      for (const item of node) walk(item);
    } else if (node && typeof node === 'object') for (const item of Object.values(node)) walk(item);
  };
  walk(value);
  return replaced;
}

/** A JSONL (or one-JSON) file's text, scrubbed line by line; lines that are not JSON stay as they are. */
export function scrubJsonl(text) {
  let replaced = 0;
  const lines = text.split('\n').map((line) => {
    if (!line.includes(PERSON_SCREEN_MARK)) return line;
    try {
      const parsed = JSON.parse(line);
      const n = scrubPersonScreenshots(parsed);
      if (!n) return line;
      replaced += n;
      return JSON.stringify(parsed);
    } catch { return line; }
  });
  return { text: lines.join('\n'), replaced };
}

/** Every .jsonl/.json file under `root` written since `since` (ms) that mentions the marker, rewritten in place. */
export function scrubTree(root, since = 0) {
  const out = { files: 0, replaced: 0 };
  const visit = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules' && entry.name !== 'tools') visit(file); continue; }
      if (!entry.isFile() || !/\.jsonl?$/.test(entry.name)) continue;
      let stat;
      try { stat = fs.statSync(file); } catch { continue; }
      if (stat.mtimeMs < since || stat.size > 1024 * 1024 * 1024) continue;
      const text = fs.readFileSync(file, 'utf8');
      if (!text.includes(PERSON_SCREEN_MARK)) continue;
      const scrubbed = scrubJsonl(text);
      if (!scrubbed.replaced) continue;
      // Atomically: a reader never sees half a session.
      const temp = `${file}.scrub-${process.pid}`;
      fs.writeFileSync(temp, scrubbed.text, { mode: stat.mode });
      fs.renameSync(temp, file);
      out.files++; out.replaced += scrubbed.replaced;
    }
  };
  visit(root);
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const [root, since] = process.argv.slice(2);
  process.stdout.write(JSON.stringify(scrubTree(root ?? '.', Number(since) || 0)));
}
