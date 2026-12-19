#!/usr/bin/env node
/**
 * The converter host (wiki features/project-files § Thumbnails and previews;
 * ops/deriver): the only process that runs converters on people's files.
 * Plain Node, no dependencies, so it runs beside the app (a child, in its own
 * network namespace when the kernel allows) or alone in a container with no
 * network (deploy: a `deriver` service).
 *
 * Bytes travel over sockets only. The directory it shares with the app (its
 * `root`, where its own socket is) holds nothing but sockets, and the app
 * never opens a path in it except to listen on or connect to one: a host
 * taken over by a hostile file can rename or link anything there, so nothing
 * there may be read or written by the app as a file.
 *
 *   request  (one JSON line per connection) {op, source?, name?, size?}
 *   response one JSON line                  {ok: true, meta, bytesRead?, outputs: [{variant, bytes}]}
 *            then each output's bytes, in that order, and the end    | {ok: false, refused?: true, error}
 *
 * `source` names a socket directly in `root` (`src-<random>.sock`): the
 * app's HTTP server answering byte ranges of the one file to convert. A video
 * is read through it by ranges, never whole (this host bridges it to a
 * loopback port for ffmpeg); any other file is copied through it, at most its
 * kind's size, into a job directory of this host's own `scratch` (never
 * shared). Outputs are only `thumb` and `preview`; the app takes their bytes
 * from the stream, within its own limits.
 *
 * Every converter runs with an argument vector (no shell; file names are
 * this host's own: `in.<ext>`), in the job directory, with an empty
 * environment, a wall-clock timeout (its process group killed), and
 * `prlimit` bounds on address space, CPU seconds, file size and open files.
 * LibreOffice gets a fresh profile with macros disabled. libvips refuses its
 * untrusted loaders (VIPS_BLOCK_UNTRUSTED). ffmpeg reads only http over tcp,
 * through a demuxer chosen from the file's extension (never HLS, concat or
 * other formats that open further URLs).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const MiB = 2 ** 20;
/** Per tool: wall clock (ms), address space and CPU seconds. */
export const LIMITS = {
  vips: { timeoutMs: 60_000, memory: 2048 * MiB, cpu: 60 },
  pdf: { timeoutMs: 60_000, memory: 1536 * MiB, cpu: 60 },
  office: { timeoutMs: 120_000, memory: 4096 * MiB, cpu: 120 },
  ffmpeg: { timeoutMs: 60_000, memory: 2048 * MiB, cpu: 60 },
  /** One OCR'd page (or picture). */
  ocr: { timeoutMs: 60_000, memory: 2048 * MiB, cpu: 60 },
  /** The child reading an Office file's XML (Node: its heap is bounded by --max-old-space-size, its address space by this). */
  officeText: { timeoutMs: 60_000, memory: 8192 * MiB, cpu: 60 },
};
/** One file a converter may write, and everything one job may send the app (which holds it to the same). */
const OUTPUT_MAX = 512 * MiB;
export const JOB_OUTPUT_MAX = 256 * MiB;
/** The most of a file (not a video: that is read by ranges) this host copies into its scratch. */
const INPUT_MAX = 512 * MiB;
/** A source socket's name: the app's, random, directly in the root. */
const SOURCE = /^src-[a-f0-9]{16,64}\.sock$/;
/** One job's wall clock, whatever tools it runs (each tool also has its own, shorter). */
export const JOB_TIMEOUT_MS = Number(process.env.KARMAX_DERIVE_JOB_TIMEOUT_MS) || 180_000;
/** Tests only: a directory of stand-in tools searched first (a converter that hangs or crashes). Unset in the deriver container. */
const BIN = process.env.KARMAX_DERIVE_BIN ? [process.env.KARMAX_DERIVE_BIN] : [];
const PATHS = [...BIN, '/usr/local/bin', '/usr/bin', '/bin'];
/** Each job directory's running tools, so its deadline can end them all. */
const active = new Map();
const THUMB = 512;
const PREVIEW = 4096;

/** A failure the file caused (it cannot be converted): the app gives up on it sooner. */
class Refusal extends Error {}
/** An op this host does not know (the app is newer): the app keeps its jobs for a host that does. */
class Unknown extends Error {}

const hasPrlimit = fs.existsSync('/usr/bin/prlimit');

/** Run one converter: argv only, in `cwd`, bounded. Resolves with its output; rejects with a Refusal when it fails or overruns. */
export function run(command, args, { cwd, limits, env = {}, stdoutMax = 4 * MiB }) {
  return new Promise((resolve, reject) => {
    const bounded = hasPrlimit ? ['/usr/bin/prlimit', `--as=${limits.memory}`, `--cpu=${limits.cpu}`, `--fsize=${OUTPUT_MAX}`, '--nofile=512', '--core=0', '--', command, ...args]
      : [command, ...args];
    const job = active.get(cwd);
    if (job?.expired) { reject(new Refusal('took longer than this server allows')); return; }
    const child = spawn(bounded[0], bounded.slice(1), { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: PATHS.join(':'), HOME: cwd, TMPDIR: cwd, LANG: 'C.UTF-8', ...env } });
    let stdout = '', stderr = '', done = false;
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } };
    job?.kills.add(kill);
    child.on('close', () => job?.kills.delete(kill));
    const timer = setTimeout(() => { if (!done) { kill(); finish(new Refusal(`${path.basename(command)} took longer than ${limits.timeoutMs / 1000} s`)); } }, limits.timeoutMs);
    const finish = (error, value) => {
      if (done) return;
      done = true; clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    child.stdout.on('data', (chunk) => { if (stdout.length < stdoutMax) stdout += chunk; });
    child.stderr.on('data', (chunk) => { if (stderr.length < 16_384) stderr += chunk; });
    child.on('error', (error) => finish(error));
    child.on('close', (code, signal) => {
      kill(); // anything it left behind in its group
      if (code === 0) finish(undefined, { stdout, stderr });
      else finish(new Refusal(`${path.basename(command)} failed (${signal ?? code}): ${stderr.trim().split('\n').slice(-3).join(' ').slice(0, 300)}`));
    });
  });
}

