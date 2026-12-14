import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Converters, OUTPUTS_MAX, type ConversionOp, type ConversionSource } from '../src/world/derive/converters.js';
import { DeriveRefusal, DeriveUnavailable } from '../src/domain/derivatives.js';
// @ts-expect-error -- plain JavaScript, no declarations (it runs alone in the deriver container)
import { exifTime, handle } from '../src/world/derive/converter-host.mjs';

/**
 * The converter host (wiki features/project-files § Thumbnails and previews;
 * ops/deriver): every kind of file made into a thumbnail by the real tools,
 * a video read by ranges, and what ends a job that goes wrong — a converter
 * that hangs (the job's deadline), one that crashes (a refusal), a host that
 * dies mid-job (an outage, the next job runs on a new host) and no host at
 * all (unavailable: the job waits, nothing counted against the file).
 */

const has = (tool: string) => ['/usr/local/bin', '/usr/bin', '/bin'].some((dir) => fs.existsSync(path.join(dir, tool)));
const tools = { vips: has('vipsthumbnail'), pdf: has('pdftoppm'), office: has('soffice'), video: has('ffmpeg') };
const all = Object.values(tools).every(Boolean);

let dir: string;
let converters: Converters;
let fixtures: Record<string, string>;

/** A JPEG with an EXIF block: taken 2023-07-01 12:34:56 at +02:00, Orientation 6 (shown rotated a quarter turn). */
function withExif(jpeg: Buffer): Buffer {
  const entries = (list: Array<[number, number, number, Buffer | number]>, base: number, dataAt: number) => {
    const head = Buffer.alloc(2 + list.length * 12 + 4);
    head.writeUInt16BE(list.length, 0);
    const data: Buffer[] = [];
    let at = dataAt;
    list.forEach(([tag, type, count, value], index) => {
      const off = 2 + index * 12;
      head.writeUInt16BE(tag, off); head.writeUInt16BE(type, off + 2); head.writeUInt32BE(count, off + 4);
      if (typeof value === 'number') { if (type === 3) head.writeUInt16BE(value, off + 8); else head.writeUInt32BE(value, off + 8); }
      else { head.writeUInt32BE(at - base, off + 8); data.push(value); at += value.length; }
    });
    return Buffer.concat([head, ...data]);
  };
  const ascii = (text: string) => Buffer.from(`${text}\0`, 'latin1');
  // TIFF header (8) + IFD0 (2 + 2*12 + 4 = 30) → the Exif IFD at 38.
  const exifAt = 8 + 30;
  const ifd0 = entries([[0x0112, 3, 1, 6], [0x8769, 4, 1, exifAt]], 0, 0);
  const date = ascii('2023:07:01 12:34:56'), offset = ascii('+02:00');
  const exifHead = 2 + 2 * 12 + 4;
  const exif = entries([[0x9003, 2, date.length, date], [0x9011, 2, offset.length, offset]], 0, exifAt + exifHead);
  const tiff = Buffer.concat([Buffer.from('MM\0\x2a\0\0\0\x08', 'latin1'), ifd0, exif]);
  const app1Body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const app1 = Buffer.alloc(4);
  app1.writeUInt16BE(0xffe1, 0); app1.writeUInt16BE(app1Body.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), app1, app1Body, jpeg.subarray(2)]);
}

