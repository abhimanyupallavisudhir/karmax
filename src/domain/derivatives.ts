/**
 * Derived files: what tavya makes from a file's bytes once, at write time —
 * thumbnails, previews, metadata (C4), later extracted text and OCR (C5) —
 * kept beside the file and served instead of re-reading it (wiki
 * planned/files-drive D10; features/project-files § Thumbnails and previews).
 *
 * The contract, in one place, so a new kind of derivation is one entry here
 * and one implementation beside src/world/derive/media.ts (DERIVER_IMPLEMENTATIONS), and no other code changes:
 *
 * - A **source** is a file's content, named by the identity its place already
 *   gives it: `d-<restic content identity>` for data, `g-<Git blob id>` for a
 *   repository. Within an organization the same bytes are derived once,
 *   wherever they are; across organizations never shared (a second tenant's
 *   instant thumbnail would tell it the first holds the same bytes).
 * - A **deriver** (`DeriverSpec`) says, from a file's name and size alone,
 *   whether it wants a file. Its `version` is part of what it made: raising it
 *   makes every source it accepts derivable again.
 * - A **job** (`derive_jobs`) is one (organization, source, deriver), with
 *   where the bytes were seen (project, place, path, version): enqueued in the
 *   transaction that records the change (`insertFileActivity`), or at a lower
 *   priority when a Grid or Photos view shows a file nobody derived yet.
 * - What a deriver makes is a **derived record** (`derived_files`): its
 *   objects in the object store under `derived/` (variant → key, bytes, type)
 *   and its metadata. Objects are tavya's cost, not the customer's quota.
 */

/** The priority classes, lowest first served: a write before a backfill. */
export const DERIVE_PRIORITY = { write: 0, backfill: 1 } as const;
export type DerivePriority = typeof DERIVE_PRIORITY[keyof typeof DERIVE_PRIORITY];

/** What a deriver may know of a file before reading it. */
export interface DeriveCandidate { name: string; size?: number }

export interface DeriverSpec {
  /** Stable name: part of the job's and the record's keys. */
  name: string;
  /** Raised when what it makes changes: older records are derived again. */
  version: number;
  /** Whether it wants this file — by name and size only (no bytes). */
  accepts(file: DeriveCandidate): boolean;
}

/** What a file is, for previews, by its extension. */
export type MediaKind = 'image' | 'heic' | 'pdf' | 'video' | 'office';

const MEDIA: Record<string, MediaKind> = {};
for (const extension of ['jpg', 'jpeg', 'jpe', 'jfif', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'avif']) MEDIA[extension] = 'image';
for (const extension of ['heic', 'heif', 'hif']) MEDIA[extension] = 'heic';
MEDIA.pdf = 'pdf';
for (const extension of ['mp4', 'm4v', 'mov', 'qt', 'webm', 'mkv', 'avi', '3gp', 'ogv', 'mpg', 'mpeg', 'mts', 'm2ts', 'wmv']) MEDIA[extension] = 'video';
for (const extension of ['doc', 'docx', 'odt', 'rtf', 'xls', 'xlsx', 'ods', 'ppt', 'pptx', 'odp']) MEDIA[extension] = 'office';

/** Largest file each kind is read whole for (a video is read by ranges, whatever its size). */
export const MEDIA_MAX_BYTES: Record<MediaKind, number> = {
  image: 200 * 2 ** 20, heic: 100 * 2 ** 20, pdf: 300 * 2 ** 20, video: Number.POSITIVE_INFINITY, office: 100 * 2 ** 20,
};

export function mediaKind(name: string): MediaKind | undefined {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? undefined : MEDIA[name.slice(dot + 1).toLowerCase()];
}

/** The thumbnail's longest side, in pixels (a tile is ≤ 240 CSS px: sharp at 2×). */
export const THUMB_SIZE = 512;
/** A HEIC preview's longest side: a JPEG any browser shows. */
export const PREVIEW_IMAGE_SIZE = 4096;

/** The variants the media deriver makes. `preview` exists for what a browser cannot show itself (HEIC, Office). */
export const MEDIA_VARIANTS = { thumb: `thumb-${THUMB_SIZE}.webp`, previewImage: `preview-${PREVIEW_IMAGE_SIZE}.jpg`, previewPdf: 'preview.pdf' } as const;

/** What the media deriver learns of a file (all optional: what the file tells). */
export interface MediaMeta {
  kind: MediaKind;
  /** As shown, after the EXIF orientation is applied. */
  width?: number;
  height?: number;
  /** When a photo or video was taken (EXIF DateTimeOriginal, a video's creation time), epoch ms. */
  taken?: number;
  /** A video's length, seconds. */
  duration?: number;
  /** A PDF's or converted document's pages. */
  pages?: number;
  /** What a browser should open instead of the file: `jpeg` (HEIC) or `pdf` (Office). */
  preview?: 'jpeg' | 'pdf';
}

export const MEDIA_DERIVER: DeriverSpec = {
  name: 'media',
  version: 1,
  accepts(file) {
    const kind = mediaKind(file.name);
    return !!kind && (file.size === undefined || (file.size > 0 && file.size <= MEDIA_MAX_BYTES[kind]));
  },
};

/** Every deriver; C5 adds its text extractor here. */
export const DERIVERS: readonly DeriverSpec[] = [MEDIA_DERIVER];

export function deriverNamed(name: string, registry: readonly DeriverSpec[] = DERIVERS): DeriverSpec | undefined {
  return registry.find((deriver) => deriver.name === name);
}

/** A source's name from where it lives: data content identity or Git blob id (each hex). */
export function derivedSource(kind: 'data' | 'git', id: string): string | undefined {
  return /^[0-9a-f]{16,64}$/.test(id) ? `${kind === 'data' ? 'd' : 'g'}-${id}` : undefined;
}

export function isDerivedSource(value: string): boolean { return /^[dg]-[0-9a-f]{16,64}$/.test(value); }

/** Where a derived object is kept: its organization's prefix, then the source, then the variant. */
export function derivedObjectKey(organizationId: string, source: string, variant: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(organizationId) || !isDerivedSource(source) || !/^[a-z0-9.-]+$/.test(variant)) throw new Error('invalid derived object');
  return `derived/${organizationId}/${source.slice(2, 4)}/${source}/${variant}`;
}

/** The (organization, source, variant) a key names, or undefined when it is not a derived object's. */
export function parseDerivedObjectKey(key: string): { organizationId: string; source: string; variant: string } | undefined {
  const match = /^derived\/([A-Za-z0-9_-]+)\/([0-9a-f]{2})\/([dg]-[0-9a-f]{16,64})\/([a-z0-9.-]+)$/.exec(key);
  if (!match || match[3]!.slice(2, 4) !== match[2]) return undefined;
  return { organizationId: match[1]!, source: match[3]!, variant: match[4]! };
}

/** Attempts a job gets; failures that say the file itself cannot be converted get fewer. */
export const DERIVE_MAX_ATTEMPTS = 5;
export const DERIVE_MAX_REFUSALS = 2;

/** When a job's next attempt may run, after `attempts` failures: 1 min, 5 min, 30 min, 2 h. */
export function deriveBackoffMs(attempts: number): number {
  return [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000][Math.max(0, Math.min(3, attempts - 1))]!;
}

/** A converter refused the file itself (bad input, too large, too slow): retrying the same bytes will not help much. */
export class DeriveRefusal extends Error {}

/** This server cannot run a deriver just now (no converter host, or it is down): its job waits, no attempt counted. */
export class DeriveUnavailable extends Error {}
