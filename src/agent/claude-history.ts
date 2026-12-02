import fs from 'node:fs';
import path from 'node:path';
import { constants as bufferConstants } from 'node:buffer';
import { claudeCwdSlug, findProviderSession } from './fork.js';
import crypto from 'node:crypto';
import { atomicPrivateWrite } from './codex-history-files.js';
import { missingPoint, startsClaudePrompt } from './session-cut.js';
import { isRemoteAgentWorld, remoteAgentHomeRelative } from './remote-process.js';
import { worldWorkingDirectory, type World } from '../world/types.js';

/** A transcript to scan: its size when opened, and its bytes from an offset. */
interface Transcript { size: number; read(start: number): AsyncIterable<Buffer> }

const TOOL_USE = Buffer.from('"tool_use"');
const NEWLINE = 0x0a;

/** Older panagent exports could put Codex free-form arguments in tool_use.input.
 * Recover into a fresh native session: never rewrite a source another task forks.
 * Prefer the live world's history, which may have advanced beyond the host copy.
 *
 * A transcript is read a line at a time and never decoded whole: one can outgrow
 * the longest string V8 makes (0x1fffffe8 characters, ~512 MiB; tavya-error
 * 41e73baa5a24ad6f). Only Claude Code appends to a session, and it writes valid
 * inputs, so how far a session was found clean is remembered and a later turn
 * scans only what was appended since. */
export async function recoverClaudeToolInputs(opts: {
  session: string; configHome: string; world: World;
}): Promise<string | undefined> {
  if (!/^[a-zA-Z0-9_-]{8,160}$/.test(opts.session)) return;
  const cwd = worldWorkingDirectory(opts.world.handle);
  const transcript = await openTranscript(opts, path.posix.join('projects', claudeCwdSlug(cwd), `${opts.session}.jsonl`));
  if (!transcript) return;
  const marker = path.join(opts.configHome, '.karmax-history-checked', `${opts.session}.json`);
  const from = checkedThrough(marker, transcript.size);
  const scan = await firstRepair(transcript, from);
  if (scan.clean) {
    if (scan.checked > from) atomicPrivateWrite(marker, Buffer.from(JSON.stringify({ bytes: scan.checked })));
    return;
  }
  const repaired = crypto.randomUUID();
  await writeRepairedCopy(transcript, opts.session, repaired,
    path.join(opts.configHome, 'projects', claudeCwdSlug(cwd), `${repaired}.jsonl`));
  return repaired;
}

async function openTranscript(opts: { session: string; configHome: string; world: World },
  relative: string): Promise<Transcript | undefined> {
  const { world } = opts;
  if (isRemoteAgentWorld(world)) {
    const remoteFile = path.posix.join(remoteAgentHomeRelative('claude', opts.configHome), relative);
    // Missing remote history is normal before the first seed. Other read errors
    // must not silently replace a newer remote history with an older host copy.
    const exists = await world.exec('test', ['-f', path.posix.join(world.handle.root, remoteFile)]);
    if (exists.code === 0) {
      if (world.readFileStream && world.fileSize) {
        const size = await world.fileSize(remoteFile);
        return { size, read: (start) => start >= size ? empty() : world.readFileStream!(remoteFile, { start, end: size - 1 }) };
      }
      const data = await world.readFileBuffer(remoteFile);
      return { size: data.length, read: async function* (start) { if (start < data.length) yield data.subarray(start); } };
    }
    if (exists.code !== 1) throw new Error('Could not inspect remote Claude history');
  }
  const exact = path.join(opts.configHome, relative);
  const file = fs.existsSync(exact) ? exact : findProviderSession({
    provider: 'claude', session: opts.session, srcHome: opts.configHome,
  });
  if (!file) return;
  const size = fs.statSync(file).size;
  return { size, read: (start) => start >= size ? empty() : fs.createReadStream(file, { start, end: size - 1 }) };
}

async function* empty(): AsyncGenerator<Buffer> { /* nothing past the end */ }

/** The transcript's lines as bytes, each with the offset just past it and
 * whether a newline ended it (a final line being written has none). */
async function* lines(chunks: AsyncIterable<Buffer>, offset: number)
  : AsyncGenerator<{ line: Buffer; end: number; complete: boolean }> {
  let pending: Buffer[] = [];
  let end = offset;
  for await (const raw of chunks) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    let start = 0;
    for (let at = chunk.indexOf(NEWLINE); at >= 0; at = chunk.indexOf(NEWLINE, start)) {
      pending.push(chunk.subarray(start, at));
      end += at + 1 - start;
      yield { line: pending.length === 1 ? pending[0]! : Buffer.concat(pending), end, complete: true };
      pending = [];
      start = at + 1;
    }
    if (start < chunk.length) {
      pending.push(chunk.subarray(start));
      end += chunk.length - start;
    }
  }
  if (pending.length) yield { line: Buffer.concat(pending), end, complete: false };
}