const vipsEnv = { VIPS_BLOCK_UNTRUSTED: '1', VIPS_CONCURRENCY: '1', VIPS_DISC_THRESHOLD: '64m' };

/** A picture's thumbnail (EXIF orientation applied), and with `preview` a JPEG of at most PREVIEW px. */
async function image(dir, input, { preview }) {
  const meta = { ...await imageMeta(dir, input) };
  await run('vipsthumbnail', [input, '--size', `${THUMB}x${THUMB}`, '-o', `thumb.webp[Q=78,strip]`], { cwd: dir, limits: LIMITS.vips, env: vipsEnv });
  const outputs = { thumb: 'thumb.webp' };
  if (preview) {
    await run('vipsthumbnail', [input, '--size', `${PREVIEW}x${PREVIEW}>`, '-o', `preview.jpg[Q=85,strip]`], { cwd: dir, limits: LIMITS.vips, env: vipsEnv });
    outputs.preview = 'preview.jpg';
    meta.preview = 'jpeg';
  }
  return { outputs, meta };
}

/** What `vipsheader -a` tells of a picture: its size as shown, and when it was taken. */
async function imageMeta(dir, input) {
  const { stdout } = await run('vipsheader', ['-a', input], { cwd: dir, limits: LIMITS.vips, env: vipsEnv });
  const field = (name) => new RegExp(`^${name}: (.*)$`, 'm').exec(stdout)?.[1]?.trim();
  let width = Number(field('width')), height = Number(field('height'));
  const orientation = Number(field('orientation') ?? (/^(\d)/.exec(field('exif-ifd0-Orientation') ?? '')?.[1] ?? 1));
  if (orientation >= 5 && orientation <= 8) [width, height] = [height, width];
  const meta = {};
  if (width > 0 && height > 0) Object.assign(meta, { width, height });
  const taken = exifTime(field('exif-ifd2-DateTimeOriginal') ?? field('exif-ifd2-DateTimeDigitized') ?? field('exif-ifd0-DateTime'),
    field('exif-ifd2-OffsetTimeOriginal') ?? field('exif-ifd2-OffsetTime'));
  if (taken !== undefined) meta.taken = taken;
  return meta;
}

/** An EXIF date (`2023:07:01 12:34:56 (...)`), with its offset when the file gives one (else read as UTC), as epoch ms. */
export function exifTime(value, offset) {
  const match = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(value ?? '');
  if (!match) return undefined;
  const zone = /^([+-])(\d{2}):(\d{2})/.exec(offset ?? '');
  const utc = Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5], +match[6]);
  const at = zone ? utc - (zone[1] === '-' ? -1 : 1) * (+zone[2] * 60 + +zone[3]) * 60_000 : utc;
  // 1970 and the far future are cameras without a clock set.
  return Number.isFinite(at) && at > Date.UTC(1971, 0, 1) && at < Date.now() + 2 * 86_400_000 ? at : undefined;
}

/** A PDF's first page as a thumbnail, and how many pages it has. */
async function pdf(dir, input) {
  const info = await run('pdfinfo', [input], { cwd: dir, limits: LIMITS.pdf });
  const pages = Number(/^Pages:\s+(\d+)/m.exec(info.stdout)?.[1] ?? 0);
  await run('pdftoppm', ['-f', '1', '-l', '1', '-singlefile', '-scale-to', String(THUMB * 2), '-png', input, 'page'], { cwd: dir, limits: LIMITS.pdf });
  await run('vipsthumbnail', ['page.png', '--size', `${THUMB}x${THUMB}`, '-o', 'thumb.webp[Q=80,strip]'], { cwd: dir, limits: LIMITS.vips, env: vipsEnv });
  const size = await imageMeta(dir, 'page.png').catch(() => ({}));
  return { outputs: { thumb: 'thumb.webp' }, meta: { ...(pages ? { pages } : {}), ...(size.width ? { width: size.width, height: size.height } : {}) } };
}

/** LibreOffice's registry for a fresh profile: no macros, no links out, no first-start work. */
const OFFICE_PROFILE = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Misc"><prop oor:name="FirstRun" oor:op="fuse"><value>false</value></prop></item>
<item oor:path="/org.openoffice.Office.Update/Update"><prop oor:name="AutoCheckEnabled" oor:op="fuse"><value>false</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Misc"><prop oor:name="UseOpenCL" oor:op="fuse"><value>false</value></prop></item>
</oor:items>
`;

/** LibreOffice converts `input` (in `dir`) to `format`, with a fresh profile and macros off; returns the converted file's name in `dir`. */
async function soffice(dir, input, format, as) {
  const profile = path.join(dir, 'lo-profile');
  fs.mkdirSync(path.join(profile, 'user'), { recursive: true });
  fs.writeFileSync(path.join(profile, 'user', 'registrymodifications.xcu'), OFFICE_PROFILE);
  fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
  await run('soffice', [`-env:UserInstallation=file://${profile}`, '--headless', '--invisible', '--norestore', '--nolockcheck', '--nodefault', '--nologo',
    '--nofirststartwizard', '--convert-to', format, '--outdir', 'out', input], { cwd: dir, limits: LIMITS.office,
    env: { SAL_USE_VCLPLUGIN: 'svp', JAVA_HOME: '/nonexistent' } });
  const converted = path.join('out', `${path.parse(input).name}.${format}`);
  if (!fs.existsSync(path.join(dir, converted))) throw new Refusal(`LibreOffice made no ${format.toUpperCase()} of it`);
  fs.renameSync(path.join(dir, converted), path.join(dir, as));
  return as;
}

