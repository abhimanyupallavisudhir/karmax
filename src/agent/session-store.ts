import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Provider } from '../domain/types.js';
import { karmaxHome } from '../config/paths.js';
import { JsonScanner, type JsonScanVisitor } from '../util/json-scan.js';
import { SESSION_FILES_FORMAT, sessionFiles } from './acp-harnesses.js';

/**
 * The host's copy of an ACP agent's session (OpenCode's `opencode export`, a
 * file-session harness's files as one document): what a sandbox that lacks
 * the session imports, a fork cuts, and a person downloads. Wiki
 * features/remote-acp-agents § Sessions.
 *
 * A session can be hundreds of MB (pramana#231: 274 MB), so nothing here
 * holds one whole: it arrives gzip-compressed as a stream, is written to disk
 * as it comes, and is then read back once through gunzip into its sha256 and
 * a streaming JSON check (`json-scan.ts`) before it counts.
 *
 * On disk, per session, in `$KARMAX_HOME/agent-sessions/<provider>/`:
 * - `<id>.<sha256>.json.gz`, the export, named by the sha256 of its JSON;
 * - `<id>.meta.json`, which names that object (`{ sha256, bytes, gzBytes, … }`).
 * A save writes the new object, then renames a new meta into place (the one
 * step that switches copies), then deletes what it replaced. A crash between
 * the steps leaves the old pair or the new one, never a meta naming another
 * object's bytes; a meta whose object is missing or not its size is no copy
 * at all. A copy from before this format (`<id>.json`, plain) is still read,
 * by streaming, and replaced at the session's next save.
 */

/** The largest session (its JSON, uncompressed) the host keeps. Memory does
 * not bound it, since nothing is held whole; OpenCode does: its own export and
 * import load the whole session in the sandbox. */
export const SESSION_LIMIT_BYTES = 1024 * 1024 * 1024;
export const sessionLimitBytes = () => Number(process.env.KARMAX_SESSION_LIMIT_BYTES) || SESSION_LIMIT_BYTES;
/** What a fork at an earlier point may read whole: its cut parses the session (session-cut.ts). */
export const SESSION_CUT_BYTES = 256 * 1024 * 1024;
/** How many of a session's newest message ids its meta keeps, for "does this copy hold that turn" (fork-at.ts). */
const TAIL_IDS = 2000;

export class SessionTooLarge extends Error {
  constructor(readonly bytes: number, readonly limit: number) {
    super(`the session is ${formatSize(bytes)}, over the ${formatSize(limit)} limit`);
  }
}
export class SessionExportInvalid extends Error {}

export interface StoredSession {
  provider: Provider;
  session: string;
  /** Absent only for a copy from before this format, until it is replaced. */
  sha256?: string;
  /** The JSON's size, uncompressed (a legacy copy: its file's size). */
  bytes: number;
  file: string;
  gzip: boolean;
  savedAt: number;
  /** The id of its last message (OpenCode). */
  lastPoint?: string;
  /** The ids of its newest messages, oldest first (OpenCode). */
  tail?: string[];
}

interface Meta {
  version: 1; session: string; sha256: string; bytes: number; object: string; gzBytes: number; savedAt: number;
  lastPoint?: string; tail?: string[];
}

const validId = (session: string) => /^[A-Za-z0-9_-]{1,128}$/.test(session);
const directory = (provider: Provider) => path.join(karmaxHome(), 'agent-sessions', provider);
const metaFile = (provider: Provider, session: string) => path.join(directory(provider), `${session}.meta.json`);
/** A copy from before this format. */
export const legacySessionFile = (provider: Provider, session: string) => path.join(directory(provider), `${session}.json`);

export function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1).replace(/\.0$/, '')} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function readMeta(provider: Provider, session: string): Meta | undefined {
  try {
    const meta = JSON.parse(fs.readFileSync(metaFile(provider, session), 'utf8')) as Meta;
    return meta?.version === 1 && meta.session === session && /^[0-9a-f]{64}$/.test(meta.sha256)
      && meta.object === `${session}.${meta.sha256}.json.gz` ? meta : undefined;
  } catch { return undefined; }
}

