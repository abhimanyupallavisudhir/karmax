import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  legacySessionFile, openStoredSession, readStoredSession, saveSession, saveSessionContent, SessionExportInvalid, SessionTooLarge,
  storedSession, storedSessionDigest,
} from '../src/agent/session-store.js';
import { currentSessionPoint } from '../src/agent/fork-at.js';
import { SecretScrubber } from '../src/agent/activity.js';

// The host's copies of ACP sessions (src/agent/session-store.ts; pramana#231,
// whose 274 MB OpenCode session could no longer be saved): streamed, checked,
// switched in one rename, and never read whole by a turn's start or end.

const SESSION = 'ses_dba804744ffe1JYHRIVKuld82Z';
const MiB = 1024 * 1024;
let home = '';
const saved = { ...process.env };

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-session-store-'));
  process.env.KARMAX_HOME = home;
});
afterAll(() => {
  process.env = { ...saved };
  fs.rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  fs.rmSync(path.join(home, 'agent-sessions'), { recursive: true, force: true });
  delete process.env.KARMAX_SESSION_LIMIT_BYTES;
});

const dir = () => path.join(home, 'agent-sessions', 'opencode');
const exportOf = (session: string, messages: number, text = 'hello') => Buffer.from(JSON.stringify({
  info: { id: session, title: 'A session' },
  messages: Array.from({ length: messages }, (_, i) => ({
    info: { id: `msg_${String(i).padStart(4, '0')}`, role: i % 2 ? 'assistant' : 'user', sessionID: session },
    parts: [{ id: `prt_${i}`, type: 'text', text }],
  })),
}, null, 2));
const gz = (content: Buffer) => (async function* () { yield zlib.gzipSync(content); })();
const sha = (content: Buffer) => crypto.createHash('sha256').update(content).digest('hex');
async function plain(stored: NonNullable<ReturnType<typeof storedSession>>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of openStoredSession(stored)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** A save or a legacy hash of a ~300 MB session, measured in a process of its own
 * (helpers/session-memory-probe.ts): there a full collection before each sample
 * is cheap, so the figure is memory still held. In this process, which CI
 * shares with every other file, forced collections were slow enough to time
 * the shard out, and uncollected garbage counted as held. */
function probe(mode: 'save' | 'legacy', bytes: number): Promise<{ growth: number; sha256: string; bytes: number; lastPoint?: string;
  made: { sha256: string; bytes: number } }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--expose-gc', '--import', 'tsx', path.join(import.meta.dirname, 'helpers', 'session-memory-probe.ts'),
      mode, SESSION, String(bytes)], { env: { ...process.env, KARMAX_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`the memory probe exited ${code}: ${stderr.slice(-2000)}`));
      try { resolve(JSON.parse(stdout.trim().split('\n').pop()!)); } catch (error) { reject(error); }
    });
  });
}