/** An Office document as a PDF (its preview), and that PDF's first page as the thumbnail. */
async function office(dir, input) {
  await soffice(dir, input, 'pdf', 'preview.pdf');
  const first = await pdf(dir, 'preview.pdf');
  return { outputs: { ...first.outputs, preview: 'preview.pdf' }, meta: { ...first.meta, preview: 'pdf' } };
}

// ── Text for search (C5b; wiki features/project-files § Search) ──────────────
// What a file says, for the search index: a PDF's text layer (poppler's
// pdftotext), an Office or OpenDocument file's text (read from its XML parts by
// this script in a bounded child of its own; the old binary formats are first
// made OOXML by LibreOffice), and OCR of pictures and of PDF pages that have no
// text layer (tesseract). The answer is one output, `text`: UTF-8, at most
// TEXT_CHARS_MAX characters (what the app keeps), with `meta` saying how much
// there was.

/** The most characters of text one file gives (the app keeps as many: file_texts). */
export const TEXT_CHARS_MAX = 512 * 1024;
/** OCR's languages, all tried at once (tesseract-ocr-<lang> in the image; each ~1–3 MB, together +9% time a page). */
export const OCR_LANGUAGES = ['eng', 'deu', 'fra', 'spa', 'por', 'ita'];
/** A scanned page is rendered at this resolution for OCR (tesseract's own advice). */
const OCR_DPI = 300;
/** A picture is shrunk to at most this many pixels a side before OCR (an A4 page at 300 dpi is 3508). */
const OCR_SIDE = 3508;
/** One file's OCR stops after this many pages, or this long, keeping what it read (`truncated`). */
export const OCR_PAGES_MAX = 100;
export const OCR_BUDGET_MS = Number(process.env.KARMAX_DERIVE_OCR_BUDGET_MS) || 240_000;
/**
 * A page with fewer letters and digits than this in its text layer is taken as
 * scanned (OCR reads it). 16 sits above what a scan's layer holds by itself — a
 * page number ("Page 3 of 12": 8), a date (8), a Bates stamp ("ABC0001234": 10),
 * a scanner app's mark ("CamScanner": 10) — and far below a page of typed text
 * (hundreds). The PDF extractor counts pages by the same rule (`textless`), so a
 * PDF it finds with none is one OCR would read nothing of.
 */
const SCANNED_PAGE_CHARS = 16;
/** The 1-based pages of a text layer (letters and digits a page) that OCR reads. */
const scannedPages = (pages) => pages.flatMap((count, index) => (count < SCANNED_PAGE_CHARS ? [index + 1] : []));
/** One XML part of an Office file is read up to this size, all of them up to the second. */
const PART_MAX = 64 * MiB, PARTS_MAX = 256 * MiB;

/** The text a file gave, whitespace folded, cut at TEXT_CHARS_MAX: written as `text.txt` for the answer. */
function keepText(dir, text, meta = {}) {
  let kept = text.replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const chars = kept.length;
  if (kept.length > TEXT_CHARS_MAX) kept = kept.slice(0, TEXT_CHARS_MAX);
  const truncated = meta.truncated === true || chars > TEXT_CHARS_MAX;
  const out = { meta: { ...meta, chars: kept.length, ...(truncated ? { truncated: true } : {}) }, outputs: {} };
  if (kept) { fs.writeFileSync(path.join(dir, 'text.txt'), kept); out.outputs.text = 'text.txt'; }
  return out;
}

/** At most `max` bytes of a file this host wrote, as UTF-8 (a character cut at the end is dropped). */
function readHead(file, max) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(max, fs.fstatSync(fd).size));
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString('utf8').replace(/�$/, '');
  } finally { fs.closeSync(fd); }
}

/** pdftotext's output for a PDF, as text (its first TEXT_CHARS_MAX characters, as bytes allow) and each page's count of letters and digits. */
async function pdfLayer(dir, input) {
  await run('pdftotext', ['-q', '-enc', 'UTF-8', '-eol', 'unix', input, 'layer.txt'], { cwd: dir, limits: LIMITS.pdf });
  const file = path.join(dir, 'layer.txt');
  // Counted as it is read, never held whole: a 10,000-page PDF's text can be large.
  const pages = [0];
  const fd = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.alloc(MiB);
    for (let read; (read = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0;)
      for (let at = 0; at < read; at++) {
        const byte = chunk[at];
        if (byte === 0x0c) pages.push(0);
        else if ((byte >= 0x30 && byte <= 0x39) || ((byte | 0x20) >= 0x61 && (byte | 0x20) <= 0x7a) || byte >= 0x80) pages[pages.length - 1]++;
      }
  } finally { fs.closeSync(fd); }
  // pdftotext ends every page with a form feed: the last count is after the last page.
  if (pages.length > 1 && pages.at(-1) === 0) pages.pop();
  return { text: readHead(file, TEXT_CHARS_MAX * 4).replace(/\f/g, '\n\n'), pages };
}

/** A PDF's text layer, and how many of its pages have none (`textless`: the pages OCR reads; 0 when it would read none). */
async function pdfText(dir, input) {
  const layer = await pdfLayer(dir, input);
  return keepText(dir, layer.text, { pages: layer.pages.length, textless: scannedPages(layer.pages).length });
}

const ocrEnv = { OMP_THREAD_LIMIT: '1' };
const ocrArgs = (image, base) => [image, base, '-l', OCR_LANGUAGES.join('+'), '--psm', '3', 'quiet'];

