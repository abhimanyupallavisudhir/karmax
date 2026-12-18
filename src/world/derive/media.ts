import path from 'node:path';
import {
  DeriveRefusal, MEDIA_DERIVER, MEDIA_MAX_BYTES, MEDIA_VARIANTS, mediaKind, type DeriverSpec, type MediaMeta,
} from '../../domain/derivatives.js';
import type { OpenedFile } from '../project-files.js';
import { held, type Converters, type ConversionOp } from './converters.js';
import { TEXT_EXTRACTORS } from './text.js';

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
  /** This server is stopping: a conversion hangs up (the job runs again later, no attempt counted). */
  signal?: AbortSignal;
}
export interface DeriveOutput {
  objects: Array<{ variant: string; data: Buffer; type: string }>;
  meta?: Record<string, unknown>;
  /** An extractor's text for search: kept in `file_texts` with the record, in one transaction (empty: nothing kept). */
  text?: { text: string; truncated?: boolean };
  /** What was read of the file (a video's ranges, a picture's bytes): measured, never more than needed. */
  bytesRead?: number;
}
export interface Deriver extends DeriverSpec {
  /** Whether it needs the converter host: without one (or while it is down) its jobs wait. A text extractor does not. */
  converters?: boolean;
  /**
   * Jobs the worker claims at once (one organization's, of this deriver),
   * opening a repository's files through one `git cat-file --batch`: for a
   * deriver whose work per file is small next to opening it (plain text).
   */
  batch?: number;
  derive(input: DeriveInput): Promise<DeriveOutput>;
}

const OPS: Record<NonNullable<ReturnType<typeof mediaKind>>, ConversionOp> = { image: 'image', heic: 'heic', pdf: 'pdf', video: 'video', office: 'office' };

/** Thumbnails, previews and photo facts, from the converter host (C4). Its bytes go to the host over a socket, and the outputs come back the same way. */
export const mediaDeriver: Deriver = {
  ...MEDIA_DERIVER,
  converters: true,
  async derive({ name, file: opened, converters, signal }): Promise<DeriveOutput> {
    const file = held(opened);
    try {
      const kind = mediaKind(name);
      if (!kind) throw new DeriveRefusal(`no preview for ${path.extname(name) || 'this kind of file'}`);
      const tools = await converters.start();
      const needs = kind === 'video' ? tools.video && tools.vips : kind === 'office' ? tools.office && tools.pdf && tools.vips : kind === 'pdf' ? tools.pdf && tools.vips : tools.vips;
      if (!needs) throw new Error(`this server has no converter for ${kind} files`);
      if (file.size > MEDIA_MAX_BYTES[kind]) throw new DeriveRefusal('too large to preview');
      const result = await converters.convert(OPS[kind], { name, size: file.size, stream: file.stream, ...(file.range ? { range: file.range } : {}) }, signal ? { signal } : {});
      const objects: DeriveOutput['objects'] = [];
      if (result.outputs.thumb) objects.push({ variant: MEDIA_VARIANTS.thumb, data: result.outputs.thumb, type: 'image/webp' });
      // A preview only of the kinds that have one, of the type the kind has: never what the host says it is.
      if (result.outputs.preview && kind === 'office') objects.push({ variant: MEDIA_VARIANTS.previewPdf, data: result.outputs.preview, type: 'application/pdf' });
      if (result.outputs.preview && kind === 'heic') objects.push({ variant: MEDIA_VARIANTS.previewImage, data: result.outputs.preview, type: 'image/jpeg' });
      const meta: MediaMeta = { kind, ...pick(result.meta) };
      if (meta.preview && !objects.some((object) => object.variant !== MEDIA_VARIANTS.thumb)) delete meta.preview;
      return { objects, meta: meta as unknown as Record<string, unknown>, bytesRead: result.bytesRead };
    } finally {
      file.stop();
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

/** Every deriver that runs here, by name (src/domain/derivatives.ts DERIVERS lists their specs). */
export const DERIVER_IMPLEMENTATIONS: Readonly<Record<string, Deriver>> = Object.fromEntries([mediaDeriver, ...TEXT_EXTRACTORS].map((deriver) => [deriver.name, deriver]));