describe('a session copy', () => {
  it('is saved as an object named by its sha256 and a meta naming it, and read back exactly', async () => {
    const content = exportOf(SESSION, 4);
    const stored = await saveSession('opencode', SESSION, gz(content), { compressed: true, expect: { sha256: sha(content), bytes: content.length } });
    expect(fs.readdirSync(dir()).sort()).toEqual([`${SESSION}.${sha(content)}.json.gz`, `${SESSION}.meta.json`]);
    expect(stored).toMatchObject({ sha256: sha(content), bytes: content.length, gzip: true, lastPoint: 'msg_0003',
      tail: ['msg_0000', 'msg_0001', 'msg_0002', 'msg_0003'] });
    expect(storedSession('opencode', SESSION)).toEqual(stored);
    expect(await plain(stored)).toEqual(content);
    expect(await storedSessionDigest(stored)).toBe(sha(content));

    // The next save replaces it, and leaves only itself.
    const next = exportOf(SESSION, 6);
    await saveSessionContent('opencode', SESSION, next);
    expect(fs.readdirSync(dir()).sort()).toEqual([`${SESSION}.${sha(next)}.json.gz`, `${SESSION}.meta.json`]);
    expect(await plain(storedSession('opencode', SESSION)!)).toEqual(next);
  });

  it('is never replaced by an export that is not this session, not JSON, not what the sandbox made, or over the limit', async () => {
    const good = exportOf(SESSION, 2);
    await saveSessionContent('opencode', SESSION, good);
    const before = fs.readdirSync(dir()).sort();
    const refused = async (content: Buffer, opts: { expect?: { sha256: string; bytes: number } } = {}) =>
      saveSession('opencode', SESSION, gz(content), { compressed: true, ...opts }).then(() => 'saved', (error) => error);
    expect(await refused(exportOf('ses_another', 2))).toBeInstanceOf(SessionExportInvalid);
    expect(await refused(Buffer.from(JSON.stringify({ info: { id: SESSION }, messages: {} })))).toBeInstanceOf(SessionExportInvalid);
    expect(await refused(good.subarray(0, good.length - 3))).toBeInstanceOf(SessionExportInvalid);
    expect(await refused(Buffer.concat([good, Buffer.from('{}')]))).toBeInstanceOf(SessionExportInvalid);
    expect(await refused(exportOf(SESSION, 3), { expect: { sha256: sha(good), bytes: good.length } })).toBeInstanceOf(SessionExportInvalid);
    const notGzip = await saveSession('opencode', SESSION, (async function* () { yield good; })(), { compressed: true }).catch((error) => error);
    expect(notGzip).toBeInstanceOf(SessionExportInvalid);
    process.env.KARMAX_SESSION_LIMIT_BYTES = String(good.length + 10);
    const over = await refused(exportOf(SESSION, 40));
    expect(over).toBeInstanceOf(SessionTooLarge);
    expect(over.message).toMatch(/^the session is \d+ KB, over the 1 KB limit$/);
    // Nothing of them is left, and the copy is the one before.
    expect(fs.readdirSync(dir()).sort()).toEqual(before);
    expect(await plain(storedSession('opencode', SESSION)!)).toEqual(good);
  });

  it('survives a crash between any two steps of a save: the old copy or the new, never a mix', async () => {
    const old = exportOf(SESSION, 2);
    const next = exportOf(SESSION, 3);
    await saveSessionContent('opencode', SESSION, old);
    const meta = path.join(dir(), `${SESSION}.meta.json`);
    const oldMeta = fs.readFileSync(meta);
    const oldObject = fs.readFileSync(path.join(dir(), `${SESSION}.${sha(old)}.json.gz`));
    await saveSessionContent('opencode', SESSION, next);
    const newMeta = fs.readFileSync(meta);
    const object = (content: Buffer) => path.join(dir(), `${SESSION}.${sha(content)}.json.gz`);

    // 1. Crashed after the new object, before its meta: the old pair holds.
    fs.writeFileSync(object(old), oldObject);
    fs.writeFileSync(meta, oldMeta);
    expect(await plain(storedSession('opencode', SESSION)!)).toEqual(old);
    // 2. Crashed after the meta, before deleting the old object: the new pair holds.
    fs.writeFileSync(meta, newMeta);
    expect(await plain(storedSession('opencode', SESSION)!)).toEqual(next);
    // The next save sweeps what a crash left.
    fs.writeFileSync(path.join(dir(), `${SESSION}.0123.karmax-tmp`), 'partial');
    fs.utimesSync(path.join(dir(), `${SESSION}.0123.karmax-tmp`), new Date(0), new Date(0));
    await saveSessionContent('opencode', SESSION, next);
    expect(fs.readdirSync(dir()).sort()).toEqual([`${SESSION}.${sha(next)}.json.gz`, `${SESSION}.meta.json`]);
    // 3. A meta whose object is gone, or not its size: no copy at all, never another's bytes.
    fs.appendFileSync(object(next), 'x');
    expect(storedSession('opencode', SESSION)).toBeUndefined();
    fs.rmSync(object(next));
    expect(storedSession('opencode', SESSION)).toBeUndefined();
    // 4. Its size, other bytes: reading it fails, never yields another session.
    const nextObject = zlib.gzipSync(next);
    fs.writeFileSync(object(old), nextObject);
    fs.writeFileSync(meta, JSON.stringify({ ...JSON.parse(oldMeta.toString()), gzBytes: nextObject.length }));
    await expect(plain(storedSession('opencode', SESSION)!)).rejects.toThrow(/damaged/);
  });

  it('from before this format (`<id>.json`) is still read, by streaming, and replaced at its next save', async () => {
    const old = exportOf(SESSION, 2);
    fs.mkdirSync(dir(), { recursive: true });
    fs.writeFileSync(legacySessionFile('opencode', SESSION), old);
    const stored = storedSession('opencode', SESSION)!;
    expect(stored).toMatchObject({ gzip: false, bytes: old.length });
    expect(stored.sha256).toBeUndefined();
    expect(await storedSessionDigest(stored)).toBe(sha(old));
    expect(await readStoredSession(stored, 1024 * 1024)).toEqual(old);
    await saveSessionContent('opencode', SESSION, exportOf(SESSION, 3));
    expect(fs.existsSync(legacySessionFile('opencode', SESSION))).toBe(false);
  });

  it('of a file-session harness is checked path by path', async () => {
    const files = (paths: Record<string, string>, session = 'abc') =>
      Buffer.from(JSON.stringify({ format: 'karmax-acp-session-files/1', session, files: paths }));
    await expect(saveSessionContent('kimi', 'abc', files({ 'sessions/wd_home/abc/context.jsonl': 'eA==' }))).resolves.toMatchObject({ gzip: true });
    await expect(saveSessionContent('kimi', 'abc', files({ 'sessions/wd_home/abc/../../x': 'eA==' }))).rejects.toThrow(/not a file of this session/);
    await expect(saveSessionContent('kimi', 'abc', files({ 'sessions/wd_home/other/x': 'eA==' }))).rejects.toThrow(/not a file of this session/);
    await expect(saveSessionContent('kimi', 'abc', files({ 'sessions/wd_home/abc/x': 1 as unknown as string }))).rejects.toThrow(/not a file/);
    await expect(saveSessionContent('kimi', 'abc', files({}, 'abc'))).rejects.toThrow(/no files/);
    await expect(saveSessionContent('kimi', 'abc', files({ 'sessions/wd_home/abc/x': 'eA==' }, 'other'))).rejects.toThrow(/another session/);
  });
});