/** OCR: a picture's text, or a PDF's pages that have no text layer (each rendered alone), within OCR_PAGES_MAX and OCR_BUDGET_MS. */
async function ocr(dir, input, started = Date.now()) {
  if (path.extname(input) !== '.pdf') {
    // Its orientation applied, and shrunk to a page's size: OCR time grows with the pixels, a photo's text does not need more.
    await run('vipsthumbnail', [input, '--size', `${OCR_SIDE}x${OCR_SIDE}>`, '-o', 'page.png[compression=1]'], { cwd: dir, limits: LIMITS.vips, env: vipsEnv });
    await run('tesseract', ocrArgs('page.png', 'page'), { cwd: dir, limits: LIMITS.ocr, env: ocrEnv });
    return keepText(dir, readHead(path.join(dir, 'page.txt'), TEXT_CHARS_MAX * 4), { ocrPages: 1 });
  }
  const layer = await pdfLayer(dir, input);
  const scanned = scannedPages(layer.pages);
  const texts = [];
  let read = 0, skipped = 0, truncated = false, failure;
  for (const page of scanned) {
    // The first page always: a budget spent copying the file still reads something.
    if (read + skipped >= OCR_PAGES_MAX || (read + skipped > 0 && Date.now() - started > OCR_BUDGET_MS)) { truncated = true; break; }
    try {
      await run('pdftoppm', ['-f', String(page), '-l', String(page), '-r', String(OCR_DPI), '-gray', '-singlefile', '-png', input, 'page'], { cwd: dir, limits: LIMITS.pdf });
      await run('tesseract', ocrArgs('page.png', 'page'), { cwd: dir, limits: LIMITS.ocr, env: ocrEnv });
      texts.push(readHead(path.join(dir, 'page.txt'), TEXT_CHARS_MAX * 4));
      read++;
    } catch (error) {
      // A page that cannot be rendered or read is skipped, the pages read before and after it kept — unless the job's own time ran out.
      if (!(error instanceof Refusal) || active.get(dir)?.expired) throw error;
      skipped++;
      failure = error;
    } finally {
      fs.rmSync(path.join(dir, 'page.png'), { force: true });
      fs.rmSync(path.join(dir, 'page.txt'), { force: true });
    }
    if (texts.reduce((sum, text) => sum + text.length, 0) > TEXT_CHARS_MAX) { truncated = read + skipped < scanned.length; break; }
  }
  // Nothing read and something failed: the file's fault, as before.
  if (!read && failure) throw failure;
  return keepText(dir, texts.join('\n\n'), { pages: layer.pages.length, ocrPages: read, ...(skipped ? { skipped } : {}), ...(truncated ? { truncated: true } : {}) });
}

/** The binary Office formats LibreOffice first makes OOXML, by extension. */
const LEGACY_OFFICE = { doc: 'docx', dot: 'docx', rtf: 'docx', wps: 'docx', xls: 'xlsx', xlt: 'xlsx', ppt: 'pptx', pot: 'pptx', pps: 'pptx' };

/** An Office or OpenDocument file's text: its XML read by this script in a bounded child (a hostile file can stall it, never this host). */
async function officeText(dir, input) {
  const legacy = LEGACY_OFFICE[extensionOf(input)];
  const document = legacy ? await soffice(dir, input, legacy, `converted.${legacy}`) : input;
  await run(process.execPath, ['--max-old-space-size=768', fileURLToPath(import.meta.url), '--office-text', document, 'parts.txt'], { cwd: dir, limits: LIMITS.officeText });
  return keepText(dir, readHead(path.join(dir, 'parts.txt'), TEXT_CHARS_MAX * 4), legacy ? { converted: legacy } : {});
}

/** A ZIP archive's members, from its central directory (no ZIP64: an Office file of this size never needs it). */
export function zipEntries(zip) {
  let end = -1;
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 65_557); at--) if (zip.readUInt32LE(at) === 0x06054b50) { end = at; break; }
  if (end < 0) throw new Refusal('not an Office file (no ZIP directory): it may be password-protected or damaged');
  const count = zip.readUInt16LE(end + 10), offset = zip.readUInt32LE(end + 16);
  if (offset === 0xffffffff || offset >= zip.length) throw new Refusal('a ZIP this cannot read');
  const entries = new Map();
  for (let at = offset, index = 0; index < count; index++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== 0x02014b50) throw new Refusal('a damaged ZIP directory');
    const names = zip.readUInt16LE(at + 28), extra = zip.readUInt16LE(at + 30), comment = zip.readUInt16LE(at + 32);
    const name = zip.toString('utf8', at + 46, at + 46 + names);
    entries.set(name, { method: zip.readUInt16LE(at + 10), compressed: zip.readUInt32LE(at + 20), size: zip.readUInt32LE(at + 24), local: zip.readUInt32LE(at + 42) });
    at += 46 + names + extra + comment;
  }
  return entries;
}

/** One member's bytes, inflated to at most `max` bytes (a ZIP bomb is refused, not unpacked). */
export function zipBytes(zip, entry, max) {
  const at = entry.local;
  if (at + 30 > zip.length || zip.readUInt32LE(at) !== 0x04034b50) throw new Refusal('a damaged ZIP member');
  const start = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
  const data = zip.subarray(start, start + entry.compressed);
  if (entry.method === 0) return data.subarray(0, max);
  if (entry.method !== 8) throw new Refusal('a ZIP member this cannot read');
  try { return zlib.inflateRawSync(data, { maxOutputLength: max }); }
  catch (error) { if (error instanceof RangeError || error?.code === 'ERR_BUFFER_TOO_LARGE') throw new Refusal('a part too large to read'); throw new Refusal('a damaged ZIP member'); }
}

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decode = (text) => text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|lt|gt|amp|quot|apos);/g, (_all, name) => {
  if (name[0] !== '#') return ENTITIES[name];
  const code = name[1] === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
});

/**
 * The character data of an XML part, in order: inside the elements named in
 * `text` (all of it when `text` is null), a newline after each element named
 * in `lines`, a tab for those in `tabs`. One linear pass over tags.
 */
