import { StringDecoder } from 'node:string_decoder';

/** A text part of an OpenCode session export, as it was saved. */
export interface SessionTextPart { id: string; messageID?: string; text: string; start?: number; end?: number }

/** The window a part is looked for in: a part far larger than this is not found. */
const WINDOW_CHARS = 16 * 1024 * 1024;

/**
 * The text part `partId` of an OpenCode session export (`opencode export`, as
 * the host keeps it: src/agent/session-store.ts), read as it streams: an
 * export may be hundreds of megabytes (pramana#231's is 320 MB), so it is never
 * held or parsed whole. Its parts are objects `{"id": "prt_…", "messageID": …,
 * "sessionID": …, "type": "text", "text": …, "time": {…}}`, their keys in any
 * order: the object holding the matching id is found around it and parsed alone.
 * Undefined when the export has no such text part.
 */
export async function sessionTextPart(source: AsyncIterable<Buffer>, partId: string): Promise<SessionTextPart | undefined> {
  if (!/^prt_[A-Za-z0-9]+$/.test(partId)) throw new Error(`not an OpenCode part id: ${partId}`);
  const named = new RegExp(`"id"\\s*:\\s*"${partId}"`);
  const decoder = new StringDecoder('utf8');
  const chunks = source[Symbol.asyncIterator]();
  const nextChunk = async () => { const { value, done } = await chunks.next(); return done ? undefined : value; };
  // What was read, as decoded pieces never joined while searching: searching
  // a string built by appending flattens it, every chunk (a 1 GB export took
  // minutes). Only the new piece and the end of the last one are searched.
  const pieces: string[] = [];
  let held = 0;
  let tail = '';
  const overlap = partId.length + 64;
  for (let chunk = await nextChunk(); chunk !== undefined; chunk = await nextChunk()) {
    const piece = decoder.write(chunk);
    const found = named.exec(tail + piece)?.index ?? -1;
    if (found >= 0) {
      let window = pieces.join('') + piece;
      // The id's place in what is held: the searched text began `tail.length` before this piece.
      const at = window.length - piece.length - tail.length + found;
      // The object the id is a key of: its start before the id, its end after it (read on to it).
      const begin = enclosingObject(window, at);
      if (begin < 0) return undefined;
      window = window.slice(begin);
      let end = objectEnd(window, 0);
      while (end < 0) {
        const next = await nextChunk();
        if (next === undefined) return undefined;
        window += decoder.write(next);
        end = objectEnd(window, 0);
      }
      const part = parsed(window.slice(0, end + 1));
      if (part?.id === partId && part.type === 'text' && typeof part.text === 'string')
        return { id: partId, text: part.text, ...(typeof part.messageID === 'string' ? { messageID: part.messageID } : {}),
          ...(typeof part.time?.start === 'number' ? { start: part.time.start } : {}), ...(typeof part.time?.end === 'number' ? { end: part.time.end } : {}) };
      return undefined;
    }
    pieces.push(piece);
    held += piece.length;
    while (held - pieces[0]!.length > WINDOW_CHARS) held -= pieces.shift()!.length;
    tail = (tail + piece).slice(-overlap);
  }
  return undefined;
}

/** The index of the `{` opening the object whose key starts at `at` (a `"`
 * outside any string), or -1 if it is not in `text`. Read backwards: a `"`
 * is a string's edge unless an odd number of backslashes precedes it. */
function enclosingObject(text: string, at: number): number {
  let depth = 0;
  let inString = false;
  for (let i = at - 1; i >= 0; i--) {
    const c = text[i];
    if (c === '"') {
      let slashes = 0;
      while (i - 1 - slashes >= 0 && text[i - 1 - slashes] === '\\') slashes++;
      if (slashes % 2 === 0) inString = !inString;
    } else if (inString) continue;
    else if (c === '}' || c === ']') depth++;
    else if (c === '{' || c === '[') {
      if (depth === 0) return c === '{' ? i : -1;
      depth--;
    }
  }
  return -1;
}

/** The index of the `}` closing the object that opens at `begin`, or -1 if it is not in `text` yet. */
function objectEnd(text: string, begin: number): number {
  let depth = 0;
  let inString = false;
  for (let i = begin; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}

function parsed(json: string): { id?: unknown; type?: unknown; text?: unknown; messageID?: unknown; time?: { start?: unknown; end?: unknown } } | undefined {
  try { return JSON.parse(json); } catch { return undefined; }
}