/** A line's record, when it is JSON that fits in a string. A line too large to
 * decode, truncated or provider-owned is left as it is, to the SDK. UTF-8 never
 * takes fewer bytes than UTF-16 code units, so its byte length bounds its string. */
function parsed(line: Buffer): any {
  if (line.length > bufferConstants.MAX_STRING_LENGTH) return undefined;
  try { return JSON.parse(line.toString('utf8')); } catch { return undefined; }
}

/** Give every tool_use an object input, in place; whether any changed. */
function repairToolInputs(record: any): boolean {
  let changed = false;
  const content = record?.message?.content;
  if (Array.isArray(content)) for (const block of content) {
    if (block?.type === 'tool_use'
      && (!block.input || typeof block.input !== 'object' || Array.isArray(block.input))) {
      block.input = block.input === undefined ? {} : { input: block.input };
      changed = true;
    }
  }
  return changed;
}

/** Where a remembered clean scan ends, when this copy still holds it: as long
 * as the copy, and a line ends there. Otherwise the scan starts over. */
function checkedThrough(marker: string, size: number): number {
  try {
    const bytes = JSON.parse(fs.readFileSync(marker, 'utf8'))?.bytes;
    return Number.isSafeInteger(bytes) && bytes > 0 && bytes <= size ? bytes : 0;
  } catch { return 0; }
}

/** Scan from `from` (a line boundary, or 0) for the first tool input to repair.
 * Clean, `checked` is the end of the last complete line. Only lines naming a
 * tool use are decoded at all. */
async function firstRepair(transcript: Transcript, from: number): Promise<{ clean: boolean; checked: number }> {
  // Start one byte early: the byte before a remembered offset must be a newline,
  // read as an empty first line, or this is not the copy that was scanned.
  const start = from > 0 ? from - 1 : 0;
  let checked = start;
  let boundary = from > 0;
  for await (const { line, end, complete } of lines(transcript.read(start), start)) {
    if (boundary) {
      if (line.length) return firstRepair(transcript, 0);
      boundary = false;
      checked = end;
      continue;
    }
    if (line.includes(TOOL_USE) && repairToolInputs(parsed(line))) return { clean: false, checked };
    if (complete) checked = end;
  }
  return { clean: true, checked };
}

/** The repaired copy, written a line at a time to a private file put in place
 * whole. Keep native UUID chains, signed reasoning, tool results and metadata:
 * only the session identity and invalid inputs differ in this recovery copy. */
async function writeRepairedCopy(transcript: Transcript, session: string, repaired: string, file: string): Promise<void> {
  await writeCopy(transcript.read(0), session, repaired, file, repairToolInputs);
}

/** Copy the transcript through the end of the turn `through` names (exactly
 * there, with `exact`) as session `next`, whatever its size (session-cut.ts).
 * Nothing past that is copied. */
export async function cutClaudeTranscript(source: string, file: string,
  opts: { session: string; next: string; through: string; exact?: boolean }): Promise<void> {
  const named = Buffer.from(opts.through);
  let through = 0;
  for await (const { line, end } of lines(fs.createReadStream(source), 0)) {
    if (!through) {
      if (line.includes(named) && parsed(line)?.uuid === opts.through) through = end;
      if (through && opts.exact) break;
      continue;
    }
    const record = parsed(line);
    if (startsClaudePrompt(record)) break;
    if (record?.uuid && !record.isSidechain) through = end;
  }
  if (!through) throw missingPoint(opts.through);
  await writeCopy(fs.createReadStream(source, { end: through - 1 }), opts.session, opts.next, file);
}

async function writeCopy(content: AsyncIterable<Buffer>, session: string, next: string, file: string,
  change?: (record: any) => unknown): Promise<void> {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${crypto.randomBytes(8).toString('hex')}.karmax-tmp`;
  const handle = await fs.promises.open(temporary, 'wx', 0o600);
  try {
    try {
      for await (const { line, complete } of lines(content, 0)) {
        let out = line;
        const record = parsed(line);
        if (record && typeof record === 'object') {
          change?.(record);
          if (record.sessionId === session) record.sessionId = next;
          out = Buffer.from(JSON.stringify(record));
        }
        await handle.write(out);
        if (complete) await handle.write(Buffer.from('\n'));
      }
      await handle.sync();
    } finally { await handle.close(); }
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}