export function xmlText(xml, { text = null, lines = [], tabs = [], spaces = [], skip = [] }) {
  const out = [];
  let inside = 0, skipping = 0;
  const tag = /<(\/?)([A-Za-z_][\w.:-]*)[^>]*?(\/?)>|([^<]+)/g;
  for (let match; (match = tag.exec(xml));) {
    const [, closing, name, empty, data] = match;
    if (data !== undefined) { if (!skipping && (text === null || inside > 0)) out.push(decode(data)); continue; }
    if (skip.includes(name)) { if (!empty) skipping += closing ? -1 : 1; continue; }
    if (skipping) continue;
    if (text?.includes(name) && !empty) inside += closing ? -1 : 1;
    if ((closing || empty) && lines.includes(name)) out.push('\n');
    if (!closing && tabs.includes(name)) out.push('\t');
    if (!closing && spaces.includes(name)) out.push(' ');
  }
  return out.join('');
}

const byNumber = (a, b) => Number(/(\d+)\.xml$/.exec(a)?.[1] ?? 0) - Number(/(\d+)\.xml$/.exec(b)?.[1] ?? 0) || (a < b ? -1 : 1);

/**
 * An OOXML or OpenDocument file's text, part by part, stopping once there is
 * more than TEXT_CHARS_MAX of it. Each part is inflated to at most `part`
 * bytes and all of them to `parts` bytes — bytes, not characters: UTF-8 text
 * of three bytes a character would otherwise pass three times the bound.
 */
export function officeDocumentText(zip, limits = { part: PART_MAX, parts: PARTS_MAX }) {
  const entries = zipEntries(zip);
  const names = [...entries.keys()];
  let budget = limits.parts, total = 0;
  const parts = [];
  const read = (name) => {
    const entry = entries.get(name);
    if (!entry || budget <= 0 || total > TEXT_CHARS_MAX) return undefined;
    const bytes = zipBytes(zip, entry, Math.min(limits.part, budget));
    budget -= bytes.length;
    return bytes.toString('utf8');
  };
  const add = (text) => { if (text?.trim()) { parts.push(text); total += text.length; } };
  if (entries.has('word/document.xml')) {
    const word = { text: ['w:t'], lines: ['w:p', 'w:br', 'w:cr'], tabs: ['w:tab'] };
    const extra = names.filter((name) => /^word\/(header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/.test(name)).sort(byNumber);
    for (const name of ['word/document.xml', ...extra]) add(xmlText(read(name) ?? '', word));
  } else if (entries.has('xl/workbook.xml')) {
    const shared = [];
    const strings = read('xl/sharedStrings.xml') ?? '';
    for (const item of strings.split(/<si>|<si\s[^>]*>/).slice(1)) shared.push(xmlText(item.split('</si>')[0], { text: ['t'], skip: ['rPh'] }));
    const sheetNames = [...(read('xl/workbook.xml') ?? '').matchAll(/<sheet\b[^>]*?\bname="([^"]*)"/g)].map((match) => decode(match[1]));
    names.filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name)).sort(byNumber).forEach((name, index) => {
      const xml = read(name);
      if (xml === undefined) return;
      const rows = [];
      for (const row of xml.split('</row>')) {
        const cells = [];
        for (const cell of row.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const type = /\bt="([^"]*)"/.exec(cell[1])?.[1], body = cell[2] ?? '';
          const value = /<v>([^<]*)<\/v>/.exec(body)?.[1];
          if (type === 's' && value !== undefined) cells.push(shared[Number(value)] ?? '');
          else if (type === 'inlineStr') cells.push(xmlText(body, { text: ['t'], skip: ['rPh'] }));
          else if (type === 'b') cells.push(value === '1' ? 'TRUE' : 'FALSE');
          else if (value !== undefined) cells.push(decode(value));
        }
        if (cells.length) rows.push(cells.join('\t'));
      }
      add(`${sheetNames[index] ? `${sheetNames[index]}\n` : ''}${rows.join('\n')}`);
    });
  } else if (entries.has('ppt/presentation.xml')) {
    const slide = { text: ['a:t'], lines: ['a:p', 'a:br'] };
    for (const name of names.filter((candidate) => /^ppt\/slides\/slide\d+\.xml$/.test(candidate)).sort(byNumber)) add(xmlText(read(name) ?? '', slide));
    for (const name of names.filter((candidate) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(candidate)).sort(byNumber)) add(xmlText(read(name) ?? '', slide));
  } else if (entries.has('content.xml')) {
    const content = read('content.xml') ?? '';
    const body = content.slice(Math.max(0, content.indexOf('<office:body')));
    // A spreadsheet's cell holds paragraphs too: there a row is a line and a cell a tab.
    const sheet = body.startsWith('<office:body') && /^<office:body[^>]*>\s*<office:spreadsheet/.test(body);
    add(xmlText(body, { lines: sheet ? ['table:table-row'] : ['text:p', 'text:h', 'table:table-row', 'text:line-break'], tabs: sheet ? ['table:table-cell'] : ['text:tab'],
      spaces: sheet ? ['text:p', 'text:s', 'text:line-break'] : ['text:s', 'table:table-cell'], skip: ['office:forms', 'text:tracked-changes', 'draw:image'] }));
  } else throw new Refusal('not an Office document this reads');
  return parts.join('\n\n');
}

/** ffmpeg's demuxer for a video's extension: a fixed list, so no file can choose a format that opens more URLs. */
const DEMUXERS = { mp4: 'mov', m4v: 'mov', mov: 'mov', qt: 'mov', '3gp': 'mov', webm: 'matroska', mkv: 'matroska', avi: 'avi', ogv: 'ogg',
  mpg: 'mpeg', mpeg: 'mpeg', mts: 'mpegts', m2ts: 'mpegts', wmv: 'asf' };

