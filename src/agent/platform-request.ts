import { GENERATION_ANSWER_MAX_BYTES } from '../domain/generation-limits.js';

/** Gateway access for the per-turn platform tools. */
export async function turnPlatformRequest(options: {
  token: string; method: string; path: string; body?: unknown; signal?: AbortSignal;
}): Promise<unknown> {
  if (!options.path.startsWith('/api/')) throw new Error('platform path must start with /api/');
  const base = process.env.KARMAX_GATEWAY_URL ?? 'http://127.0.0.1:4505';
  const response = await fetch(`${base}${options.path}`, {
    method: options.method,
    signal: AbortSignal.any([AbortSignal.timeout(platformRequestTimeout(options.method, options.path)), ...(options.signal ? [options.signal] : [])]),
    headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (reader) {
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > platformResponseLimit(options.path)) throw new Error(`platform response exceeds ${platformResponseLimit(options.path) / 1024 / 1024} MiB; narrow or paginate the request`);
        chunks.push(chunk.value);
      }
    } catch (error) { await reader.cancel().catch(() => {}); throw error; }
    finally { reader.releaseLock(); }
  }
  const text = Buffer.concat(chunks).toString('utf8');
  const value = response.headers.get('content-type')?.includes('json') && text ? JSON.parse(text) : text;
  if (!response.ok) throw new Error((value as any)?.error ?? `HTTP ${response.status}`);
  return value;
}

/** The most the agent reads of one gateway answer: an app's resource (up to 8 MB, as base64 in JSON) may be larger than anything else. */
export function platformResponseLimit(path: string): number {
  // Images and speech come back inside a generation's answer, as base64 (wiki features/generate).
  if (/^\/api\/organizations\/[^/]+\/generations(?:\/[^/]+)?(?:\?|$)/.test(path)) return GENERATION_ANSWER_MAX_BYTES;
  // A screenshot of a person's browser comes back whole (wiki features/browser-extension).
  return /^\/api\/connections\/[^/]+\/resources\/read$/.test(path) || path === '/api/person-browser' ? 12 * 1024 * 1024 : 2 * 1024 * 1024;
}

/**
 * How long the agent waits for the gateway. An app tool call outlasts the
 * rest: its server may work for a minute (three with progress), and may ask a
 * person, whose answer it waits for for two minutes (wiki
 * features/mcp-elicitation) — so it must not give up before the gateway does.
 */
export function platformRequestTimeout(method: string, path: string): number {
  // A person's browser may ask them first, and waits for them as an app's question does.
  return method === 'POST' && (/^\/api\/connections\/[^/]+\/execute$/.test(path) || path === '/api/person-browser') ? 360_000 : 30_000;
}

/** How long a download from the gateway may take: a clip the gateway itself fetches from its provider (up to 5 minutes). */
const PLATFORM_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

/** A file the gateway serves as bytes, never as JSON, so no answer limit
 * applies: the caller streams it where it goes (a generated video into the world). */
export interface PlatformDownload { mediaType: string; bytes?: number; body: AsyncIterable<Uint8Array> }

/** GET a gateway file as a stream, under the turn's token. */
export async function turnPlatformDownload(options: { token: string; path: string; signal?: AbortSignal }): Promise<PlatformDownload> {
  if (!options.path.startsWith('/api/')) throw new Error('platform path must start with /api/');
  const base = process.env.KARMAX_GATEWAY_URL ?? 'http://127.0.0.1:4505';
  const response = await fetch(`${base}${options.path}`, {
    signal: AbortSignal.any([AbortSignal.timeout(PLATFORM_DOWNLOAD_TIMEOUT_MS), ...(options.signal ? [options.signal] : [])]),
    headers: { authorization: `Bearer ${options.token}` },
  });
  if (!response.ok || !response.body) {
    const text = await response.text().catch(() => '');
    let error: string | undefined;
    try { error = (JSON.parse(text) as { error?: string }).error; } catch { /* not JSON */ }
    throw new Error(error ?? (text.trim().slice(0, 500) || `HTTP ${response.status}`));
  }
  const length = Number(response.headers.get('content-length'));
  return { mediaType: response.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream',
    ...(Number.isFinite(length) && length > 0 ? { bytes: length } : {}),
    body: response.body as unknown as AsyncIterable<Uint8Array> };
}

/** How long a stream to the gateway may go: a release asset of up to 2 GiB. */
const PLATFORM_UPLOAD_TIMEOUT_MS = 2 * 60 * 60_000;

/** How an upload is sent besides its bytes: a resumable upload's part is a PATCH, with its offset and protocol headers. */
export interface PlatformUploadOptions { method?: 'POST' | 'PATCH'; headers?: Record<string, string> }

/** POST bytes to the gateway as a stream (a release asset from the world), under the turn's token: no JSON body limit applies. */
export async function turnPlatformUpload(options: { token: string; path: string; body: AsyncIterable<Uint8Array>; size: number;
  contentType?: string; signal?: AbortSignal } & PlatformUploadOptions): Promise<unknown> {
  if (!options.path.startsWith('/api/')) throw new Error('platform path must start with /api/');
  const base = process.env.KARMAX_GATEWAY_URL ?? 'http://127.0.0.1:4505';
  const body = ReadableStream.from(options.body as AsyncIterable<Uint8Array>);
  const response = await fetch(`${base}${options.path}`, {
    method: options.method ?? 'POST', duplex: 'half', body,
    signal: AbortSignal.any([AbortSignal.timeout(PLATFORM_UPLOAD_TIMEOUT_MS), ...(options.signal ? [options.signal] : [])]),
    headers: { ...options.headers, authorization: `Bearer ${options.token}`, 'content-type': options.contentType ?? 'application/octet-stream',
      'content-length': String(options.size) },
  } as RequestInit);
  const text = await response.text();
  let value: unknown = text;
  try { value = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!response.ok) throw new Error((value as { error?: string } | null)?.error ?? `HTTP ${response.status}`);
  return value;
}

/** The gateway as a turn's tools reach it, under the turn's token. */
export function turnPlatformAccess(options: { token: string; signal?: AbortSignal }) {
  return {
    platformRequest: (method: string, path: string, body?: unknown) => turnPlatformRequest({ ...options, method, path, body }),
    platformDownload: (path: string) => turnPlatformDownload({ ...options, path }),
    platformUpload: (path: string, body: AsyncIterable<Uint8Array>, size: number, contentType?: string, upload?: PlatformUploadOptions) =>
      turnPlatformUpload({ ...options, ...upload, path, body, size, ...(contentType ? { contentType } : {}) }),
  };
}