describe('a session of pramana#231\'s size (~300 MB)', () => {
  const BYTES = 300 * MiB;
  // What the shared worker may hold at once for it: a few stream buffers, never the session.
  const BOUND = 64 * MiB;

  it('is saved, from a gzip stream, with memory bounded far below its size; turn start and turn end never read it', async () => {
    const measured = await probe('save', BYTES);
    expect(measured.bytes).toBe(measured.made.bytes);
    expect(measured.bytes).toBeGreaterThan(BYTES);
    expect(measured.sha256).toBe(measured.made.sha256);
    expect(measured.lastPoint).toMatch(/^msg_\d{6}$/);
    expect(measured.growth).toBeLessThan(BOUND);
    const stored = storedSession('opencode', SESSION)!;
    expect(stored).toMatchObject({ sha256: measured.sha256, bytes: measured.bytes, lastPoint: measured.lastPoint });

    // What a turn's start (its digest against the sandbox's) and end (where
    // it ended, for a fork) read: the meta and a stat, never the object.
    const object = stored.file;
    const opened: string[] = [];
    const watch = (name: 'readFileSync' | 'createReadStream' | 'openSync') => {
      const original = fs[name].bind(fs) as (...args: any[]) => any;
      return vi.spyOn(fs, name).mockImplementation(((...args: any[]) => { opened.push(String(args[0])); return original(...args); }) as any);
    };
    const spies = [watch('readFileSync'), watch('createReadStream'), watch('openSync'),
      vi.spyOn(fs.promises, 'readFile'), vi.spyOn(JSON, 'parse')];
    try {
      const atStart = storedSession('opencode', SESSION)!;
      expect(await storedSessionDigest(atStart)).toBe(stored.sha256);
      expect(currentSessionPoint('opencode', SESSION, undefined, stored.lastPoint!)).toBe(stored.lastPoint);
      expect(currentSessionPoint('opencode', SESSION, undefined, 'msg_not_in_it')).toBeUndefined();
    } finally { for (const spy of spies) spy.mockRestore(); }
    expect(opened.filter((file) => file === object)).toEqual([]);
    expect((spies[4]!.mock.calls as unknown[][]).every(([text]) => String(text).length < 1024 * 1024)).toBe(true);
  }, 300_000);

  it('from before this format is compared by streaming its hash: never parsed, never held', async () => {
    const measured = await probe('legacy', BYTES);
    expect(measured.sha256).toBe(measured.made.sha256);
    expect(measured.growth).toBeLessThan(BOUND);
    // In this process: hashing it parses nothing of its size, and where a turn
    // ended is not asked of it (that would read it whole).
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(await storedSessionDigest(storedSession('opencode', SESSION)!)).toBe(measured.sha256);
      expect(currentSessionPoint('opencode', SESSION, undefined, 'msg_000001')).toBeUndefined();
    } finally { parse.mockRestore(); }
    expect((parse.mock.calls as unknown[][]).every(([text]) => String(text).length < 1024 * 1024)).toBe(true);
  }, 300_000);
});

describe('a download of a session', () => {
  it('is masked as it streams, a value split between chunks included', async () => {
    const scrubber = new SecretScrubber();
    scrubber.add('sk-live-0123456789abcdef');
    const text = `{"a":"sk-live-0123456789abcdef","b":"x sk-live-0123456789abcdef y"}`;
    const chunks = (async function* () { for (const piece of text.match(/.{1,5}/g)!) yield Buffer.from(piece); })();
    const out: Buffer[] = [];
    for await (const chunk of scrubber.maskStream(chunks)) out.push(chunk);
    expect(Buffer.concat(out).toString()).toBe(scrubber.mask(Buffer.from(text)).toString());
    expect(Buffer.concat(out).toString()).not.toContain('sk-live');
  });
});
