#!/usr/bin/env node
/**
 * The converter host (wiki features/project-files § Thumbnails and previews):
 * the only process that runs converters on people's files. Plain Node, no
 * dependencies, so it runs beside the app (a child, in its own network
 * namespace when the kernel allows) or alone in a container with no network
 * (deploy: a `deriver` service). The app talks to it over a Unix socket in
 * a directory both can reach:
 *
 *   request  (one JSON line per connection) {op, dir, input?, name?, size?, format?}
 *   response (one JSON line)                {ok: true, outputs: {variant: file}, meta} | {ok: false, refused?: true, error}
 *
 * `dir` is a job directory under the shared root, made by the app, holding
 * the input (`input`, a file the app wrote) or, for a video, `source.sock`:
 * an HTTP server of the app answering byte ranges of the file, which this
 * host bridges to a loopback port for ffmpeg — so a video is read by ranges,
 * never whole. Outputs are written into the same directory.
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
import net from 'node:net';
import path from 'node:path';

const MiB = 2 ** 20;
/** Per tool: wall clock (ms), address space and CPU seconds. */
export const LIMITS = {
  vips: { timeoutMs: 60_000, memory: 2048 * MiB, cpu: 60 },
  pdf: { timeoutMs: 60_000, memory: 1536 * MiB, cpu: 60 },
  office: { timeoutMs: 120_000, memory: 4096 * MiB, cpu: 120 },
  ffmpeg: { timeoutMs: 60_000, memory: 2048 * MiB, cpu: 60 },
};
/** One file a converter may write, and everything one job may leave for the app to read. */
const OUTPUT_MAX = 512 * MiB;
export const JOB_OUTPUT_MAX = 256 * MiB;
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

/** An Office document as a PDF (its preview), and that PDF's first page as the thumbnail. */
async function office(dir, input) {
  const profile = path.join(dir, 'lo-profile');
  fs.mkdirSync(path.join(profile, 'user'), { recursive: true });
  fs.writeFileSync(path.join(profile, 'user', 'registrymodifications.xcu'), OFFICE_PROFILE);
  fs.mkdirSync(path.join(dir, 'out'));
  await run('soffice', [`-env:UserInstallation=file://${profile}`, '--headless', '--invisible', '--norestore', '--nolockcheck', '--nodefault', '--nologo',
    '--nofirststartwizard', '--convert-to', 'pdf', '--outdir', 'out', input], { cwd: dir, limits: LIMITS.office,
    env: { SAL_USE_VCLPLUGIN: 'svp', JAVA_HOME: '/nonexistent' } });
  const converted = path.join('out', `${path.parse(input).name}.pdf`);
  if (!fs.existsSync(path.join(dir, converted))) throw new Refusal('LibreOffice made no PDF of it');
  fs.renameSync(path.join(dir, converted), path.join(dir, 'preview.pdf'));
  const first = await pdf(dir, 'preview.pdf');
  return { outputs: { ...first.outputs, preview: 'preview.pdf' }, meta: { ...first.meta, preview: 'pdf' } };
}

/** ffmpeg's demuxer for a video's extension: a fixed list, so no file can choose a format that opens more URLs. */
const DEMUXERS = { mp4: 'mov', m4v: 'mov', mov: 'mov', qt: 'mov', '3gp': 'mov', webm: 'matroska', mkv: 'matroska', avi: 'avi', ogv: 'ogg',
  mpg: 'mpeg', mpeg: 'mpeg', mts: 'mpegts', m2ts: 'mpegts', wmv: 'asf' };

