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
import { exifTime, handle, officeDocumentText, TEXT_CHARS_MAX, OCR_LANGUAGES } from '../src/world/derive/converter-host.mjs';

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
/** The text extractors' tools too (C5b): poppler's pdftotext and tesseract with its languages. */
const extractors = all && has('pdftotext') && has('tesseract');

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

/** A stand-in for a converter: hangs on a file starting HANG, crashes on CRASH, else runs the real one. pdftotext hangs in a sleep of its own (counted). */
function standIns(bin: string): void {
  fs.mkdirSync(bin, { recursive: true });
  for (const [tool, hang] of [['vipsthumbnail', 600], ['vipsheader', 600], ['pdftotext', 7777]] as const)
    fs.writeFileSync(path.join(bin, tool), `#!/bin/sh
for arg in "$@"; do case "$arg" in in.*) case "$(head -c 5 "$arg" 2>/dev/null)" in HANG*) exec sleep ${hang} ;; CRASH) kill -SEGV $$ ;; esac ;; esac; done
exec /usr/bin/${tool} "$@"
`, { mode: 0o755 });
  // tesseract: with fail-second-page in the folder, a job's second page fails (as a page that cannot be read).
  fs.writeFileSync(path.join(bin, 'tesseract'), `#!/bin/sh
if [ -e "${bin}/fail-second-page" ]; then n=$(cat .tesseract-calls 2>/dev/null || echo 0); n=$((n + 1)); echo $n > .tesseract-calls; [ "$n" = 2 ] && exit 1; fi
exec /usr/bin/tesseract "$@"
`, { mode: 0o755 });
}

/**
 * A scanned page as a PDF: one grayscale JPEG and no text layer (what a
 * scanner makes), at `dpi`.
 */
function scannedPdf(jpeg: Buffer, width: number, height: number, dpi = 150, pages = 1): Buffer {
  const w = (width * 72) / dpi, h = (height * 72) / dpi;
  const draw = Buffer.from(`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} 0 0 cm /Im0 Do Q`);
  const kids = Array.from({ length: pages }, (_, i) => `${4 + i} 0 R`).join(' ');
  const objects: Buffer[] = [Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'), Buffer.from(`<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`),
    Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`), jpeg, Buffer.from('\nendstream')])];
  for (let i = 0; i < pages; i++)
    objects.push(Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w.toFixed(2)} ${h.toFixed(2)}] /Resources << /XObject << /Im0 3 0 R >> >> /Contents ${4 + pages} 0 R >>`));
  objects.push(Buffer.concat([Buffer.from(`<< /Length ${draw.length} >>\nstream\n`), draw, Buffer.from('\nendstream')]));
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n')];
  const offsets: number[] = [];
  let at = parts[0]!.length;
  objects.forEach((object, index) => {
    const chunk = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), object, Buffer.from('\nendobj\n')]);
    offsets.push(at); parts.push(chunk); at += chunk.length;
  });
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  parts.push(Buffer.from(`${xref}trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`));
  return Buffer.concat(parts);
}