/** The host's copy of a session, from its meta and a stat: never its body. */
export function storedSession(provider: Provider, session: string): StoredSession | undefined {
  if (!validId(session)) return undefined;
  const meta = readMeta(provider, session);
  if (meta) {
    const file = path.join(directory(provider), meta.object);
    let size: number;
    try { size = fs.statSync(file).size; } catch { return undefined; }
    if (size !== meta.gzBytes) return undefined;
    return { provider, session, sha256: meta.sha256, bytes: meta.bytes, file, gzip: true, savedAt: meta.savedAt,
      ...(meta.lastPoint ? { lastPoint: meta.lastPoint } : {}), ...(meta.tail ? { tail: meta.tail } : {}) };
  }
  try {
    const file = legacySessionFile(provider, session);
    const stat = fs.statSync(file);
    return stat.isFile() ? { provider, session, bytes: stat.size, file, gzip: false, savedAt: stat.mtimeMs } : undefined;
  } catch { return undefined; }
}

/** The sha256 of a copy's JSON: its meta's, or (a legacy copy) hashed by streaming. */
export async function storedSessionDigest(stored: StoredSession): Promise<string> {
  if (stored.sha256) return stored.sha256;
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(stored.file), new Writable({ write(chunk, _e, done) { hash.update(chunk); done(); } }));
  return hash.digest('hex');
}

/** A copy's JSON, streamed; a copy whose bytes are not its meta's ends in an error. */
export async function* openStoredSession(stored: StoredSession): AsyncGenerator<Buffer> {
  const source = fs.createReadStream(stored.file);
  const plain = stored.gzip ? source.pipe(zlib.createGunzip()) : source;
  source.on('error', (error) => plain.destroy(error));
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  for await (const chunk of plain as AsyncIterable<Buffer>) { hash.update(chunk); bytes += chunk.length; yield chunk; }
  if (stored.sha256 && (hash.digest('hex') !== stored.sha256 || bytes !== stored.bytes))
    throw new SessionExportInvalid(`the stored copy of session ${stored.session} is damaged`);
}

/** A copy gzip-compressed, streamed (what a sandbox imports). */
export function openStoredSessionCompressed(stored: StoredSession): AsyncIterable<Buffer> {
  if (stored.gzip) return fs.createReadStream(stored.file);
  return fs.createReadStream(stored.file).pipe(zlib.createGzip({ level: 1 }));
}