/** A frame of a video (about a second in), read by ranges through the app's source socket; its length, size and when it was recorded. */
async function video(dir, name, source) {
  const format = DEMUXERS[extensionOf(name)];
  if (!format) throw new Refusal(`not a video this reads: .${extensionOf(name)}`);
  const bridge = await bridgeToSocket(source);
  try {
    const url = `http://127.0.0.1:${bridge.port}/source`;
    const reading = ['-protocol_whitelist', 'http,tcp', '-seekable', '1', '-multiple_requests', '1', '-f', format];
    const probe = await run('ffprobe', ['-v', 'error', ...reading, '-show_entries', 'format=duration:format_tags=creation_time:stream=codec_type,width,height:stream_side_data=rotation:stream_tags=rotate',
      '-of', 'json', url], { cwd: dir, limits: LIMITS.ffmpeg });
    const facts = JSON.parse(probe.stdout || '{}');
    const stream = (facts.streams ?? []).find((candidate) => candidate.codec_type === 'video');
    if (!stream) throw new Refusal('no picture in this video');
    const duration = Number(facts.format?.duration);
    const at = Number.isFinite(duration) && duration > 3 ? 1 : 0;
    await run('ffmpeg', ['-v', 'error', '-nostdin', ...reading, '-ss', String(at), '-i', url, '-frames:v', '1', '-an', '-sn', '-dn',
      '-vf', `scale=${THUMB * 2}:${THUMB * 2}:force_original_aspect_ratio=decrease`, '-f', 'image2', '-c:v', 'png', 'frame.png'], { cwd: dir, limits: LIMITS.ffmpeg });
    await run('vipsthumbnail', ['frame.png', '--size', `${THUMB}x${THUMB}`, '-o', 'thumb.webp[Q=78,strip]'], { cwd: dir, limits: LIMITS.vips, env: vipsEnv });
    let width = Number(stream.width), height = Number(stream.height);
    const rotation = Math.abs(Number(stream.side_data_list?.find((data) => data.rotation !== undefined)?.rotation ?? stream.tags?.rotate ?? 0));
    if (rotation === 90 || rotation === 270) [width, height] = [height, width];
    const created = Date.parse(facts.format?.tags?.creation_time ?? '');
    return { outputs: { thumb: 'thumb.webp' }, bytesRead: bridge.bytes(), meta: {
      ...(width > 0 && height > 0 ? { width, height } : {}), ...(Number.isFinite(duration) ? { duration: Math.round(duration * 10) / 10 } : {}),
      ...(Number.isFinite(created) && created > Date.UTC(1971, 0, 1) && created < Date.now() + 2 * 86_400_000 ? { taken: created } : {}) } };
  } finally { bridge.close(); }
}

/** A loopback port whose connections are carried to a Unix socket (the app's range server for this one file). */
function bridgeToSocket(socketPath) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const open = new Set();
    const server = net.createServer((client) => {
      const upstream = net.connect(socketPath);
      open.add(client); open.add(upstream);
      upstream.on('data', (chunk) => { bytes += chunk.length; });
      client.pipe(upstream).pipe(client);
      const end = () => { client.destroy(); upstream.destroy(); open.delete(client); open.delete(upstream); };
      client.on('error', end); upstream.on('error', end); client.on('close', end); upstream.on('close', end);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, bytes: () => bytes,
      close: () => { server.close(); for (const socket of open) socket.destroy(); } }));
  });
}

/** A file name's extension, as this host names its input (`in.<ext>`): letters and digits only. */
const extensionOf = (name) => { const extension = path.extname(String(name ?? '')).slice(1).toLowerCase(); return /^[a-z0-9]{1,8}$/.test(extension) ? extension : 'bin'; };

/** Copy the whole file from the app's source socket into `target`, refusing past `max` bytes; returns the bytes read. */
function fetchSource(source, target, max) {
  return new Promise((resolve, reject) => {
    const request = http.get({ socketPath: source, path: '/source', headers: { connection: 'close' } }, (response) => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error(`the app's source answered ${response.statusCode}`)); return; }
      let bytes = 0;
      response.on('data', (chunk) => { bytes += chunk.length; if (bytes > max) response.destroy(new Refusal('too large to preview')); });
      pipeline(response, fs.createWriteStream(target, { mode: 0o600 })).then(() => resolve(bytes), reject);
    });
    request.on('error', reject);
  });
}

/** What each op makes from the file copied in (`input`), by name: a video is read by ranges instead (below). */
const OPS = {
  image: (dir, input) => image(dir, input, { preview: false }),
  heic: (dir, input) => image(dir, input, { preview: true }),
  pdf: (dir, input) => pdf(dir, input),
  office: (dir, input) => office(dir, input),
  'pdf-text': (dir, input) => pdfText(dir, input),
  'office-text': (dir, input) => officeText(dir, input),
  ocr: (dir, input, started) => ocr(dir, input, started),
};
/** OCR may read for OCR_BUDGET_MS, then finishes the page in hand: its job's deadline is that much longer. */
const deadlineOf = (op, timeoutMs) => op === 'ocr' ? timeoutMs + OCR_BUDGET_MS : timeoutMs;

/**
 * One request, in a job directory of its own under `scratch`: the input
 * comes from the app's `source` socket directly in `root`, nothing else is
 * reachable. It ends by its deadline whatever its tools do (every one still
 * running is killed), or as soon as `signal` aborts (the app hung up: it
 * stopped, or gave up), and what it sends back is at most JOB_OUTPUT_MAX:
 * past either, the file is refused. Returns the outputs as files of the job
 * directory, for `serve` to stream, and `cleanup`, which removes it.
 */