/** What LibreOffice makes of `source` as `format`, at `target` (the test's fixtures; the host never runs on these paths). */
function lo(source: string, format: string, target: string, filter: string[] = []): void {
  const out = fs.mkdtempSync(path.join(dir, 'lo-'));
  execFileSync('soffice', ['--headless', ...filter, '--convert-to', format, '--outdir', out, source], { env: { ...process.env, HOME: dir }, stdio: 'ignore' });
  fs.renameSync(path.join(out, `${path.parse(source).name}.${format}`), target);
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
  if (!extractors) return;
  // For search (C5b): each Office kind holding known words, and scans of a typed page.
  fs.writeFileSync(make('words.txt'), 'Zebra crossing quarterly invoice\n\nThe flux capacitor needs 1.21 gigawatts of power.\n');
  for (const format of ['docx', 'odt', 'doc', 'rtf']) lo(make('words.txt'), format, make(`words.${format}`));
  fs.writeFileSync(make('sheet.csv'), 'Item,Amount\nZebra crossing,42\nFlux capacitor,1.21\n');
  for (const format of ['xlsx', 'ods', 'xls']) lo(make('sheet.csv'), format, make(`sheet.${format}`));
  fs.writeFileSync(make('deck.fodp'), `<?xml version="1.0" encoding="UTF-8"?><office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" office:version="1.2" office:mimetype="application/vnd.oasis.opendocument.presentation"><office:body><office:presentation><draw:page draw:name="p1"><draw:frame svg:x="1cm" svg:y="1cm" svg:width="20cm" svg:height="5cm"><draw:text-box><text:p>Zebra crossing slide</text:p><text:p>Flux &amp; capacitor</text:p></draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document>`);
  for (const format of ['pptx', 'odp', 'ppt']) lo(make('deck.fodp'), format, make(`deck.${format}`));
  fs.writeFileSync(make('scan.txt'), 'Scanned receipt\n\nZebra crossing invoice number 4711\n\nTotal due: forty two euros\n');
  lo(make('scan.txt'), 'pdf', make('typed.pdf'));
  execFileSync('pdftoppm', ['-r', '150', '-gray', '-singlefile', '-png', make('typed.pdf'), make('scan')]);
  // A scanner's grayscale JPEG (one band: what the PDF says it is).
  execFileSync('vips', ['colourspace', make('scan.png'), make('scan-gray.v'), 'b-w']);
  execFileSync('vips', ['jpegsave', make('scan-gray.v'), make('scan.jpg'), '--Q', '85']);
  const size = execFileSync('vipsheader', ['-f', 'width', make('scan.png')]).toString().trim() + 'x' + execFileSync('vipsheader', ['-f', 'height', make('scan.png')]).toString().trim();
  const [width, height] = size.split('x').map(Number) as [number, number];
  fs.writeFileSync(make('scanned.pdf'), scannedPdf(fs.readFileSync(make('scan.jpg')), width, height));
  fs.writeFileSync(make('scanned-many.pdf'), scannedPdf(fs.readFileSync(make('scan.jpg')), width, height, 150, 3));
  Object.assign(fixtures, { scanPng: make('scan.png'), scanJpg: make('scan.jpg'), scanned: make('scanned.pdf'), scannedMany: make('scanned-many.pdf'), typed: make('typed.pdf') });
}, 240_000);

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

/**
 * Text for search (C5b; features/project-files § Search): every extractor on
 * the real tools — a PDF's text layer, each Office and OpenDocument kind (the
 * binary ones through LibreOffice), OCR of a picture and of a scanned PDF's
 * pages (and none of a PDF that has its text) — bounded, and ended when the
 * app hangs up.
 */
