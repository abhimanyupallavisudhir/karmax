import { StringDecoder } from 'node:string_decoder';

/** A text part of an OpenCode session export, as it was saved. */
export interface SessionTextPart { id: string; messageID?: string; text: string; start?: number; end?: number }

/** The window a part is looked for in: a part far larger than this is not found. */
const WINDOW_CHARS = 16 * 1024 * 1024;

/**
 * The text part `partId` of an OpenCode session export (`opencode export`, as
 * the host keeps it: src/agent/session-store.ts), read as it streams: an
 * export may be hundreds of megabytes (pramana#231's is 320 MB), so it is never
 * held or parsed whole. Its parts are objects `{"type": "text", "text": …,
 * "time": {…}, "id": "prt_…", …}`; the one whose id matches is parsed alone.
 * Undefined when the export has no such text part.
 */
export async function sessionTextPart(source: AsyncIterable<Buffer>, partId: string): Promise<SessionTextPart | undefined> {
  if (!/^prt_[A-Za-z0-9]+$/.test(partId)) throw new Error(`not an OpenCode part id: ${partId}`);
  const named = new RegExp(`"id"\\s*:\\s*"${partId}"`, 'g');
  const decoder = new StringDecoder('utf8');
  const chunks = source[Symbol.asyncIterator]();
  const nextChunk = async () => { const { value, done } = await chunks.next(); return done ? undefined : value; };
  let window = '';
  for (let chunk = await nextChunk(); chunk !== undefined; chunk = await nextChunk()) {
    // Only what is new is searched, from far enough back to find an id split between chunks.
    named.lastIndex = Math.max(0, window.length - partId.length - 64);
    window += decoder.write(chunk);
    const at = named.exec(window)?.index ?? -1;
    if (at >= 0) {
      // The id may come before the end of the object it names: read on to its end.
      for (const begin of objectStarts(window, at)) {
        let end = objectEnd(window, begin);
        while (end < 0) {
          const next = await nextChunk();
          if (next === undefined) return undefined;
          window += decoder.write(next);
          end = objectEnd(window, begin);
        }
        const part = parsed(window.slice(begin, end + 1));
        if (part?.id === partId && part.type === 'text' && typeof part.text === 'string')
          return { id: partId, text: part.text, ...(typeof part.messageID === 'string' ? { messageID: part.messageID } : {}),
            ...(typeof part.time?.start === 'number' ? { start: part.time.start } : {}), ...(typeof part.time?.end === 'number' ? { end: part.time.end } : {}) };
      }
      return undefined;
    }
    if (window.length > WINDOW_CHARS) window = window.slice(-WINDOW_CHARS / 2);
  }
  return undefined;
}

/** Where a text part's object may begin before `at`, nearest first. */
function* objectStarts(text: string, at: number): Generator<number> {
  const start = /\{\s*"type"\s*:\s*"text"/g;
  const found: number[] = [];
  for (let match = start.exec(text); match && match.index < at; match = start.exec(text)) found.push(match.index);
  yield* found.reverse();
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