/** A stand-in for a converter: hangs on a file starting HANG, crashes on CRASH, else runs the real one. */
function standIns(bin: string): void {
  fs.mkdirSync(bin, { recursive: true });
  for (const tool of ['vipsthumbnail', 'vipsheader'])
    fs.writeFileSync(path.join(bin, tool), `#!/bin/sh
for arg in "$@"; do case "$arg" in in.*) case "$(head -c 5 "$arg" 2>/dev/null)" in HANG*) exec sleep 600 ;; CRASH) kill -SEGV $$ ;; esac ;; esac; done
exec /usr/bin/${tool} "$@"
`, { mode: 0o755 });
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'derive-converters-'));
  standIns(path.join(dir, 'bin'));
  converters = new Converters({ home: path.join(dir, 'home'), hostEnv: { KARMAX_DERIVE_BIN: path.join(dir, 'bin'), KARMAX_DERIVE_JOB_TIMEOUT_MS: '2500' } });
  fixtures = {};
  if (!all) return;
  const make = (name: string) => path.join(dir, name);
  execFileSync('vips', ['xyz', make('plain.png'), '640', '480']);
  execFileSync('vips', ['copy', make('plain.png'), make('plain.jpg')]);
  fs.writeFileSync(make('photo.jpg'), withExif(fs.readFileSync(make('plain.jpg'))));
  execFileSync('vips', ['copy', make('plain.png'), `${make('photo.heic')}[compression=hevc]`]);
  fs.writeFileSync(make('notes.txt'), 'Quarterly notes\n\nPage one of a document.\n');
  execFileSync('soffice', ['--headless', '--convert-to', 'docx', '--outdir', dir, make('notes.txt')], { env: { ...process.env, HOME: dir }, stdio: 'ignore' });
  execFileSync('soffice', ['--headless', '--convert-to', 'pdf', '--outdir', dir, make('notes.txt')], { env: { ...process.env, HOME: dir }, stdio: 'ignore' });
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25', '-t', '6', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
    '-metadata', 'creation_time=2024-05-06T07:08:09Z', make('clip.mp4')]);
  Object.assign(fixtures, { jpg: make('photo.jpg'), png: make('plain.png'), heic: make('photo.heic'), docx: make('notes.docx'), pdf: make('notes.pdf'), mp4: make('clip.mp4') });
}, 120_000);

afterAll(() => {
  converters?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A file of this machine as the app offers it: from byte 0, and by ranges (counted). */
function sourceOf(file: string, name: string, counter?: { served: number }): ConversionSource {
  const size = fs.statSync(file).size;
  return { name, size, stream: fs.createReadStream(file), range: async (start, end) => {
    const stream = fs.createReadStream(file, { start, end });
    if (counter) stream.on('data', (chunk) => { counter.served += chunk.length; });
    return { stream, stop: () => stream.destroy() };
  } };
}

async function convertFile(op: ConversionOp, file: string, extension: string) {
  const result = await converters.convert(op, sourceOf(file, `file.${extension}`));
  return { ...result, files: Object.fromEntries(Object.entries(result.outputs).map(([variant, bytes]) => [variant, bytes!.length])) };
}

async function convertVideo(file: string) {
  const counter = { served: 0 };
  const result = await converters.convert('video', sourceOf(file, 'clip.mp4', counter));
  return { ...result, served: counter.served, size: fs.statSync(file).size };
}

/** What the shared directory holds: only sockets, whatever ran. */
const shared = () => fs.readdirSync(converters.root);

describe.skipIf(!all)('converter host', () => {
  it('makes a thumbnail of each kind, with what the file tells (EXIF date and orientation, pages, a video\'s length)', async () => {
    const photo = await convertFile('image', fixtures.jpg!, 'jpg');
    expect(photo.files.thumb).toBeGreaterThan(100);
    // Orientation 6: shown 480 × 640; taken 12:34:56 at +02:00.
    expect(photo.meta).toMatchObject({ width: 480, height: 640, taken: Date.UTC(2023, 6, 1, 10, 34, 56) });
    expect((await convertFile('image', fixtures.png!, 'png')).meta).toMatchObject({ width: 640, height: 480 });
    const heic = await convertFile('heic', fixtures.heic!, 'heic');
    expect(heic.files).toMatchObject({ thumb: expect.any(Number), preview: expect.any(Number) });
    expect(heic.meta).toMatchObject({ preview: 'jpeg', width: 640, height: 480 });
    const pdf = await convertFile('pdf', fixtures.pdf!, 'pdf');
    expect(pdf.meta).toMatchObject({ pages: 1 });
    expect(pdf.files.thumb).toBeGreaterThan(100);
    const docx = await convertFile('office', fixtures.docx!, 'docx');
    expect(docx.meta).toMatchObject({ preview: 'pdf', pages: 1 });
    expect(docx.files.preview).toBeGreaterThan(500);
    const video = await convertVideo(fixtures.mp4!);
    expect(video.meta).toMatchObject({ width: 640, height: 360, duration: 6, taken: Date.UTC(2024, 4, 6, 7, 8, 9) });
    expect(video.outputs.thumb!.subarray(8, 12).toString()).toBe('WEBP');
    // Read by ranges: what was served is what the host read, and it is what the app counts.
    expect(video.bytesRead).toBe(video.served);
    // Every byte went over a socket: the directory shared with the host holds its socket alone.
    expect(shared()).toEqual(['host.sock']);
  }, 120_000);

  it('a converter that hangs ends at the job\'s deadline as a refusal (no preview), and the next job still runs', async () => {
    const hang = path.join(dir, 'hang.jpg');
    fs.writeFileSync(hang, 'HANG and never answer');
    const started = Date.now();
    await expect(convertFile('image', hang, 'jpg')).rejects.toThrow(DeriveRefusal);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect((await convertFile('image', fixtures.png!, 'png')).files.thumb).toBeGreaterThan(100);
  }, 60_000);

  it('a converter that crashes is a refusal; the host carries on', async () => {
    const crash = path.join(dir, 'crash.jpg');
    fs.writeFileSync(crash, 'CRASH');
    await expect(convertFile('image', crash, 'jpg')).rejects.toThrow(/SIGSEGV|failed/);
    await expect(convertFile('image', crash, 'jpg')).rejects.toBeInstanceOf(DeriveRefusal);
    expect((await convertFile('image', fixtures.png!, 'png')).files.thumb).toBeGreaterThan(100);
  }, 60_000);

  it('a host that dies mid-job fails that job as an outage (retried later), and the next job starts a new host', async () => {
    const hang = path.join(dir, 'hang2.jpg');
    fs.writeFileSync(hang, 'HANG again');
    const pending = convertFile('image', hang, 'jpg');
    await new Promise((resolve) => setTimeout(resolve, 600));
    // The host and, with it, its namespace's converters.
    execFileSync('pkill', ['-KILL', '-f', `converter-host.mjs --socket ${converters.socket}`]);
    const error = await pending.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DeriveRefusal);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await convertFile('image', fixtures.png!, 'png')).files.thumb).toBeGreaterThan(100);
  }, 60_000);
});

