import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform, type Readable } from 'node:stream';
import {
  DeriveRefusal, MEDIA_DERIVER, MEDIA_MAX_BYTES, MEDIA_VARIANTS, mediaKind, type DeriverSpec, type MediaMeta,
} from '../../domain/derivatives.js';
import type { OpenedFile } from '../project-files.js';
import type { Converters, ConversionOp } from './converters.js';

/**
 * How a deriver runs (the other half of src/domain/derivatives.ts's
 * DeriverSpec): given the file opened where it was seen, it returns objects
 * to keep and metadata. The worker stores the objects under `derived/` and
 * records them; a deriver that keeps its result elsewhere (C5's text in its
 * own table) returns none.
 */
export interface DeriveInput {
  organizationId: string;
  source: string;
  projectId: string;
  /** Where the bytes were seen: a data attachment id, or a repository's name (C5: whether a place's contents are indexed). */
  place: string;
  name: string;
  /** The file, open: its stream from byte 0, and (data read natively) any byte range without reading what is before it. */
  file: OpenedFile;
  converters: Converters;
}
export interface DeriveOutput {
  objects: Array<{ variant: string; data: Buffer; type: string }>;
  meta?: Record<string, unknown>;
  /** What was read of the file (a video's ranges, a picture's bytes): measured, never more than needed. */
  bytesRead?: number;
}
export interface Deriver extends DeriverSpec {
  /** Whether it needs the converter host: without one (or while it is down) its jobs wait. A text extractor does not. */
  converters?: boolean;
  derive(input: DeriveInput): Promise<DeriveOutput>;
}

/** The most a job's outputs may be, read back into the app (the host refuses past it too). */
const OUTPUTS_MAX = 256 * 2 ** 20;

const OPS: Record<NonNullable<ReturnType<typeof mediaKind>>, ConversionOp> = { image: 'image', heic: 'heic', pdf: 'pdf', video: 'video', office: 'office' };

/** Thumbnails, previews and photo facts, from the converter host (C4). */
export const mediaDeriver: Deriver = {
  ...MEDIA_DERIVER,
  converters: true,
  async derive({ name, file, converters }): Promise<DeriveOutput> {
    const kind = mediaKind(name);
    if (!kind) throw new DeriveRefusal(`no preview for ${path.extname(name) || 'this kind of file'}`);
    const tools = await converters.start();
    const needs = kind === 'video' ? tools.video && tools.vips : kind === 'office' ? tools.office && tools.pdf && tools.vips : kind === 'pdf' ? tools.pdf && tools.vips : tools.vips;
    if (!needs) throw new Error(`this server has no converter for ${kind} files`);
    const job = await converters.job();
    try {
      let bytesRead = 0;
      let result;
      if (kind === 'video') {
        const server = await serveRanges(path.join(job.dir, 'source.sock'), file, (bytes) => { bytesRead += bytes; });
        try { result = await converters.convert('video', job, { name }); }
        finally { await server.close(); }
      } else {
        if (file.size > MEDIA_MAX_BYTES[kind]) throw new DeriveRefusal('too large to preview');
        const input = `in.${path.extname(name).slice(1).toLowerCase()}`;
        bytesRead = await writeBounded(file.stream, path.join(job.dir, input), MEDIA_MAX_BYTES[kind]);
        result = await converters.convert(OPS[kind], job, { input });
      }
      const objects: DeriveOutput['objects'] = [];
      let left = OUTPUTS_MAX;
      const read = async (file: string) => {
        const target = path.join(job.dir, path.basename(file));
        const stat = await fs.promises.lstat(target);
        if (!stat.isFile() || stat.size > left) throw new DeriveRefusal('its preview would be too large');
        left -= stat.size;
        return fs.promises.readFile(target);
      };
      if (result.outputs.thumb) objects.push({ variant: MEDIA_VARIANTS.thumb, data: await read(result.outputs.thumb), type: 'image/webp' });
      if (result.outputs.preview)
        objects.push(kind === 'office'
          ? { variant: MEDIA_VARIANTS.previewPdf, data: await read(result.outputs.preview), type: 'application/pdf' }
          : { variant: MEDIA_VARIANTS.previewImage, data: await read(result.outputs.preview), type: 'image/jpeg' });
      const meta: MediaMeta = { kind, ...pick(result.meta) };
      return { objects, meta: meta as unknown as Record<string, unknown>, bytesRead };
    } finally {
      file.stop();
      job.cleanup();
    }
  },
};

/** The facts the host may report, as numbers or the preview's kind. */
function pick(meta: Record<string, unknown>): Partial<MediaMeta> {
  const out: Partial<MediaMeta> = {};
  for (const key of ['width', 'height', 'taken', 'duration', 'pages'] as const)
    if (typeof meta[key] === 'number' && Number.isFinite(meta[key])) out[key] = meta[key];
  if (meta.preview === 'jpeg' || meta.preview === 'pdf') out.preview = meta.preview;
  return out;
}

/** Write a stream to a file, refusing past `max` bytes; returns the bytes written. */
async function writeBounded(stream: Readable, target: string, max: number): Promise<number> {
  let written = 0;
  await pipeline(stream, new Transform({ transform(chunk: Buffer, _encoding, done) {
    written += chunk.length;
    if (written > max) done(new DeriveRefusal('too large to preview'));
    else done(null, chunk);
  } }), fs.createWriteStream(target, { mode: 0o600 }));
  return written;
}

/**
 * An HTTP server on a Unix socket answering byte ranges of one file — what
 * the converter host's bridge gives ffmpeg. A file read natively serves each
 * range from only the blobs covering it; one without ranges (a Git blob) is
 * kept in a temporary file first, at most 2 GiB.
 */
async function serveRanges(socket: string, file: OpenedFile, counted: (bytes: number) => void): Promise<{ close: () => Promise<void> }> {
  let local: string | undefined;
  if (!file.range) {
    local = `${socket}.bytes`;
    await writeBounded(file.stream, local, 2 * 2 ** 30);
  }
  const size = file.size;
  const open = new Set<http.ServerResponse>();
  const server = http.createServer((req, res) => {
    open.add(res);
    res.on('close', () => open.delete(res));
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    let start = 0, end = size - 1;
    if (match && (match[1] || match[2])) {
      if (match[1]) { start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1; }
      else { start = Math.max(0, size - Number(match[2])); }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
    if (start > end || start >= size) { res.writeHead(416, { 'content-range': `bytes */${size}` }).end(); return; }
    res.writeHead(match ? 206 : 200, { 'accept-ranges': 'bytes', 'content-length': String(end - start + 1), 'content-type': 'application/octet-stream',
      ...(match ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}) });
    if (req.method === 'HEAD') { res.end(); return; }
    void (async () => {
      const part = local ? { stream: fs.createReadStream(local, { start, end }) as Readable, stop: () => {} } : await file.range!(start, end);
      part.stream.on('data', (chunk: Buffer) => counted(chunk.length));
      res.on('close', () => part.stop());
      await pipeline(part.stream, res).catch(() => part.stop());
    })().catch(() => res.destroy());
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, () => resolve()); });
  return { close: () => new Promise((resolve) => {
    for (const res of open) res.destroy();
    server.close(() => resolve());
    if (local) fs.rmSync(local, { force: true });
  }) };
}

/** Every deriver that runs here, by name (src/domain/derivatives.ts DERIVERS lists their specs). */
export const DERIVER_IMPLEMENTATIONS: Readonly<Record<string, Deriver>> = { [mediaDeriver.name]: mediaDeriver };
