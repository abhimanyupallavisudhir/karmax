/**
 * Files read by an agent (wiki features/project-files § Ask and tasks on
 * files): `GET /api/projects/:id/files/read`, the JSON form of `GET files` and
 * `files/raw` that the `read_project_files` tool calls. No computer and no
 * restore: listings come from Files' own reader, bytes from a range read (data
 * read natively fetches only the blobs covering it), and what PDFs, Office
 * documents and pictures say from the text Search's extractors kept
 * (`file_texts`, C5/C5b) and the facts their thumbnails recorded (C4).
 *
 * The route decides who may read what (members; a share holder only inside
 * their shares, as for every Files route); this only reads, within
 * FILES_READ_LIMITS, so one call never hands a model more than it can hold.
 */
import type { Readable } from 'node:stream';
import type { Store } from '../store/db.js';
import { derivedRecords } from '../store/derivatives.js';
import { derivedSource, MEDIA_DERIVER } from '../domain/derivatives.js';
import { FILES_READ_LIMITS } from '../domain/project-file-ref.js';
import { FileNotFoundError, type FileNode, type FileReadOptions, type OpenedFile, type ProjectFiles } from '../world/project-files.js';

export interface FilesReadQuery {
  /** First byte (files), first character (extracted text), or first entry (folders). */
  offset?: number;
  /** Bytes, characters or entries to return (each capped by FILES_READ_LIMITS). */
  length?: number;
  /** A folder: every file under it, not only its own entries. */
  recursive?: boolean;
  /** A file: the text extracted from it (PDF, Office, OCR) instead of its bytes. */
  extracted?: boolean;
  /** A file: its bytes as base64 even when they are not text. */
  base64?: boolean;
}

export function filesReadQuery(params: URLSearchParams): FilesReadQuery {
  const number = (name: string) => {
    const raw = params.get(name);
    if (raw === null || raw === '') return undefined;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) throw new FilesReadError(`${name} is a whole number of 0 or more`);
    return value;
  };
  const flag = (name: string) => ['1', 'true', 'yes'].includes(String(params.get(name) ?? '').toLowerCase());
  return { offset: number('offset'), length: number('length'), recursive: flag('recursive'), extracted: flag('extracted'),
    base64: params.get('encoding') === 'base64' };
}

export class FilesReadError extends Error {}

const clamp = (value: number | undefined, fallback: number, max: number) => Math.max(1, Math.min(max, value ?? fallback));

/** Whether bytes read as text: no NUL, and valid UTF-8 but for a character cut at the end. */
function textOf(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return undefined;
  let end = bytes.length;
  // A multi-byte character cut by the range's end: leave it out (the next read starts there).
  for (let back = 1; back <= 3 && end - back >= 0; back++) {
    const byte = bytes[end - back]!;
    if ((byte & 0xc0) === 0x80) continue;
    const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    if (need > back) end -= back;
    break;
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end)); } catch { return undefined; }
}

async function collect(source: { stream: Readable; stop: () => void }, skip: number, take: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let seen = 0, kept = 0;
  await new Promise<void>((resolve, reject) => {
    const done = () => { source.stream.removeAllListeners('data'); resolve(); };
    source.stream.on('data', (chunk: Buffer) => {
      const from = Math.max(0, skip - seen), to = Math.min(chunk.length, skip + take - seen);
      seen += chunk.length;
      if (to > from) { parts.push(chunk.subarray(from, to)); kept += to - from; }
      if (kept >= take) { source.stop(); done(); }
    });
    source.stream.on('end', done);
    source.stream.on('close', done);
    source.stream.on('error', (error) => (kept >= take ? done() : reject(error)));
  });
  return Buffer.concat(parts);
}

export class FilesRead {
  constructor(private readonly deps: { store: Store; files: ProjectFiles }) {}

  /** `shared`: read through someone's shares — a data resource's id is left out, as GET files leaves it out for them. */
  async read(projectId: string, relative: string, read: FileReadOptions, query: FilesReadQuery, options: { shared?: boolean } = {}): Promise<Record<string, unknown>> {
    const node = await this.deps.files.stat(projectId, relative, read);
    if (node.kind === 'directory') return query.recursive ? this.walk(projectId, node, read, query) : this.list(node, query);
    if (node.kind !== 'file') return { path: node.path, kind: node.kind, ...(node.target ? { target: node.target } : {}) };
    const facts = await this.facts(projectId, node);
    if (query.extracted) return { ...this.head(node, options.shared), ...facts.media, ...await this.extracted(facts, query) };
    return { ...this.head(node, options.shared), ...facts.media, ...(facts.texts.length ? { extracted: true } : {}), ...await this.bytes(projectId, relative, read, node, query) };
  }

  private head(node: FileNode, shared = false) {
    return { path: node.path, kind: 'file', size: node.size ?? 0, ...(node.version ? { version: node.version } : {}),
      ...(node.source.kind === 'repository' ? { place: node.source.name } : node.source.kind === 'data' && !shared ? { place: node.source.id } : {}) };
  }

  /** A folder's own entries, a page at a time. */
  private list(node: FileNode, query: FilesReadQuery): Record<string, unknown> {
    const entries = node.entries ?? [];
    const offset = query.offset ?? 0;
    const page = entries.slice(offset, offset + clamp(query.length, FILES_READ_LIMITS.defaultEntries, FILES_READ_LIMITS.entries));
    const next = offset + page.length < entries.length ? offset + page.length : undefined;
    return { path: node.path, kind: 'folder', total: entries.length,
      entries: page.map((entry) => ({ name: entry.name, kind: entry.kind === 'directory' ? 'folder' : entry.kind,
        ...(entry.size !== undefined ? { size: entry.size } : {}), ...(entry.modified ? { modified: entry.modified } : {}) })),
      ...(next !== undefined ? { next } : {}) };
  }