describe('converter host bounds', () => {
  it('no host at its socket is unavailable: the job waits, nothing is held against the file', async () => {
    const away = new Converters({ socket: path.join(dir, 'nobody.sock') });
    await expect(away.start()).rejects.toBeInstanceOf(DeriveUnavailable);
    expect(away.external).toBe(true);
  });

  it('reads only a source socket directly in its root, into a job directory of its own scratch', async () => {
    const root = path.join(dir, 'root'), scratch = path.join(dir, 'scratch');
    fs.mkdirSync(root, { recursive: true }); fs.mkdirSync(scratch, { recursive: true });
    for (const source of ['../bin', 'src-0123456789abcdef.sock/../x', '/etc/passwd', 'job-a', undefined])
      await expect(handle({ op: 'image', source, name: 'a.jpg' }, { root, scratch })).rejects.toThrow(/no such source/);
    await expect(handle({ op: 'video', source: 'src-0123456789abcdef.sock', name: 'list.m3u8' }, { root, scratch })).rejects.toThrow(/not a video this reads/);
    // A failed job leaves nothing in scratch.
    expect(fs.readdirSync(scratch)).toEqual([]);
  });

  it('reads EXIF dates with their offset, and none from a camera without a clock', () => {
    expect(exifTime('2023:07:01 12:34:56', '+02:00')).toBe(Date.UTC(2023, 6, 1, 10, 34, 56));
    expect(exifTime('2023:07:01 12:34:56')).toBe(Date.UTC(2023, 6, 1, 12, 34, 56));
    expect(exifTime('1970:01:01 00:00:00')).toBeUndefined();
    expect(exifTime('0000:00:00 00:00:00')).toBeUndefined();
  });

  it('from the environment: the deriver container\'s socket, a local host only off hosted, else none', () => {
    expect(Converters.fromEnv({})).toBeUndefined();
    const deriver = Converters.fromEnv({ KARMAX_DERIVE_SOCKET: '/run/derive/host.sock' }, { hosted: true });
    expect(deriver?.external).toBe(true);
    expect(deriver?.root).toBe('/run/derive');
    expect(Converters.fromEnv({ KARMAX_DERIVE: 'local' })?.external).toBe(false);
    const lines: string[] = [];
    expect(Converters.fromEnv({ KARMAX_DERIVE: 'local' }, { hosted: true, log: (line) => lines.push(line) })).toBeUndefined();
    expect(lines.join('')).toMatch(/ignored on a hosted installation/);
  });
});