export async function handle(request, { root, scratch, timeoutMs = JOB_TIMEOUT_MS, signal }) {
  if (request.op === 'ping') return { meta: { tools: tools() }, outputs: [], cleanup: () => {} };
  const name = String(request.source ?? '');
  if (!SOURCE.test(name)) throw new Error('no such source');
  if (request.op !== 'video' && !Object.hasOwn(OPS, request.op)) throw new Unknown(`unknown op ${String(request.op).slice(0, 40)}`);
  const source = path.join(root, name);
  const dir = fs.mkdtempSync(path.join(scratch, 'job-'));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  const job = { expired: false, kills: new Set() };
  active.set(dir, job);
  const started = Date.now();
  const deadline = deadlineOf(request.op, timeoutMs);
  let timer, abandon;
  try {
    const convert = async () => {
      if (request.op === 'video') return video(dir, String(request.name ?? ''), source);
      const input = `in.${extensionOf(request.name)}`;
      const bytesRead = await fetchSource(source, path.join(dir, input), Math.min(INPUT_MAX, Number(request.size) >= 0 ? Number(request.size) : INPUT_MAX));
      if (job.expired) throw new Refusal('took longer than this server allows');
      return { ...await OPS[request.op](dir, input, started), bytesRead };
    };
    const end = (error) => { job.expired = true; for (const kill of job.kills) kill(); return error; };
    const result = await Promise.race([convert(), new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(end(new Refusal(`took longer than ${Math.round(deadline / 1000)} s`))), deadline);
      abandon = () => reject(end(new Error('the app hung up')));
      if (signal?.aborted) abandon(); else signal?.addEventListener('abort', abandon);
    })]);
    const outputs = [];
    let total = 0;
    for (const [variant, file] of Object.entries(result.outputs)) {
      const at = path.join(dir, path.basename(file));
      const stat = fs.lstatSync(at, { throwIfNoEntry: false });
      if (!stat?.isFile()) throw new Error(`no output ${file}`);
      total += stat.size;
      outputs.push({ variant, file: at, bytes: stat.size });
    }
    if (total > JOB_OUTPUT_MAX) throw new Refusal('its preview would be too large');
    return { meta: result.meta, outputs, ...(typeof result.bytesRead === 'number' ? { bytesRead: result.bytesRead } : {}), cleanup };
  } catch (error) {
    cleanup();
    throw error;
  } finally {
    clearTimeout(timer);
    if (abandon) signal?.removeEventListener('abort', abandon);
    active.delete(dir);
  }
}

/** Which converters this host has. */
export function tools() {
  const has = (name) => PATHS.some((dir) => fs.existsSync(path.join(dir, name)));
  return { vips: has('vipsthumbnail') && has('vipsheader'), pdf: has('pdftoppm') && has('pdfinfo'), office: has('soffice'), video: has('ffmpeg') && has('ffprobe'),
    text: has('pdftotext'), ocr: has('tesseract'),
    // pdf-text tells how many pages have no text layer (`textless`): an app asks before it relies on that.
    textPages: true };
}

/** Serve requests on `socket` (its directory is the shared root), `concurrency` at a time (the rest wait), each in a job directory under `scratch`. */
export function serve({ socket, scratch, concurrency = 2 }) {
  const root = path.dirname(socket);
  let running = 0;
  const waiting = [];
  const slot = () => running < concurrency ? (running++, Promise.resolve()) : new Promise((resolve) => waiting.push(resolve));
  const release = () => { const next = waiting.shift(); if (next) next(); else running--; };
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  // Whatever a job left in scratch when this host last stopped.
  fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
  for (const entry of fs.readdirSync(scratch)) fs.rmSync(path.join(scratch, entry), { recursive: true, force: true });
  fs.rmSync(socket, { force: true });
  const server = net.createServer((connection) => {
    let line = '';
    connection.setEncoding('utf8');
    connection.on('error', () => {});
    connection.on('data', async (chunk) => {
      line += chunk;
      if (line.length > 65_536) { connection.destroy(); return; }
      if (!line.includes('\n')) return;
      connection.removeAllListeners('data');
      // The app hanging up (it stopped, or gave up on this job) ends the job's tools: nobody is waiting for them.
      const hungUp = new AbortController();
      connection.on('close', () => hungUp.abort());
      let answer, result;
      await slot();
      try {
        if (hungUp.signal.aborted) throw new Error('the app hung up');
        result = await handle(JSON.parse(line.slice(0, line.indexOf('\n'))), { root, scratch, signal: hungUp.signal });
        answer = { ok: true, meta: result.meta, outputs: result.outputs.map(({ variant, bytes }) => ({ variant, bytes })),
          ...(result.bytesRead !== undefined ? { bytesRead: result.bytesRead } : {}) };
      } catch (error) {
        answer = { ok: false, refused: error instanceof Refusal, ...(error instanceof Unknown ? { unknown: true } : {}), error: error instanceof Error ? error.message : String(error) };
      } finally { release(); }
      try {
        connection.write(`${JSON.stringify(answer)}\n`);
        for (const output of result?.outputs ?? []) await pipeline(fs.createReadStream(output.file), connection, { end: false });
        connection.end();
      } catch { connection.destroy(); } finally { result?.cleanup(); }
    });
  });
  server.listen(socket, () => { fs.chmodSync(socket, 0o600); process.stdout.write(`converter host ready ${JSON.stringify(tools())}\n`); });
  return server;
}

/** Ask a running host whether it answers (the deriver container's healthcheck). */
function ping(socket) {
  return new Promise((resolve) => {
    const connection = net.connect(socket);
    let text = '';
    const timer = setTimeout(() => { connection.destroy(); resolve(false); }, 5_000);
    connection.setEncoding('utf8');
    connection.on('connect', () => connection.write(`${JSON.stringify({ op: 'ping' })}\n`));
    connection.on('data', (chunk) => { text += chunk; });
    connection.on('error', () => { clearTimeout(timer); resolve(false); });
    connection.on('end', () => { clearTimeout(timer); try { resolve(JSON.parse(text).ok === true); } catch { resolve(false); } });
  });
}