  /** Every file under a folder (data mounted inside too), a page at a time; past FILES_READ_LIMITS.walkFiles it is refused (413). */
  private async walk(projectId: string, node: FileNode, read: FileReadOptions, query: FilesReadQuery): Promise<Record<string, unknown>> {
    const manifest = await this.deps.files.manifest(projectId, node.path, { data: read.data, ...(read.view ? { view: read.view } : {}), maxFiles: FILES_READ_LIMITS.walkFiles });
    const offset = query.offset ?? 0;
    const page = manifest.files.slice(offset, offset + clamp(query.length, FILES_READ_LIMITS.defaultEntries, FILES_READ_LIMITS.entries));
    const next = offset + page.length < manifest.files.length ? offset + page.length : undefined;
    return { path: node.path, kind: 'folder', recursive: true, total: manifest.files.length, bytes: manifest.bytes,
      files: page.map((file) => ({ path: file.path, size: file.size })), ...(next !== undefined ? { next } : {}) };
  }

  /** What C4 and C5 made of this content: its media facts and kept texts. */
  private async facts(projectId: string, node: FileNode): Promise<{ media: Record<string, unknown>; texts: Array<{ extractor: string; text: string; truncated: boolean }> }> {
    const kind = node.source.kind === 'data' ? 'data' : node.source.kind === 'repository' ? 'git' : undefined;
    const source = kind && node.version ? derivedSource(kind, node.version) : undefined;
    const organizationId = source ? (await this.deps.store.getProject(projectId))?.organizationId : undefined;
    if (!source || !organizationId) return { media: {}, texts: [] };
    const db = this.deps.store.db;
    const [records, rows] = await Promise.all([
      derivedRecords(db, organizationId, [source], MEDIA_DERIVER.name).catch(() => new Map()),
      db.prepare('SELECT extractor, text, truncated FROM file_texts WHERE organizationId = ? AND source = ? ORDER BY extractor')
        .all(organizationId, source).catch(() => []) as Promise<Array<Record<string, unknown>>>,
    ]);
    const meta = records.get(source)?.meta as Record<string, unknown> | undefined;
    const media = meta ? Object.fromEntries(['width', 'height', 'taken', 'duration', 'pages'].filter((key) => meta[key] !== undefined).map((key) => [key, meta[key]])) : {};
    return { media: Object.keys(media).length ? { media } : {},
      texts: rows.map((row) => ({ extractor: String(row.extractor), text: String(row.text ?? ''), truncated: Number(row.truncated) === 1 })) };
  }

  private async extracted(facts: { texts: Array<{ extractor: string; text: string; truncated: boolean }> }, query: FilesReadQuery): Promise<Record<string, unknown>> {
    if (!facts.texts.length) return { extracted: false, note: 'No text was extracted from this file (not yet, or it has none). Read its bytes instead, or say you could not.' };
    const text = facts.texts.length === 1 ? facts.texts[0]!.text : facts.texts.map((row) => `[${row.extractor}]\n${row.text}`).join('\n\n');
    const offset = query.offset ?? 0;
    const length = clamp(query.length, FILES_READ_LIMITS.defaultChars, FILES_READ_LIMITS.chars);
    const slice = text.slice(offset, offset + length);
    const end = offset + slice.length;
    return { extracted: true, extractors: facts.texts.map((row) => row.extractor), chars: text.length, offset, text: slice,
      ...(end < text.length ? { next: end } : {}), ...(facts.texts.some((row) => row.truncated) ? { truncated: true } : {}) };
  }

  /** A range of the file's bytes: as text when they are text, else (asked) as base64. */
  private async bytes(projectId: string, relative: string, read: FileReadOptions, node: FileNode, query: FilesReadQuery): Promise<Record<string, unknown>> {
    const size = node.size ?? 0;
    const offset = query.offset ?? 0;
    if (size === 0) return { offset: 0, length: 0, encoding: 'utf8', content: '' };
    if (offset >= size) throw new FilesReadError(`offset is past the end of the file (${size} bytes)`);
    const take = Math.min(clamp(query.length, FILES_READ_LIMITS.defaultBytes, FILES_READ_LIMITS.bytes), size - offset);
    const bytes = await this.deps.files.open(projectId, relative, read, async (file: OpenedFile) => {
      file.done.catch(() => {});
      if (file.range && offset > 0) {
        file.stop();
        const ranged = await file.range(offset, offset + take - 1);
        ranged.done.catch(() => {});
        return collect(ranged, 0, take);
      }
      return collect(file, offset, take);
    });
    const text = query.base64 ? undefined : textOf(bytes);
    // A cut character is left for the next read: `length` says how many bytes this one covered.
    const covered = text === undefined ? bytes.length : Buffer.byteLength(text);
    const end = offset + covered;
    const next = end < size ? { next: end } : {};
    if (text !== undefined) return { offset, length: covered, encoding: 'utf8', content: text, ...next };
    if (query.base64) return { offset, length: covered, encoding: 'base64', content: bytes.toString('base64'), ...next };
    return { offset, length: 0, encoding: 'binary', binary: true,
      note: 'Not text. Use extracted: true for what a PDF, an Office document or a picture says, or encoding: base64 for the raw bytes.' };
  }
}

export { FileNotFoundError };