/** A frame of a video (about a second in), read by ranges through the app's `source.sock`; its length, size and when it was recorded. */
async function video(dir, name) {
  const extension = path.extname(name).slice(1).toLowerCase();
  const format = DEMUXERS[extension];
  if (!format) throw new Refusal(`not a video this reads: .${extension}`);
  const bridge = await bridgeToSocket(path.join(dir, 'source.sock'));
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

/**
 * One request: its job directory must be a direct child of the root (nothing
 * else is reachable). It ends by `JOB_TIMEOUT_MS` whatever its tools do (every
 * one still running is killed), and what it leaves to read is at most
 * `JOB_OUTPUT_MAX`: past either, the file is refused.
 */
export async function handle(root, request, { timeoutMs = JOB_TIMEOUT_MS } = {}) {
  if (request.op === 'ping') return { outputs: {}, meta: { tools: tools() } };
  const dir = path.resolve(root, String(request.dir ?? ''));
  if (path.dirname(dir) !== path.resolve(root) || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error('no such job directory');
  const input = typeof request.input === 'string' && /^in\.[a-z0-9]{1,8}$/.test(request.input) ? request.input : undefined;
  const convert = () => {
    switch (request.op) {
      case 'image': return image(dir, need(input), { preview: false });
      case 'heic': return image(dir, need(input), { preview: true });
      case 'pdf': return pdf(dir, need(input));
      case 'office': return office(dir, need(input));
      case 'video': return video(dir, String(request.name ?? ''));
      default: throw new Error(`unknown op ${request.op}`);
    }
  };
  const job = { expired: false, kills: new Set() };
  active.set(dir, job);
  let timer;
  try {
    const result = await Promise.race([convert(), new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        job.expired = true;
        for (const kill of job.kills) kill();
        reject(new Refusal(`took longer than ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
    })]);
    let bytes = 0;
    for (const file of Object.values(result.outputs)) {
      const stat = fs.lstatSync(path.join(dir, path.basename(file)), { throwIfNoEntry: false });
      if (!stat?.isFile()) throw new Error(`no output ${file}`);
      bytes += stat.size;
    }
    if (bytes > JOB_OUTPUT_MAX) throw new Refusal('its preview would be too large');
    return result;
  } finally {
    clearTimeout(timer);
    active.delete(dir);
  }
}
const need = (input) => { if (!input) throw new Error('no input'); return input; };

/** Which converters this host has. */
export function tools() {
  const has = (name) => PATHS.some((dir) => fs.existsSync(path.join(dir, name)));
  return { vips: has('vipsthumbnail') && has('vipsheader'), pdf: has('pdftoppm') && has('pdfinfo'), office: has('soffice'), video: has('ffmpeg') && has('ffprobe') };
}

/** Serve requests on `socket`, `concurrency` at a time (the rest wait). */
export function serve({ socket, root, concurrency = 2 }) {
  let running = 0;
  const waiting = [];
  const slot = () => running < concurrency ? (running++, Promise.resolve()) : new Promise((resolve) => waiting.push(resolve));
  const release = () => { const next = waiting.shift(); if (next) next(); else running--; };
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.rmSync(socket, { force: true });
  const server = net.createServer((connection) => {
    let line = '';
    connection.setEncoding('utf8');
    connection.on('error', () => {});
    connection.on('data', async (chunk) => {
      line += chunk;
      if (!line.includes('\n') || line.length > 65_536) return;
      connection.removeAllListeners('data');
      let answer;
      await slot();
      try {
        const result = await handle(root, JSON.parse(line.slice(0, line.indexOf('\n'))));
        answer = { ok: true, ...result };
      } catch (error) {
        answer = { ok: false, refused: error instanceof Refusal, error: error instanceof Error ? error.message : String(error) };
      } finally { release(); }
      connection.end(`${JSON.stringify(answer)}\n`);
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

/**
 * Convert one made-up file of each kind with the tools this host has (the
 * deriver image runs it when it is built, so an image whose converters do not
 * work is never started). Prints each kind's time; fails on the first error.
 */
async function selfTest() {
  const { execFileSync } = await import('node:child_process');
  const os = await import('node:os');
  const http = await import('node:http');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deriver-self-test-'));
  const job = (name) => { const dir = path.join(root, name); fs.mkdirSync(dir); return dir; };
  const has = tools();
  const timed = async (kind, run) => { const started = Date.now(); const result = await run(); process.stdout.write(`${kind}: ${Date.now() - started} ms ${JSON.stringify(result.meta)}\n`); };
  try {
    if (!has.vips) throw new Error('no libvips tools');
    const image = job('image');
    execFileSync('vips', ['black', path.join(image, 'in.png'), '320', '240']);
    await timed('image', () => handle(root, { op: 'image', dir: 'image', input: 'in.png' }));
    if (has.pdf) {
      const pdfDir = job('pdf');
      fs.writeFileSync(path.join(pdfDir, 'in.pdf'), '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
      await timed('pdf', () => handle(root, { op: 'pdf', dir: 'pdf', input: 'in.pdf' }));
    }
    if (has.office && has.pdf) {
      const office = job('office');
      fs.writeFileSync(path.join(office, 'in.rtf'), '{\\rtf1\\ansi A document.\\par}');
      await timed('office', () => handle(root, { op: 'office', dir: 'office', input: 'in.rtf' }));
    }
    if (has.video) {
      const video = job('video');
      const file = path.join(root, 'clip.mp4');
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10', '-t', '3', '-pix_fmt', 'yuv420p', file]);
      const bytes = fs.readFileSync(file);
      const server = http.createServer((req, res) => {
        const match = /bytes=(\d+)-(\d*)/.exec(String(req.headers.range ?? ''));
        const start = match ? Number(match[1]) : 0, end = match?.[2] ? Math.min(Number(match[2]), bytes.length - 1) : bytes.length - 1;
        res.writeHead(match ? 206 : 200, { 'content-length': end - start + 1, 'accept-ranges': 'bytes', ...(match ? { 'content-range': `bytes ${start}-${end}/${bytes.length}` } : {}) });
        res.end(bytes.subarray(start, end + 1));
      });
      await new Promise((resolve) => server.listen(path.join(video, 'source.sock'), resolve));
      try { await timed('video', () => handle(root, { op: 'video', dir: 'video', name: 'clip.mp4' })); } finally { server.close(); }
    }
    process.stdout.write(`converters work: ${JSON.stringify(has)}\n`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const arg = (name) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : undefined; };
  const socket = arg('socket') ?? process.env.KARMAX_DERIVE_SOCKET;
  const root = arg('root') ?? process.env.KARMAX_DERIVE_DIR;
  if (process.argv.includes('--self-test')) await selfTest().then(() => process.exit(0), (error) => { process.stderr.write(`self-test failed: ${error.message}\n`); process.exit(1); });
  if (process.argv.includes('--ping')) process.exit(socket && await ping(socket) ? 0 : 1);
  if (!socket || !root) { process.stderr.write('usage: converter-host.mjs --socket <path> --root <dir> | --ping | --self-test\n'); process.exit(2); }
  serve({ socket, root, concurrency: Number(arg('concurrency') ?? process.env.KARMAX_DERIVE_CONCURRENCY ?? 2) });
  // A host started for one app ends with it: its stdin is the app's pipe (a pid would not do: the host may be in a process namespace of its own).
  if (process.env.KARMAX_DERIVE_PARENT) { process.stdin.on('end', () => process.exit(0)); process.stdin.on('error', () => process.exit(0)); process.stdin.resume(); }
}