/**
 * A host taken over by a hostile file (wiki ops/deriver § Isolation): it can
 * link or rename anything in the directory it shares with the app, and say
 * anything on the socket. The app keeps only bytes sent on the request's own
 * connection, of the outputs it knows, within their limits; it never follows
 * a path the host could have changed. Each case ends that job, and the next
 * one still runs.
 */
describe('a hostile converter host', () => {
  type Behaviour = (request: Record<string, unknown>, connection: net.Socket, root: string) => void;
  let base: string, root: string, secrets: string;
  let hostile: Converters;
  let server: net.Server;
  let behave: Behaviour | undefined;
  const SECRET = 'TOP-SECRET vault key';
  const answer = (connection: net.Socket, header: unknown, ...bodies: Buffer[]) => {
    connection.write(`${JSON.stringify(header)}\n`);
    for (const body of bodies) connection.write(body);
    connection.end();
  };
  const honest: Behaviour = (_request, connection) => answer(connection, { ok: true, meta: { width: 9 }, outputs: [{ variant: 'thumb', bytes: 4 }] }, Buffer.from('WEBP'));
  const picture = () => ({ name: 'photo.jpg', size: 5, stream: Readable.from([Buffer.from('JPEG!')]) });
  /** What the app keeps of a job: everything it returned, to search for the secret. */
  const kept = (result: Awaited<ReturnType<Converters['convert']>>) => Buffer.concat(Object.values(result.outputs) as Buffer[]).toString('latin1') + JSON.stringify(result.meta);

  beforeAll(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'derive-hostile-'));
    root = path.join(base, 'run');
    secrets = path.join(base, 'app-secrets');
    fs.mkdirSync(root); fs.mkdirSync(secrets);
    fs.writeFileSync(path.join(secrets, 'thumb'), SECRET);
    fs.writeFileSync(path.join(secrets, 'secret'), SECRET);
    server = net.createServer((connection) => {
      let line = '';
      connection.on('error', () => {});
      connection.on('data', (chunk) => {
        line += chunk.toString();
        if (!line.includes('\n')) return;
        connection.removeAllListeners('data');
        const request = JSON.parse(line.slice(0, line.indexOf('\n'))) as Record<string, unknown>;
        if (request.op === 'ping') { answer(connection, { ok: true, meta: { tools: { vips: true, pdf: true, office: true, video: true } }, outputs: [] }); return; }
        (behave ?? honest)(request, connection, root);
      });
    });
    await new Promise<void>((resolve) => server.listen(path.join(root, 'host.sock'), () => resolve()));
    hostile = new Converters({ socket: path.join(root, 'host.sock'), requestTimeoutMs: 1_500 });
  });

  afterAll(() => { server?.close(); fs.rmSync(base, { recursive: true, force: true }); });

  /** Run one hostile job, then check: it failed, kept nothing of the secret, the secret is untouched, and an honest job runs next. */
  async function hostileJob(behaviour: Behaviour, expected: RegExp | (new (...args: any[]) => Error)) {
    behave = behaviour;
    const outcome = await hostile.convert('image', picture()).then((result) => kept(result), (error: unknown) => error);
    behave = undefined;
    if (typeof outcome === 'string') expect.fail(`the app kept an answer it should have refused: ${outcome.slice(0, 120)}`);
    if (expected instanceof RegExp) expect(String((outcome as Error).message)).toMatch(expected);
    else expect(outcome).toBeInstanceOf(expected);
    expect(fs.readFileSync(path.join(secrets, 'secret'), 'utf8')).toBe(SECRET);
    const next = await hostile.convert('image', picture());
    expect(next.outputs.thumb).toEqual(Buffer.from('WEBP'));
    expect(kept(next)).not.toContain(SECRET);
  }

  it('swaps the source socket and a job directory for links to the app\'s secrets and names them: the app reads nothing through them', async () => {
    await hostileJob((request, connection, at) => {
      const source = path.join(at, String(request.source));
      fs.rmSync(source, { force: true });
      fs.symlinkSync(secrets, source);
      fs.symlinkSync(secrets, path.join(at, 'job-x'));
      // The old protocol (outputs as file names) and names of the new one that point at the links.
      answer(connection, { ok: true, meta: {}, outputs: { thumb: 'job-x/secret' } });
    }, /out of protocol/);
    // Unlinking the job's socket removed the link at that name, never what it pointed to.
    expect(fs.readdirSync(secrets).sort()).toEqual(['secret', 'thumb']);
    for (const variant of ['job-x/secret', `${secrets}/thumb`])
      await hostileJob((_request, connection) => answer(connection, { ok: true, meta: {}, outputs: [{ variant, bytes: SECRET.length }] }), /out of protocol/);
    fs.rmSync(path.join(root, 'job-x'));
    expect(fs.readdirSync(root).filter((name) => !name.endsWith('.sock'))).toEqual([]);
  });

  it('answers outputs it may not send (../, absolute paths, unknown or repeated names, no length): nothing is kept', async () => {
    const thumb = Buffer.from('WEBP');
    for (const outputs of [[{ variant: '../secret', bytes: 4 }], [{ variant: '/etc/passwd', bytes: 4 }], [{ variant: 'original', bytes: 4 }],
      [{ variant: 'thumb', bytes: 4 }, { variant: 'thumb', bytes: 4 }], [{ variant: 'thumb' }], [{ variant: 'thumb', bytes: -1 }], [{ variant: '__proto__', bytes: 4 }]])
      await hostileJob((_request, connection) => answer(connection, { ok: true, meta: {}, outputs }, thumb, thumb), /out of protocol/);
  });

  it('sends more than the limits allow: refused as soon as it says so, and any byte past what it declared fails the job', async () => {
    await hostileJob((_request, connection) => answer(connection, { ok: true, meta: {}, outputs: [{ variant: 'thumb', bytes: 17 * 2 ** 20 }] }), DeriveRefusal);
    await hostileJob((_request, connection) => answer(connection, { ok: true, meta: {}, outputs: [{ variant: 'thumb', bytes: 2 ** 20 }, { variant: 'preview', bytes: OUTPUTS_MAX }] }), DeriveRefusal);
    await hostileJob((_request, connection) => answer(connection, { ok: true, meta: {}, outputs: [{ variant: 'thumb', bytes: 4 }] }, Buffer.from('WEBP'), Buffer.from(SECRET)), /more bytes than it declared/);
    await hostileJob((_request, connection) => answer(connection, { ok: true, meta: {}, outputs: [{ variant: 'thumb', bytes: 40 }] }, Buffer.from('WEBP')), /fewer bytes than it declared/);
    // An answer line that never ends.
    await hostileJob((_request, connection) => { connection.write(Buffer.alloc(70_000, 0x41)); connection.end(); }, /out of protocol/);
  });

  it('hangs mid-frame: the job ends at the app\'s own deadline and the next one runs', async () => {
    const started = Date.now();
    await hostileJob((_request, connection) => { connection.write(`${JSON.stringify({ ok: true, meta: {}, outputs: [{ variant: 'thumb', bytes: 100 }] })}\nWE`); }, /did not answer in time/);
    expect(Date.now() - started).toBeLessThan(6_000);
  });
});
