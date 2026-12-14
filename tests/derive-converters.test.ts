import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Converters, type ConversionOp } from '../src/world/derive/converters.js';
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

async function convertFile(op: ConversionOp, file: string, extension: string) {
  const job = await converters.job();
  try {
    fs.copyFileSync(file, path.join(job.dir, `in.${extension}`));
    const result = await converters.convert(op, job, { input: `in.${extension}` });
    return { ...result, files: Object.fromEntries(Object.entries(result.outputs).map(([variant, name]) => [variant, fs.statSync(path.join(job.dir, name)).size])) };
  } finally { job.cleanup(); }
}

async function convertVideo(file: string) {
  const job = await converters.job();
  const bytes = fs.readFileSync(file);
  let served = 0;
  const server = http.createServer((req, res) => {
    const match = /bytes=(\d+)-(\d*)/.exec(String(req.headers.range ?? ''));
    const start = match ? Number(match[1]) : 0, end = match?.[2] ? Math.min(Number(match[2]), bytes.length - 1) : bytes.length - 1;
    res.writeHead(match ? 206 : 200, { 'content-length': end - start + 1, 'accept-ranges': 'bytes', ...(match ? { 'content-range': `bytes ${start}-${end}/${bytes.length}` } : {}) });
    served += end - start + 1;
    res.end(bytes.subarray(start, end + 1));
  });
  await new Promise<void>((resolve) => server.listen(path.join(job.dir, 'source.sock'), () => resolve()));
  try { return { ...(await converters.convert('video', job, { name: 'clip.mp4' })), served, size: bytes.length }; }
  finally { server.close(); job.cleanup(); }
}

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
    expect(video.outputs.thumb).toBe('thumb.webp');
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
    const away = new Converters({ socket: path.join(dir, 'nobody.sock'), root: path.join(dir, 'nowhere') });
    await expect(away.start()).rejects.toBeInstanceOf(DeriveUnavailable);
    expect(away.external).toBe(true);
  });

  it('reaches only a job directory directly under its root', async () => {
    const root = path.join(dir, 'root');
    fs.mkdirSync(path.join(root, 'job-a'), { recursive: true });
    await expect(handle(root, { op: 'image', dir: '../bin', input: 'in.jpg' })).rejects.toThrow(/no such job directory/);
    await expect(handle(root, { op: 'image', dir: 'job-a', input: '../../etc/passwd' })).rejects.toThrow(/no input/);
    await expect(handle(root, { op: 'video', dir: 'job-a', name: 'list.m3u8' })).rejects.toThrow(/not a video this reads/);
  });

  it('reads EXIF dates with their offset, and none from a camera without a clock', () => {
    expect(exifTime('2023:07:01 12:34:56', '+02:00')).toBe(Date.UTC(2023, 6, 1, 10, 34, 56));
    expect(exifTime('2023:07:01 12:34:56')).toBe(Date.UTC(2023, 6, 1, 12, 34, 56));
    expect(exifTime('1970:01:01 00:00:00')).toBeUndefined();
    expect(exifTime('0000:00:00 00:00:00')).toBeUndefined();
  });

  it('from the environment: the deriver container\'s socket, a local host only off hosted, else none', () => {
    expect(Converters.fromEnv({})).toBeUndefined();
    expect(Converters.fromEnv({ KARMAX_DERIVE_SOCKET: '/run/derive/host.sock', KARMAX_DERIVE_DIR: '/run/derive/jobs' }, { hosted: true })?.external).toBe(true);
    expect(Converters.fromEnv({ KARMAX_DERIVE: 'local' })?.external).toBe(false);
    const lines: string[] = [];
    expect(Converters.fromEnv({ KARMAX_DERIVE: 'local' }, { hosted: true, log: (line) => lines.push(line) })).toBeUndefined();
    expect(lines.join('')).toMatch(/ignored on a hosted installation/);
  });
});