/** A copy whole, for what must parse it (a fork's cut): at most `maxBytes`. */
export async function readStoredSession(stored: StoredSession, maxBytes: number): Promise<Buffer> {
  if (stored.bytes > maxBytes) throw new SessionTooLarge(stored.bytes, maxBytes);
  const chunks: Buffer[] = [];
  for await (const chunk of openStoredSession(stored)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** Whether `content` (small: tests, a fork's cut) is an export of this session. */
export function validSessionExport(provider: Provider, content: Buffer, session: string): boolean {
  const check = sessionExportCheck(provider, session);
  try {
    const scanner = new JsonScanner(check.visitor);
    scanner.write(content);
    scanner.end();
  } catch { return false; }
  return check.done().ok;
}

/**
 * Keep a session's export: `source` is its JSON, gzip-compressed or not.
 * The new copy counts only once it is whole, is valid JSON, is this session
 * (OpenCode: `info.id`, a `messages` array; a file-session document: its
 * format, session and every path one of that session's), is within the limit
 * and, when `expect` is given, is exactly what the sandbox said it made.
 */
export async function saveSession(provider: Provider, session: string, source: AsyncIterable<Uint8Array>,
  opts: { compressed: boolean; expect?: { sha256: string; bytes: number }; limit?: number }): Promise<StoredSession> {
  if (!validId(session)) throw new SessionExportInvalid('invalid session id');
  const limit = opts.limit ?? sessionLimitBytes();
  const dir = directory(provider);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = path.join(dir, `${session}.${crypto.randomBytes(8).toString('hex')}.karmax-tmp`);
  try {
    // 1. To disk as it arrives. The compressed bytes are bounded too: gzip
    // never makes JSON larger than the limit allows.
    let written = 0;
    const bound = new Transform({ transform(chunk: Buffer, _e, done) {
      written += chunk.length;
      done(written > limit ? new SessionTooLarge(written, limit) : null, chunk);
    } });
    const file = fs.createWriteStream(temporary, { mode: 0o600, flags: 'wx' });
    if (opts.compressed) await pipeline(source, bound, file);
    else await pipeline(source, bound, zlib.createGzip({ level: 1 }), file);
    // 2. Read back once: its JSON's sha256, size and shape.
    const hash = crypto.createHash('sha256');
    const check = sessionExportCheck(provider, session);
    const scanner = new JsonScanner(check.visitor);
    let bytes = 0;
    try {
      await pipeline(fs.createReadStream(temporary), zlib.createGunzip(), new Writable({ write(chunk: Buffer, _e, done) {
        bytes += chunk.length;
        if (bytes > limit) return done(new SessionTooLarge(bytes, limit));
        hash.update(chunk);
        try { scanner.write(chunk); } catch (error) { return done(error as Error); }
        done();
      } }));
      scanner.end();
    } catch (error) {
      if (error instanceof SessionTooLarge) throw error;
      throw new SessionExportInvalid(`the export of session ${session} is not readable: ${error instanceof Error ? error.message : String(error)}`);
    }
    const sha256 = hash.digest('hex');
    if (opts.expect && (opts.expect.sha256 !== sha256 || opts.expect.bytes !== bytes))
      throw new SessionExportInvalid(`the export of session ${session} changed on its way to the host`);
    const result = check.done();
    if (!result.ok) throw new SessionExportInvalid(`the export is not session ${session}${result.reason ? ` (${result.reason})` : ''}`);
    // 3. The object, then the meta that names it (the switch), then what it replaced.
    const object = `${session}.${sha256}.json.gz`;
    const gzBytes = fs.statSync(temporary).size;
    syncFile(temporary);
    fs.renameSync(temporary, path.join(dir, object));
    const savedAt = Date.now();
    const meta: Meta = { version: 1, session, sha256, bytes, object, gzBytes, savedAt,
      ...(result.lastPoint ? { lastPoint: result.lastPoint } : {}), ...(result.tail?.length ? { tail: result.tail } : {}) };
    const metaTemporary = path.join(dir, `${session}.meta.${crypto.randomBytes(8).toString('hex')}.karmax-tmp`);
    fs.writeFileSync(metaTemporary, JSON.stringify(meta), { mode: 0o600, flag: 'wx' });
    syncFile(metaTemporary);
    fs.renameSync(metaTemporary, metaFile(provider, session));
    syncFile(dir);
    sweep(provider, session, object);
    return { provider, session, sha256, bytes, file: path.join(dir, object), gzip: true, savedAt,
      ...(meta.lastPoint ? { lastPoint: meta.lastPoint } : {}), ...(meta.tail ? { tail: meta.tail } : {}) };
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** Keep a small export already in memory (a fork's cut). */
export function saveSessionContent(provider: Provider, session: string, content: Buffer): Promise<StoredSession> {
  return saveSession(provider, session, (async function* () { yield content; })(), { compressed: false });
}

function syncFile(file: string): void {
  let fd: number | undefined;
  try { fd = fs.openSync(file, 'r'); fs.fsyncSync(fd); } catch { /* best effort: a directory on some filesystems */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** What a save replaced or a crashed one left: every other object of the
 * session, its legacy copy, and temporary files older than an hour. */
function sweep(provider: Provider, session: string, keep: string): void {
  const dir = directory(provider);
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  const hourAgo = Date.now() - 60 * 60 * 1000;
  for (const name of names) {
    if (!name.startsWith(`${session}.`) || name === keep || name === `${session}.meta.json`) continue;
    const file = path.join(dir, name);
    if (name.endsWith('.karmax-tmp')) {
      try { if (fs.statSync(file).mtimeMs < hourAgo) fs.rmSync(file, { force: true }); } catch { /* gone */ }
    } else if (name.endsWith('.json.gz') || name === `${session}.json`) fs.rmSync(file, { force: true });
  }
}

/** What a session's export must be, checked while it streams by. */
export function sessionExportCheck(provider: Provider, session: string): {
  visitor: JsonScanVisitor; done(): { ok: boolean; reason?: string; lastPoint?: string; tail?: string[] } } {
  if (provider === 'opencode') {
    let id: string | undefined;
    let messages = false;
    let index = -1, messageId: string | undefined;
    let tail: string[] = [];
    let lastPoint: string | undefined;
    const commit = () => {
      if (index < 0 || !messageId) return;
      tail.push(messageId);
      if (tail.length > TAIL_IDS) tail = tail.slice(-TAIL_IDS);
      lastPoint = messageId;
    };
    return {
      visitor: {
        maxDepth: 4,
        capture: (p) => (p.length === 2 && p[0] === 'info' && p[1] === 'id')
          || (p.length === 4 && p[0] === 'messages' && p[2] === 'info' && p[3] === 'id'),
        value(p, kind, text) {
          if (p.length === 2 && p[0] === 'info' && p[1] === 'id') id = kind === 'string' ? text : undefined;
          else if (p.length === 1 && p[0] === 'messages') {
            // The last `messages` wins, as in JSON.parse.
            messages = kind === 'array';
            commit(); index = -1; messageId = undefined; tail = []; lastPoint = undefined;
          } else if (p.length === 4 && p[0] === 'messages' && typeof p[1] === 'number' && p[2] === 'info' && p[3] === 'id') {
            if (p[1] !== index) { commit(); index = p[1]; messageId = undefined; }
            messageId = kind === 'string' ? text : undefined;
          }
        },
      },
      done() {
        commit(); index = -1;
        if (id !== session) return { ok: false, reason: 'another session' };
        if (!messages) return { ok: false, reason: 'no messages' };
        return { ok: true, ...(lastPoint ? { lastPoint } : {}), tail };
      },
    };
  }
  const spec = sessionFiles(provider, session);
  const pattern = spec ? new RegExp(spec.pattern) : undefined;
  let format: string | undefined, named: string | undefined, files = false, count = 0, bad: string | undefined;
  return {
    visitor: {
      maxDepth: 2,
      capture: (p) => p.length === 1 && (p[0] === 'format' || p[0] === 'session'),
      value(p, kind, text) {
        if (p.length === 1 && p[0] === 'format') format = text;
        else if (p.length === 1 && p[0] === 'session') named = text;
        else if (p.length === 1 && p[0] === 'files') { files = kind === 'object'; count = 0; bad = undefined; }
        else if (p.length === 2 && p[0] === 'files') {
          const relative = p[1];
          count++;
          if (kind !== 'string' || typeof relative !== 'string' || !pattern?.test(relative) || relative.split('/').includes('..'))
            bad ??= typeof relative === 'string' ? relative : 'a path too long';
        }
      },
    },
    done() {
      if (!pattern) return { ok: false, reason: 'not a file-session harness' };
      if (format !== SESSION_FILES_FORMAT || named !== session) return { ok: false, reason: 'another session' };
      if (!files || !count) return { ok: false, reason: 'no files' };
      if (bad) return { ok: false, reason: `not a file of this session: ${bad}` };
      return { ok: true };
    },
  };
}