/** Answer byte ranges (and whole GETs) of `bytes` on a source socket in `root`, as the app does; returns its name and a close. */
async function sourceOf(root, bytes) {
  const name = `src-${(await import('node:crypto')).randomBytes(12).toString('hex')}.sock`;
  const server = http.createServer((req, res) => {
    const match = /bytes=(\d+)-(\d*)/.exec(String(req.headers.range ?? ''));
    const start = match ? Number(match[1]) : 0, end = match?.[2] ? Math.min(Number(match[2]), bytes.length - 1) : bytes.length - 1;
    res.writeHead(match ? 206 : 200, { 'content-length': end - start + 1, 'accept-ranges': 'bytes', ...(match ? { 'content-range': `bytes ${start}-${end}/${bytes.length}` } : {}) });
    res.end(bytes.subarray(start, end + 1));
  });
  await new Promise((resolve) => server.listen(path.join(root, name), resolve));
  return { name, close: () => server.close() };
}

/**
 * Convert one made-up file of each kind with the tools this host has (the
 * deriver image runs it when it is built, so an image whose converters do not
 * work is never started). Prints each kind's time; fails on the first error.
 */
async function selfTest() {
  const { execFileSync } = await import('node:child_process');
  const os = await import('node:os');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'deriver-self-test-'));
  const root = path.join(base, 'root'), scratch = path.join(base, 'scratch');
  fs.mkdirSync(root); fs.mkdirSync(scratch);
  const has = tools();
  const timed = async (kind, op, name, bytes) => {
    const source = await sourceOf(root, bytes);
    const started = Date.now();
    try {
      const result = await handle({ op, source: source.name, name, size: bytes.length }, { root, scratch });
      result.cleanup();
      if (!result.outputs.some((output) => output.variant === 'thumb' && output.bytes > 0)) throw new Error(`${kind}: no thumbnail`);
      process.stdout.write(`${kind}: ${Date.now() - started} ms ${JSON.stringify(result.meta)}\n`);
    } finally { source.close(); }
  };
  try {
    if (!has.vips) throw new Error('no libvips tools');
    execFileSync('vips', ['black', path.join(base, 'in.png'), '320', '240']);
    await timed('image', 'image', 'in.png', fs.readFileSync(path.join(base, 'in.png')));
    if (has.pdf)
      await timed('pdf', 'pdf', 'in.pdf', Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n'));
    if (has.office && has.pdf) await timed('office', 'office', 'in.rtf', Buffer.from('{\\rtf1\\ansi A document.\\par}'));
    if (has.video) {
      const file = path.join(base, 'clip.mp4');
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10', '-t', '3', '-pix_fmt', 'yuv420p', file]);
      await timed('video', 'video', 'clip.mp4', fs.readFileSync(file));
    }
    // Text for search: a PDF's text layer, an Office file through LibreOffice and its XML, OCR of a picture of words.
    const read = async (kind, op, name, bytes, word) => {
      const source = await sourceOf(root, bytes);
      const started = Date.now();
      try {
        const result = await handle({ op, source: source.name, name, size: bytes.length }, { root, scratch });
        const text = result.outputs.find((output) => output.variant === 'text');
        const words = text ? fs.readFileSync(text.file, 'utf8') : '';
        result.cleanup();
        if (!words.includes(word)) throw new Error(`${kind}: no "${word}" in ${JSON.stringify(words.slice(0, 80))}`);
        process.stdout.write(`${kind}: ${Date.now() - started} ms ${JSON.stringify(result.meta)}\n`);
      } finally { source.close(); }
    };
    if (has.text) await read('pdf text', 'pdf-text', 'in.pdf', Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Resources<</Font<</F1 4 0 R>>>>/Contents 5 0 R>>endobj 4 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj 5 0 obj<</Length 45>>stream\nBT /F1 18 Tf 20 100 Td (Zebra crossing) Tj ET\nendstream endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n'), 'Zebra');
    if (has.office) await read('office text', 'office-text', 'in.rtf', Buffer.from('{\\rtf1\\ansi Zebra crossing.\\par}'), 'Zebra');
    if (has.ocr) {
      execFileSync('vips', ['text', path.join(base, 'words.png'), 'Zebra crossing', '--dpi', '300']);
      execFileSync('vips', ['invert', path.join(base, 'words.png'), path.join(base, 'dark.png')]);
      execFileSync('vips', ['embed', path.join(base, 'dark.png'), path.join(base, 'page.png'), '60', '60', '600', '200', '--extend', 'white']);
      await read('ocr', 'ocr', 'page.png', fs.readFileSync(path.join(base, 'page.png')), 'Zebra');
    }
    process.stdout.write(`converters work: ${JSON.stringify(has)}\n`);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const arg = (name) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : undefined; };
  const socket = arg('socket') ?? process.env.KARMAX_DERIVE_SOCKET;
  const scratch = arg('scratch') ?? process.env.KARMAX_DERIVE_SCRATCH;
  // The child officeText runs (bounded by prlimit and its own heap): one Office file's text, from its XML parts, into a file.
  if (process.argv[2] === '--office-text') {
    try { fs.writeFileSync(process.argv[4], officeDocumentText(fs.readFileSync(process.argv[3]))); process.exit(0); }
    catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exit(error instanceof Refusal ? 3 : 1); }
  }
  if (process.argv.includes('--self-test')) await selfTest().then(() => process.exit(0), (error) => { process.stderr.write(`self-test failed: ${error.message}\n`); process.exit(1); });
  if (process.argv.includes('--ping')) process.exit(socket && await ping(socket) ? 0 : 1);
  if (!socket || !scratch) { process.stderr.write('usage: converter-host.mjs --socket <path> --scratch <dir> | --ping | --self-test\n'); process.exit(2); }
  serve({ socket, scratch, concurrency: Number(arg('concurrency') ?? process.env.KARMAX_DERIVE_CONCURRENCY ?? 2) });
  // A host started for one app ends with it: its stdin is the app's pipe (a pid would not do: the host may be in a process namespace of its own).
  if (process.env.KARMAX_DERIVE_PARENT) { process.stdin.on('end', () => process.exit(0)); process.stdin.on('error', () => process.exit(0)); process.stdin.resume(); }
}
