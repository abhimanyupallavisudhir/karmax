import type http from 'node:http';

/**
 * tus 1.0 over HTTP, as Files' uploads speak it (wiki features/project-files §
 * Resumable uploads): the headers, the metadata encoding, and how a refused
 * part is answered. Used by a project's `…/files/uploads` and by upload-only
 * links' `/api/shared-files/:link/uploads` (src/gateway/link-uploads.ts).
 */

/** What Files' uploads speak besides one-request uploads. */
export const TUS_OPTIONS = { 'tus-resumable': '1.0.0', 'tus-version': '1.0.0', 'tus-extension': 'creation,termination,expiration' } as const;
/** A part that stops arriving for this long ends there: what came is kept, and the upload resumes from it. */
export const UPLOAD_STALL_MS = 60_000;
/** A refused part's body is read and dropped up to this size; past it the connection is closed instead. */
export const UPLOAD_DRAIN_MAX = 64 * 1024 * 1024;

/** tus `Upload-Metadata` ("key base64value,…"), decoded; undefined when malformed. */
export function parseUploadMetadata(header: string | string[] | undefined): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  if (header === undefined || header === '') return out;
  if (typeof header !== 'string') return undefined;
  const pairs = header.split(',');
  if (pairs.length > 32) return undefined;
  for (const pair of pairs) {
    const [key, value, extra] = pair.trim().split(' ');
    if (!key || extra !== undefined || !/^[A-Za-z0-9_.-]{1,64}$/.test(key) || (value !== undefined && !/^[A-Za-z0-9+/]*={0,2}$/.test(value))) return undefined;
    const decoded = Buffer.from(value ?? '', 'base64').toString('utf8');
    if (decoded.length > 4096) return undefined;
    out[key] = decoded;
  }
  return out;
}

/** The same, encoded for a HEAD's answer. */
export function uploadMetadataHeader(metadata: Record<string, string>): string {
  return Object.entries(metadata).map(([key, value]) => `${key} ${Buffer.from(value).toString('base64')}`).join(',');
}

/** An `Upload-Length` header as a size, or undefined when it says none. */
export function uploadLength(header: string | string[] | undefined): number | undefined {
  return typeof header === 'string' && /^\d{1,16}$/.test(header) && Number.isSafeInteger(Number(header)) ? Number(header) : undefined;
}

/** How a tus request is answered: its headers, a JSON error (none to HEAD), and
 * a refused part's bytes read and dropped when few, else the connection closed with the answer. */
export function tusAnswer(req: http.IncomingMessage, res: http.ServerResponse, method: string) {
  const tus = { 'tus-resumable': '1.0.0', 'cache-control': 'no-store' };
  const declared = req.headers['content-length'] !== undefined ? Number(req.headers['content-length']) : undefined;
  const drop = () => {
    if (method !== 'PATCH' || req.readableEnded) return;
    // A body read in part (a part refused after its first bytes: its async iterator listens for 'readable')
    // no longer flows on resume(), and would hold the connection: it closes instead.
    if (declared !== undefined && declared <= UPLOAD_DRAIN_MAX && !req.listenerCount('readable')) req.resume();
    else { res.setHeader('connection', 'close'); req.resume(); }
  };
  return (status: number, headers: Record<string, string>, error?: string) => {
    drop();
    res.writeHead(status, { ...tus, ...headers, ...(error && method !== 'HEAD' ? { 'content-type': 'application/json' } : {}) });
    res.end(error && method !== 'HEAD' ? JSON.stringify({ error }) : undefined);
  };
}