describe.skipIf(!extractors)('converter host: text for search', () => {
  const text = async (op: ConversionOp, file: string, name = path.basename(file), options: { signal?: AbortSignal } = {}) => {
    const result = await converters.convert(op, sourceOf(file, name), options);
    return { text: result.outputs.text?.toString('utf8') ?? '', meta: result.meta, outputs: Object.keys(result.outputs) };
  };

  it('reads a PDF\'s text layer, and every Office and OpenDocument kind (the binary ones made OOXML by LibreOffice first)', async () => {
    const layer = await text('pdf-text', fixtures.typed!);
    expect(layer.text).toContain('Zebra crossing invoice number 4711');
    expect(layer.meta).toMatchObject({ pages: 1 });
    expect(layer.outputs).toEqual(['text']);
    for (const kind of ['docx', 'odt', 'doc', 'rtf']) {
      const read = await text('office-text', path.join(dir, `words.${kind}`));
      expect(read.text, kind).toContain('Zebra crossing quarterly invoice');
      expect(read.text, kind).toContain('1.21 gigawatts');
    }
    for (const kind of ['xlsx', 'ods', 'xls']) {
      const read = await text('office-text', path.join(dir, `sheet.${kind}`));
      // A row a line, its cells apart: shared strings and numbers both.
      expect(read.text, kind).toMatch(/Zebra crossing\s+42/);
      expect(read.text, kind).toMatch(/Flux capacitor\s+1\.21/);
    }
    for (const kind of ['pptx', 'odp', 'ppt']) {
      const read = await text('office-text', path.join(dir, `deck.${kind}`));
      expect(read.text, kind).toContain('Zebra crossing slide');
      expect(read.text, kind).toContain('Flux & capacitor');
    }
    expect((await text('office-text', path.join(dir, 'words.doc'))).meta).toMatchObject({ converted: 'docx' });
    // Not an Office file behind an Office name: refused, never retried much.
    await expect(text('office-text', fixtures.png!, 'fake.docx')).rejects.toBeInstanceOf(DeriveRefusal);
    expect(shared()).toEqual(['host.sock']);
  }, 180_000);

  it('OCRs a picture and the pages of a PDF that have no text layer; a PDF with its text, or a photo without words, gives none', async () => {
    expect(OCR_LANGUAGES).toEqual(['eng', 'deu', 'fra', 'spa', 'por', 'ita']);
    const picture = await text('ocr', fixtures.scanPng!);
    expect(picture.text).toMatch(/Zebra crossing invoice number 4711/);
    expect(picture.meta).toMatchObject({ ocrPages: 1 });
    const scanned = await text('ocr', fixtures.scanned!);
    expect(scanned.text).toMatch(/Total due: forty two euros/);
    expect(scanned.meta).toMatchObject({ pages: 1, ocrPages: 1 });
    // Its text layer is empty: the PDF extractor keeps nothing, OCR has it.
    expect((await text('pdf-text', fixtures.scanned!)).outputs).toEqual([]);
    const typed = await text('ocr', fixtures.typed!);
    expect(typed).toMatchObject({ text: '', meta: { pages: 1, ocrPages: 0 }, outputs: [] });
    const plain = await text('ocr', fixtures.png!);
    expect(plain.outputs).toEqual([]);
  }, 180_000);

  it('stops OCR at its budget, keeping the pages it read (truncated)', async () => {
    const budget = new Converters({ home: path.join(dir, 'home-budget'), hostEnv: { KARMAX_DERIVE_OCR_BUDGET_MS: '1' } });
    try {
      const result = await budget.convert('ocr', sourceOf(fixtures.scannedMany!, 'many.pdf'));
      expect(result.meta).toMatchObject({ pages: 3, ocrPages: 1, truncated: true });
      expect(result.outputs.text!.toString()).toMatch(/Zebra crossing/);
    } finally { budget.close(); }
  }, 120_000);

  it('keeps the pages OCR read when one page cannot be read, skipping it (review of be45d230)', async () => {
    const flag = path.join(dir, 'bin', 'fail-second-page');
    fs.writeFileSync(flag, '');
    try {
      const result = await text('ocr', fixtures.scannedMany!, 'many.pdf');
      expect(result.meta).toMatchObject({ pages: 3, ocrPages: 2, skipped: 1 });
      expect(result.text.match(/Zebra crossing invoice number 4711/g)).toHaveLength(2);
    } finally { fs.rmSync(flag, { force: true }); }
  }, 120_000);

  it('ends a job\'s tools when the app hangs up (it stopped): the job is unavailable, not the file\'s fault, and the next job runs', async () => {
    const hang = path.join(dir, 'hang.pdf');
    fs.writeFileSync(hang, 'HANG never a PDF');
    const stop = new AbortController();
    const pending = text('pdf-text', hang, 'hang.pdf', { signal: stop.signal });
    const running = () => { try { return execFileSync('pgrep', ['-f', 'sleep 7777']).toString().trim().split('\n').filter(Boolean).length; } catch { return 0; } };
    for (let waited = 0; !running() && waited < 5_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    if (running() !== 1) console.log(execFileSync('ps', ['-eo', 'pid,ppid,args']).toString().split('\n').filter((line) => line.includes('7777')).join('\n'));
    expect(running()).toBe(1);
    stop.abort();
    await expect(pending).rejects.toBeInstanceOf(DeriveUnavailable);
    for (let waited = 0; running() && waited < 3_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(running()).toBe(0);
    expect((await text('pdf-text', fixtures.typed!)).text).toContain('4711');
  }, 60_000);

  it('reads an Office file\'s XML within bounds: at most TEXT_CHARS_MAX characters, and a ZIP bomb refused, not unpacked', async () => {
    const zlib = await import('node:zlib');
    // A DOCX whose document.xml inflates to 200 MiB from a few hundred KB.
    const xml = Buffer.concat([Buffer.from('<w:document><w:body><w:p><w:r><w:t>'), Buffer.alloc(200 * 2 ** 20, 0x61), Buffer.from('</w:t></w:r></w:p></w:body></w:document>')]);
    const zip = zipOf({ '[Content_Types].xml': Buffer.from('<Types/>'), 'word/document.xml': xml }, zlib);
    expect(zip.length).toBeLessThan(2 * 2 ** 20);
    expect(() => officeDocumentText(zip)).toThrow(/too large/);
    // The bound on all parts is in bytes, not characters (review of be45d230): four parts of 1 MiB of three-byte characters
    // (350 K characters each) under a 2.5 MiB bound — counted as characters they would pass.
    const wide = Buffer.from(`<x>${'€'.repeat(Math.floor(2 ** 20 / 3) - 3)}</x>`);
    const parts = { 'word/document.xml': wide, 'word/header1.xml': wide, 'word/header2.xml': wide, 'word/header3.xml': wide };
    expect(wide.length).toBeGreaterThan(2 ** 20 - 16);
    expect(() => officeDocumentText(zipOf(parts, zlib), { part: 2 ** 20, parts: 2.5 * 2 ** 20 })).toThrow(/too large/);
    expect(() => officeDocumentText(zipOf(parts, zlib), { part: 2 ** 20, parts: 4.1 * 2 ** 20 })).not.toThrow();
    // A long one is cut where the app would cut it.
    const long = zipOf({ 'word/document.xml': Buffer.from(`<w:document><w:body>${'<w:p><w:r><w:t>words and more words</w:t></w:r></w:p>'.repeat(60_000)}</w:body></w:document>`) }, zlib);
    const docx = path.join(dir, 'long.docx');
    fs.writeFileSync(docx, long);
    const read = await text('office-text', docx);
    expect(read.text.length).toBe(TEXT_CHARS_MAX);
    expect(read.meta).toMatchObject({ truncated: true, chars: TEXT_CHARS_MAX });
  }, 60_000);
});

/** A ZIP of these members, deflated (what an OOXML file is). */
function zipOf(members: Record<string, Buffer>, zlib: typeof import('node:zlib')): Buffer {
  const locals: Buffer[] = [], central: Buffer[] = [];
  let at = 0;
  for (const [name, data] of Object.entries(members)) {
    const packed = zlib.deflateRawSync(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(8, 8);
    head.writeUInt32LE(packed.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(Buffer.byteLength(name), 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(Buffer.byteLength(name), 28); entry.writeUInt32LE(at, 42);
    locals.push(head, Buffer.from(name), packed);
    central.push(entry, Buffer.from(name));
    at += head.length + Buffer.byteLength(name) + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(members).length, 8); end.writeUInt16LE(Object.keys(members).length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** pdftotext, pdftoppm, tesseract and vips: enough for a PDF's text layer and OCR, without LibreOffice. */
const pdfTools = ['pdftotext', 'pdftoppm', 'tesseract', 'vips', 'vipsheader'].every(has);

/**
 * A PDF of `pages`, hand-made: each page's typed lines (Helvetica, a text
 * layer) and, under them, a scanned image (a grayscale JPEG, no text).
 */
function pdfOf(pages: Array<{ lines?: string[]; scan?: { jpeg: Buffer; width: number; height: number } }>): Buffer {
  const objects: Buffer[] = [Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from(`<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 3} 0 R`).join(' ')}] /Count ${pages.length} >>`),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')];
  pages.forEach((page, i) => {
    const image = page.scan ? Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${page.scan.width} /Height ${page.scan.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.scan.jpeg.length} >>\nstream\n`), page.scan.jpeg, Buffer.from('\nendstream')])
      : Buffer.from('<< >>');
    const text = (page.lines ?? []).map((line, at) => `BT /F1 12 Tf 72 ${760 - at * 18} Td (${line}) Tj ET`).join('\n');
    const draw = Buffer.from(`${page.scan ? 'q 612 0 0 792 0 0 cm /Im0 Do Q\n' : ''}${text}`);
    objects.push(Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >>${page.scan ? ` /XObject << /Im0 ${5 + i * 3} 0 R >>` : ''} >> /Contents ${6 + i * 3} 0 R >>`),
      image, Buffer.concat([Buffer.from(`<< /Length ${draw.length} >>\nstream\n`), draw, Buffer.from('\nendstream')]));
  });
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n')];
  const offsets: number[] = [];
  let at = parts[0]!.length;
  objects.forEach((object, index) => {
    const chunk = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), object, Buffer.from('\nendobj\n')]);
    offsets.push(at); parts.push(chunk); at += chunk.length;
  });
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  parts.push(Buffer.from(`${xref}trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`));
  return Buffer.concat(parts);
}

/**
 * OCR skips what a text layer already holds (ocrmypdf's --skip-text), by one
 * rule on both sides: the PDF extractor counts the pages with fewer than 16
 * letters and digits (`textless`), and OCR reads exactly those. A PDF whose
 * count is 0 is never given to OCR (wiki ops/deriver); a scanned page with
 * only a stamped page number still counts as without text.
 */
describe.skipIf(!pdfTools)('converter host: pages without text', () => {
  let typed: string, mixed: string, scan: string;
  const text = async (op: ConversionOp, file: string) => {
    const result = await converters.convert(op, sourceOf(file, path.basename(file)));
    return { text: result.outputs.text?.toString('utf8') ?? '', meta: result.meta };
  };

  beforeAll(() => {
    const work = fs.mkdtempSync(path.join(dir, 'pages-'));
    const at = (name: string) => path.join(work, name);
    // A scanned receipt: a typed page made a grayscale picture, as a scanner would.
    fs.writeFileSync(at('receipt.pdf'), pdfOf([{ lines: ['Scanned receipt', 'Okapi feed invoice number 4711', 'Total due forty two euros'] }]));
    execFileSync('pdftoppm', ['-r', '150', '-gray', '-singlefile', '-png', at('receipt.pdf'), at('receipt')]);
    execFileSync('vips', ['colourspace', at('receipt.png'), at('receipt.v'), 'b-w']);
    execFileSync('vips', ['jpegsave', at('receipt.v'), at('receipt.jpg'), '--Q', '85']);
    const size = (field: string) => Number(execFileSync('vipsheader', ['-f', field, at('receipt.png')]).toString());
    const receipt = { jpeg: fs.readFileSync(at('receipt.jpg')), width: size('width'), height: size('height') };
    const prose = ['Quarterly zebra report for the northern region', 'Revenue grew in every district this quarter'];
    typed = at('typed.pdf'); mixed = at('mixed.pdf'); scan = at('scan.pdf');
    fs.writeFileSync(typed, pdfOf([{ lines: prose }, { lines: prose }]));
    // Page 1 typed; page 2 the scan, with its page number stamped as text (8 letters and digits: still a page without text).
    fs.writeFileSync(mixed, pdfOf([{ lines: prose }, { scan: receipt, lines: ['Page 2 of 2'] }]));
    fs.writeFileSync(scan, pdfOf([{ scan: receipt }]));
  }, 120_000);

  it('counts the pages without text, and OCR reads only those: none of a typed PDF, the scanned page of a mixed one', async () => {
    const typedLayer = await text('pdf-text', typed);
    expect(typedLayer.meta).toMatchObject({ pages: 2, textless: 0 });
    expect(typedLayer.text).toContain('Quarterly zebra report');
    const mixedLayer = await text('pdf-text', mixed);
    expect(mixedLayer.meta).toMatchObject({ pages: 2, textless: 1 });
    expect(mixedLayer.text).toContain('Revenue grew');
    expect((await text('pdf-text', scan)).meta).toMatchObject({ pages: 1, textless: 1 });
    // OCR of the mixed PDF: its second page only (the receipt's words, not the typed page's).
    const read = await text('ocr', mixed);
    expect(read.meta).toMatchObject({ pages: 2, ocrPages: 1 });
    expect(read.text).toMatch(/invoice number 4711/);
    expect(read.text).not.toMatch(/zebra/i);
    // What the PDF extractor counted is what OCR would read: of the typed PDF, nothing.
    expect(await text('ocr', typed)).toMatchObject({ text: '', meta: { pages: 2, ocrPages: 0 } });
    expect((await text('ocr', scan)).meta).toMatchObject({ pages: 1, ocrPages: 1 });
  }, 180_000);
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
  async function hostileJob(behaviour: Behaviour, expected: RegExp | (new (...args: any[]) => Error), op: ConversionOp = 'image') {
    behave = behaviour;
    const outcome = await hostile.convert(op, picture()).then((result) => kept(result), (error: unknown) => error);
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

  it('sends an output its op may not (text to a thumbnail, a picture to an extractor) or text past its limit: nothing is kept', async () => {
    const text = Buffer.from('Zebra');
    await hostileJob((_request, connection) => answer(connection, { ok: true, meta: {}, outputs: [{ variant: 'text', bytes: 5 }] }, text), /out of protocol/);
    for (const op of ['pdf-text', 'office-text', 'ocr'] as const) {
      await hostileJob((_request, connection) => answer(connection, { ok: true, meta: {}, outputs: [{ variant: 'thumb', bytes: 4 }] }, Buffer.from('WEBP')), /out of protocol/, op);
      await hostileJob((_request, connection) => answer(connection, { ok: true, meta: {}, outputs: [{ variant: 'preview', bytes: 4 }] }, Buffer.from('%PDF')), /out of protocol/, op);
      await hostileJob((_request, connection) => answer(connection, { ok: true, meta: {}, outputs: [{ variant: 'text', bytes: 5 * 2 ** 20 }] }), DeriveRefusal, op);
    }
    // An honest extractor's answer is kept.
    behave = (_request, connection) => answer(connection, { ok: true, meta: { chars: 5 }, outputs: [{ variant: 'text', bytes: 5 }] }, text);
    expect((await hostile.convert('ocr', picture())).outputs.text).toEqual(text);
    behave = undefined;
  });

  it('hangs mid-frame: the job ends at the app\'s own deadline and the next one runs', async () => {
    const started = Date.now();
    await hostileJob((_request, connection) => { connection.write(`${JSON.stringify({ ok: true, meta: {}, outputs: [{ variant: 'thumb', bytes: 100 }] })}\nWE`); }, /did not answer in time/);
    expect(Date.now() - started).toBeLessThan(6_000);
  });
});
