import { createHash } from 'node:crypto';
import { GOOGLE_EXPORTS, GOOGLE_FOLDER, PROVIDER_NAMES, exportedName, googleUnimportable, type ImportProvider } from '../domain/file-imports.js';

/**
 * Google Drive (REST v3) and Dropbox (API v2), as Files' imports read them
 * (wiki features/project-files § Imports): a folder's entries a page at a
 * time, a folder picker, and one file's bytes as a stream — from an offset
 * (a Range request), so a big file resumes where it stopped. Each account's
 * requests share one rate limit (`RateLimiter`); a provider's own "slow down"
 * (429, Google's rate-limit 403s) is waited out within a bound, then said
 * (`ProviderLimited`). Calls carry the account's OAuth token, fetched anew
 * once after a 401; a second 401 is `ProviderAuthError` (sign in again).
 */

/** Where each provider's API is (tests point them at fake servers). */
export interface ProviderEndpoints {
  google: string;
  dropboxApi: string;
  dropboxContent: string;
  /** Origins a download may also be redirected to (tests: a second fake host); the providers' own are always allowed. */
  alsoAllowed?: string[];
}
export const PROVIDER_ENDPOINTS: ProviderEndpoints = {
  google: 'https://www.googleapis.com',
  dropboxApi: 'https://api.dropboxapi.com',
  dropboxContent: 'https://content.dropboxapi.com',
};

/** One entry of a source folder. `revision` changes whenever its bytes do (a re-run skips what it already has). */
export interface SourceEntry {
  id: string;
  name: string;
  kind: 'file' | 'folder';
  size?: number;
  /** The file's own modified time (epoch ms). */
  modified?: number;
  revision: string;
  /** A document with no bytes of its own, exported as this (its name then carries the extension). */
  export?: { mime: string; extension: string };
  /** Why it is not imported (a Google Form, a shortcut). */
  unimportable?: string;
}

export interface SourceFolder { id: string; name: string }

export interface ProviderOptions {
  provider: ImportProvider;
  /** The account's access token; `fresh` asks for one fetched anew (after a 401). */
  token: (fresh?: boolean) => Promise<string>;
  limiter: RateLimiter;
  endpoints?: Partial<ProviderEndpoints>;
  /** A download with no bytes for this long is given up (what arrived is kept). */
  stallMs?: number;
  /** How long a provider's "slow down" is waited out within one call before `ProviderLimited`. */
  patienceMs?: number;
  fetch?: typeof fetch;
}

export interface SourceProvider {
  readonly provider: ImportProvider;
  /** The account's top folder (My Drive; Dropbox's root). */
  root(): SourceFolder;
  /** A folder's name, for where an import of it lands. */
  folder(id: string): Promise<SourceFolder>;
  list(folderId: string, page?: string): Promise<{ entries: SourceEntry[]; next?: string }>;
  /** Folders only, for the picker (Google: shared drives too, at the top). */
  folders(folderId: string, page?: string): Promise<{ folders: SourceFolder[]; next?: string }>;
  /** A file's bytes from `offset` (Range), or an export's whole. `size`: what the provider says is coming. */
  download(entry: Pick<SourceEntry, 'id' | 'revision' | 'export' | 'name'>, options?: { offset?: number; length?: number; signal?: AbortSignal })
    : Promise<{ body: AsyncIterable<Uint8Array>; size?: number; name?: string }>;
}

export class ProviderError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = 'ProviderError'; }
}
/** The account must be signed in again: its token is refused (expired or revoked), or lacks Drive/Dropbox access. */
export class ProviderAuthError extends ProviderError {
  constructor(message: string) { super(message, 401); this.name = 'ProviderAuthError'; }
}
/** The provider keeps asking to slow down: try again after `retryAfterMs`. */
export class ProviderLimited extends ProviderError {
  constructor(readonly retryAfterMs: number) { super('The provider is limiting requests.', 429); this.name = 'ProviderLimited'; }
}
export class ProviderNotFound extends ProviderError {
  constructor(message = 'Not found at the provider (moved or deleted meanwhile).') { super(message, 404); this.name = 'ProviderNotFound'; }
}

/** Requests per second per account, and the burst allowed (Google's per-user quota is far above; Dropbox does not publish its). */
export const PROVIDER_RATES: Record<ImportProvider, { perSecond: number; burst: number }> = {
  'google-drive': { perSecond: 10, burst: 20 },
  dropbox: { perSecond: 8, burst: 16 },
};

/** A token bucket per key (an account): `take` waits for a token. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number; queue: Promise<void> }>();
  constructor(private readonly rates: Record<string, { perSecond: number; burst: number }> = PROVIDER_RATES,
    private readonly now: () => number = Date.now) {}
  take(key: string, provider: string): Promise<void> {
    const rate = this.rates[provider] ?? { perSecond: 5, burst: 10 };
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: rate.burst, at: this.now(), queue: Promise.resolve() };
      this.buckets.set(key, bucket);
      if (this.buckets.size > 10_000) this.buckets.delete(this.buckets.keys().next().value!);
    }
    const held = bucket;
    const turn = held.queue.then(async () => {
      for (;;) {
        const now = this.now();
        held.tokens = Math.min(rate.burst, held.tokens + ((now - held.at) / 1000) * rate.perSecond);
        held.at = now;
        if (held.tokens >= 1) { held.tokens -= 1; return; }
        await new Promise((resolve) => setTimeout(resolve, Math.ceil(((1 - held.tokens) / rate.perSecond) * 1000)));
      }
    });
    held.queue = turn.catch(() => undefined);
    return turn;
  }
}

const DEFAULT_STALL_MS = 60_000;
const DEFAULT_PATIENCE_MS = 120_000;

/** A provider's client over its REST API, for one account. */
export function sourceProvider(options: ProviderOptions & { key: string }): SourceProvider {
  return options.provider === 'google-drive' ? new GoogleDrive(options) : new Dropbox(options);
}

abstract class Client {
  protected readonly endpoints: ProviderEndpoints;
  constructor(protected readonly options: ProviderOptions & { key: string }) {
    this.endpoints = { ...PROVIDER_ENDPOINTS, ...options.endpoints };
  }
  private get fetcher() { return this.options.fetch ?? fetch; }

  /** Why a refusal is the provider asking to slow down (ms to wait), if it is. */
  protected abstract limited(response: Response, body: string): number | undefined;
  /** Why a refusal means signing in again, if it does. */
  protected abstract unauthorized(response: Response, body: string): boolean;
  protected abstract failure(response: Response, body: string): ProviderError;

  /**
   * One request: rate-limited, with the account's token (fetched anew once
   * after a 401), a provider's "slow down" waited out (its Retry-After, else
   * doubling from 1 s) until `patienceMs`, then ProviderLimited.
   */
  protected async request(url: string, init: RequestInit & { headers?: Record<string, string> } = {}, stream = false): Promise<Response> {
    const patience = this.options.patienceMs ?? DEFAULT_PATIENCE_MS;
    const started = Date.now();
    let fresh = false;
    for (let attempt = 0; ; attempt++) {
      await this.options.limiter.take(this.options.key, this.options.provider);
      // The token's own refusal goes up as it is (the caller judges it: sign in again, not theirs any more, or a service briefly down).
      const token = await this.options.token(fresh);
      let response: Response;
      try {
        response = await this.follow(url, init, token);
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        if (init.signal?.aborted) throw error;
        // The network, not the provider: once more after a moment, then said.
        if (attempt < 3) { await sleep(1000 * 2 ** attempt); continue; }
        throw new ProviderError(`${PROVIDER_NAMES[this.options.provider]} could not be reached: ${error instanceof Error ? error.message : String(error)}`, 502);
      }
      if (response.ok || (stream && response.status === 206)) return response;
      const body = await response.text().catch(() => '');
      if (response.status === 401 || this.unauthorized(response, body)) {
        if (!fresh && response.status === 401) { fresh = true; continue; }
        throw new ProviderAuthError(`${PROVIDER_NAMES[this.options.provider]} refused the account’s sign-in: sign in again.`);
      }
      const wait = this.limited(response, body) ?? (response.status >= 500 ? 1000 * 2 ** Math.min(attempt, 6) : undefined);
      if (wait !== undefined) {
        const delay = Math.min(Math.max(wait, 250), 64_000);
        if (Date.now() - started + delay > patience) throw new ProviderLimited(delay);
        await sleep(delay);
        continue;
      }
      throw this.failure(response, body);
    }
  }

  /**
   * One request, its redirects followed by hand (at most 5) and only to the
   * provider's own hosts (`importHostAllowed`): the account's token goes to
   * the host asked first only, never on a hop to another host (Google's
   * export links answer with a redirect to googleusercontent.com).
   */
  private async follow(url: string, init: RequestInit & { headers?: Record<string, string> }, token: string): Promise<Response> {
    const first = new URL(url).host;
    let at = url;
    let request: RequestInit = init;
    for (let hop = 0; ; hop++) {
      const headers: Record<string, string> = { ...init.headers };
      if (new URL(at).host === first) headers.authorization = `Bearer ${token}`;
      const response = await this.fetcher(at, { ...request, redirect: 'manual', headers });
      // As HTTP says: 303 (and 301/302 after a POST) go on as a GET without the body; 307/308 keep both. A Range stays (a part's bytes).
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && request.method && request.method !== 'GET'))
        request = { ...request, method: 'GET', body: null };
      const location = response.headers.get('location');
      if (!(response.status >= 300 && response.status < 400 && response.status !== 304) && response.type !== 'opaqueredirect') return response;
      await response.body?.cancel().catch(() => undefined);
      let next: URL | undefined;
      try { next = location ? new URL(location, at) : undefined; } catch { next = undefined; }
      if (!next || hop >= 5 || !importHostAllowed(this.options.provider, next.href, this.endpoints))
        throw new ProviderError(`${PROVIDER_NAMES[this.options.provider]} sent the download to a site it isn’t known to use; it was not followed.`, 422);
      at = next.href;
    }
  }

  /** A response's body as a stream that gives up after `stallMs` without bytes (what came is kept by the reader). */
  protected stream(response: Response, controller: AbortController): AsyncIterable<Uint8Array> {
    const stallMs = this.options.stallMs ?? DEFAULT_STALL_MS;
    const body = response.body;
    return (async function* () {
      if (!body) return;
      const reader = body.getReader();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort(new Error('stalled')), stallMs); };
      try {
        for (;;) {
          arm();
          const { done, value } = await reader.read();
          if (done) return;
          if (value?.length) yield value;
        }
      } finally {
        clearTimeout(timer);
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    })();
  }

  protected controller(signal?: AbortSignal): AbortController {
    const controller = new AbortController();
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
    }
    return controller;
  }
}

function retryAfter(response: Response): number | undefined {
  const header = response.headers.get('retry-after');
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

function rangeHeader(offset?: number, length?: number): Record<string, string> {
  if (!offset && length === undefined) return {};
  return { range: `bytes=${offset ?? 0}-${length === undefined ? '' : (offset ?? 0) + length - 1}` };
}

function parseTime(value: unknown): number | undefined {
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : undefined;
}

// ── Google Drive (REST v3) ──

const DRIVE_FIELDS = 'nextPageToken,files(id,name,mimeType,size,modifiedTime,md5Checksum,headRevisionId,version,driveId)';

/** A folder's id, and the shared drive it is in (`<folder>@<drive>`; a shared drive itself is `drive:<id>`). */
function driveScope(id: string): { folder: string; drive?: string } {
  if (id.startsWith('drive:')) return { folder: id.slice(6), drive: id.slice(6) };
  const at = id.indexOf('@');
  return at > 0 ? { folder: id.slice(0, at), drive: id.slice(at + 1) } : { folder: id };
}
const inDrive = (id: string, drive?: string) => (drive ? `${id}@${drive}` : id);

class GoogleDrive extends Client implements SourceProvider {
  readonly provider = 'google-drive' as const;
  root(): SourceFolder { return { id: 'root', name: 'My Drive' }; }

  protected limited(response: Response, body: string): number | undefined {
    if (response.status === 429) return retryAfter(response) ?? 1000;
    if (response.status === 403 && /rateLimitExceeded|userRateLimitExceeded|quotaExceeded/.test(body)) return retryAfter(response) ?? 2000;
    return undefined;
  }
  protected unauthorized(response: Response, body: string): boolean {
    return response.status === 403 && /insufficientPermissions|insufficient authentication scopes|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(body);
  }
  protected failure(response: Response, body: string): ProviderError {
    if (response.status === 404) return new ProviderNotFound();
    let message = '';
    try { message = String(JSON.parse(body)?.error?.message ?? ''); } catch { /* not JSON */ }
    return new ProviderError(`Google Drive answered ${response.status}${message ? `: ${message.slice(0, 300)}` : ''}`, response.status);
  }

  private url(path: string, query: Record<string, string | undefined>): string {
    const url = new URL(`/drive/v3/${path}`, this.endpoints.google);
    for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, value);
    return url.href;
  }

  private async page(folderId: string, page: string | undefined, foldersOnly: boolean) {
    const { folder, drive } = driveScope(folderId);
    const q = `'${folder.replace(/'/g, "\\'")}' in parents and trashed = false${foldersOnly ? ` and mimeType = '${GOOGLE_FOLDER}'` : ''}`;
    const response = await this.request(this.url('files', {
      q, fields: DRIVE_FIELDS, pageSize: '1000', orderBy: 'folder,name,createdTime', pageToken: page,
      supportsAllDrives: 'true', includeItemsFromAllDrives: 'true', ...(drive ? { corpora: 'drive', driveId: drive } : {}),
    }));
    const json = await response.json() as { nextPageToken?: string; files?: Array<Record<string, unknown>> };
    return { files: json.files ?? [], next: json.nextPageToken || undefined, drive };
  }

  async folder(id: string): Promise<SourceFolder> {
    if (id === 'root') return this.root();
    const { folder, drive } = driveScope(id);
    if (id.startsWith('drive:')) {
      const response = await this.request(this.url(`drives/${encodeURIComponent(folder)}`, { fields: 'id,name' }));
      const json = await response.json() as { name?: string };
      return { id, name: String(json.name ?? 'Shared drive') };
    }
    const response = await this.request(this.url(`files/${encodeURIComponent(folder)}`, { fields: 'id,name,mimeType', supportsAllDrives: 'true' }));
    const json = await response.json() as { name?: string; mimeType?: string };
    if (json.mimeType !== GOOGLE_FOLDER) throw new ProviderError('That is not a folder.', 400);
    return { id: inDrive(folder, drive), name: String(json.name ?? 'Folder') };
  }

  async list(folderId: string, page?: string): Promise<{ entries: SourceEntry[]; next?: string }> {
    const { files, next, drive } = await this.page(folderId, page, false);
    const entries: SourceEntry[] = [];
    for (const file of files) {
      const mime = String(file.mimeType ?? '');
      const name = String(file.name ?? '');
      const id = String(file.id ?? '');
      if (!id) continue;
      const modified = parseTime(file.modifiedTime);
      if (mime === GOOGLE_FOLDER) { entries.push({ id: inDrive(id, drive ?? (file.driveId as string | undefined)), name, kind: 'folder', revision: '', ...(modified !== undefined ? { modified } : {}) }); continue; }
      const exported = GOOGLE_EXPORTS[mime];
      if (exported) {
        // A Google document's content changes its modifiedTime; its `version` also moves on a sharing or metadata change (which needs no export again).
        const revision = file.modifiedTime ? `mtime:${String(file.modifiedTime)}` : file.version !== undefined ? `v${String(file.version)}` : '';
        entries.push({ id, name: exportedName(name, exported.extension), kind: 'file', revision,
          export: exported, ...(modified !== undefined ? { modified } : {}) });
        continue;
      }
      const unimportable = googleUnimportable(mime);
      const size = file.size !== undefined ? Number(file.size) : undefined;
      entries.push({ id, name, kind: 'file', revision: binaryRevision(file),
        ...(size !== undefined && Number.isSafeInteger(size) ? { size } : {}), ...(modified !== undefined ? { modified } : {}),
        ...(unimportable ? { unimportable } : {}) });
    }
    return { entries, ...(next ? { next } : {}) };
  }

  async folders(folderId: string, page?: string): Promise<{ folders: SourceFolder[]; next?: string }> {
    const { files, next, drive } = await this.page(folderId, page, true);
    const folders = files.map((file) => ({ id: inDrive(String(file.id), drive), name: String(file.name ?? '') }));
    // My Drive's top lists the shared drives the account is in, first (all of them, on the first page).
    if (folderId === 'root' && !page) {
      const shared: SourceFolder[] = [];
      let token: string | undefined;
      do {
        const response = await this.request(this.url('drives', { pageSize: '100', pageToken: token, fields: 'nextPageToken,drives(id,name)' }));
        const json = await response.json() as { nextPageToken?: string; drives?: Array<{ id: string; name: string }> };
        for (const one of json.drives ?? []) shared.push({ id: `drive:${one.id}`, name: one.name });
        token = json.nextPageToken || undefined;
      } while (token && shared.length < 1_000);
      return { folders: [...shared, ...folders], ...(next ? { next } : {}) };
    }
    return { folders, ...(next ? { next } : {}) };
  }

  async download(entry: Pick<SourceEntry, 'id' | 'revision' | 'export' | 'name'>, options: { offset?: number; length?: number; signal?: AbortSignal } = {}) {
    const controller = this.controller(options.signal);
    if (entry.export) {
      let response: Response;
      try {
        response = await this.request(this.url(`files/${encodeURIComponent(entry.id)}/export`, { mimeType: entry.export.mime }), { signal: controller.signal }, true);
      } catch (error) {
        // Google exports at most 10 MB through files.export; bigger ones through the file's export link.
        if (!(error instanceof ProviderError) || error.status !== 403 || !/exportSizeLimitExceeded|too large/i.test(error.message)) throw error;
        const links = await (await this.request(this.url(`files/${encodeURIComponent(entry.id)}`, { fields: 'exportLinks', supportsAllDrives: 'true' }))).json() as
          { exportLinks?: Record<string, string> };
        const link = links.exportLinks?.[entry.export.mime];
        if (!link) throw new ProviderError('Google Drive has no export of this file in that format.', 422);
        if (!importHostAllowed('google-drive', link, this.endpoints)) throw new ProviderError('Google Drive gave an export link to another site; it was not used.', 422);
        response = await this.request(link, { signal: controller.signal }, true);
      }
      const length = Number(response.headers.get('content-length'));
      return { body: this.stream(response, controller), ...(Number.isSafeInteger(length) && length >= 0 && response.headers.get('content-length') ? { size: length } : {}) };
    }
    // Pinned to the revision listed without Google's revisions endpoint (viewers may not read it): a whole file's bytes are checked
    // against its listed MD5 as they stream; a part (or a file with no MD5) is fetched only while the file's revision is still the
    // one listed, asked before and after. Either way a file that changed meanwhile is never kept as a mix of two revisions.
    const md5 = /\/md5:([0-9a-f]{32})$/.exec(entry.revision ?? '')?.[1];
    const whole = !options.offset && options.length === undefined;
    if (!(whole && md5)) await this.pinned(entry);
    const response = await this.request(this.url(`files/${encodeURIComponent(entry.id)}`, { alt: 'media', supportsAllDrives: 'true', acknowledgeAbuse: 'false' }),
      { signal: controller.signal, headers: rangeHeader(options.offset, options.length) }, true);
    if (options.offset && response.status !== 206) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderError('Google Drive did not resume the download where it stopped.', 502);
    }
    const body = this.stream(response, controller);
    const pinned = () => this.pinned(entry);
    return {
      body: (async function* () {
        const hash = whole && md5 ? createHash('md5') : undefined;
        for await (const chunk of body) { hash?.update(chunk); yield chunk; }
        if (hash ? hash.digest('hex') !== md5 : true) { if (hash) throw new ProviderError(CHANGED_WHILE, 409); await pinned(); }
      })(),
    };
  }

  /** The file is still at the revision listed (else: it changed while being imported). */
  private async pinned(entry: Pick<SourceEntry, 'id' | 'revision'>): Promise<void> {
    const response = await this.request(this.url(`files/${encodeURIComponent(entry.id)}`, { fields: 'headRevisionId,md5Checksum,size,modifiedTime', supportsAllDrives: 'true' }));
    const now = binaryRevision(await response.json() as Record<string, unknown>);
    if (now !== entry.revision) throw new ProviderError(CHANGED_WHILE, 409);
  }
}

const CHANGED_WHILE = 'It changed while being imported: import it again.';

/** A Drive file's revision as imports record it: its head revision and MD5 (`head:<id>/md5:<hex>`; any edit makes a new head
 *  revision), else its size and modified time (not its `version`: that moves on a sharing or metadata change too). */
function binaryRevision(file: Record<string, unknown>): string {
  const head = file.headRevisionId ? `head:${String(file.headRevisionId)}` : '';
  const md5 = typeof file.md5Checksum === 'string' && /^[0-9a-f]{32}$/.test(file.md5Checksum) ? `/md5:${file.md5Checksum}` : '';
  if (head || md5) return `${head}${md5}`;
  return file.modifiedTime ? `size:${String(file.size ?? '')}/mtime:${String(file.modifiedTime)}` : '';
}

/** The hosts each provider serves files from, over HTTPS (a download or export is followed only there). */
const PROVIDER_HOSTS: Record<ImportProvider, { exact: string[]; under: string[] }> = {
  'google-drive': { exact: ['googleapis.com', 'docs.google.com', 'drive.google.com'], under: ['.googleapis.com', '.googleusercontent.com'] },
  dropbox: { exact: [], under: ['.dropboxapi.com', '.dropboxusercontent.com'] },
};

/** Whether a link is one of `provider`'s own hosts over HTTPS, or one of the configured endpoints' origins (tests). */
export function importHostAllowed(provider: ImportProvider, link: string, endpoints: Partial<ProviderEndpoints> = {}): boolean {
  let url: URL;
  try { url = new URL(link); } catch { return false; }
  const configured = [endpoints.google, endpoints.dropboxApi, endpoints.dropboxContent, ...(endpoints.alsoAllowed ?? [])]
    .filter((one): one is string => !!one && !Object.values(PROVIDER_ENDPOINTS).includes(one));
  for (const one of configured) { try { if (url.origin === new URL(one).origin) return true; } catch { /* not a URL */ } }
  const hosts = PROVIDER_HOSTS[provider];
  return url.protocol === 'https:' && !url.username && !url.password && !url.port
    && (hosts.exact.includes(url.hostname) || hosts.under.some((suffix) => url.hostname.endsWith(suffix)));
}

// ── Dropbox (API v2) ──

class Dropbox extends Client implements SourceProvider {
  readonly provider = 'dropbox' as const;
  root(): SourceFolder { return { id: '', name: 'Dropbox' }; }

  protected limited(response: Response): number | undefined {
    if (response.status === 429) return retryAfter(response) ?? 1000;
    return undefined;
  }
  protected unauthorized(response: Response, body: string): boolean {
    return response.status === 400 && /invalid_access_token|expired_access_token|missing_scope/.test(body)
      || response.status === 401;
  }
  protected failure(response: Response, body: string): ProviderError {
    if (response.status === 409 && /not_found/.test(body)) return new ProviderNotFound();
    let summary = '';
    try { summary = String(JSON.parse(body)?.error_summary ?? ''); } catch { summary = body.slice(0, 200); }
    return new ProviderError(`Dropbox answered ${response.status}${summary ? `: ${summary.slice(0, 300)}` : ''}`, response.status === 409 ? 422 : response.status);
  }

  private async rpc(path: string, body: unknown): Promise<any> {
    const response = await this.request(new URL(`/2/${path}`, this.endpoints.dropboxApi).href,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return response.json();
  }

  private async page(folderId: string, page?: string) {
    return page
      ? await this.rpc('files/list_folder/continue', { cursor: page })
      : await this.rpc('files/list_folder', { path: folderId, recursive: false, include_non_downloadable_files: true, limit: 2000 });
  }

  async folder(id: string): Promise<SourceFolder> {
    if (!id) return this.root();
    const meta = await this.rpc('files/get_metadata', { path: id });
    if (meta?.['.tag'] !== 'folder') throw new ProviderError('That is not a folder.', 400);
    return { id: String(meta.id), name: String(meta.name) };
  }

  async list(folderId: string, page?: string): Promise<{ entries: SourceEntry[]; next?: string }> {
    const json = await this.page(folderId, page);
    const entries: SourceEntry[] = [];
    for (const entry of (json.entries ?? []) as Array<Record<string, any>>) {
      const tag = entry['.tag'];
      if (tag === 'folder') { entries.push({ id: String(entry.id), name: String(entry.name), kind: 'folder', revision: '' }); continue; }
      if (tag !== 'file') continue;
      const modified = parseTime(entry.client_modified) ?? parseTime(entry.server_modified);
      const exportAs = entry.is_downloadable === false ? entry.export_info?.export_as : undefined;
      entries.push({ id: String(entry.id), name: exportAs ? exportedName(String(entry.name).replace(/\.paper$/i, ''), String(exportAs)) : String(entry.name),
        kind: 'file', revision: String(entry.rev ?? entry.content_hash ?? ''),
        ...(!exportAs && Number.isSafeInteger(Number(entry.size)) ? { size: Number(entry.size) } : {}),
        ...(modified !== undefined ? { modified } : {}),
        ...(exportAs ? { export: { mime: String(exportAs), extension: String(exportAs) } } : {}),
        ...(entry.is_downloadable === false && !exportAs ? { unimportable: 'Dropbox doesn’t let this file be downloaded.' } : {}) });
    }
    return { entries, ...(json.has_more && json.cursor ? { next: String(json.cursor) } : {}) };
  }

  async folders(folderId: string, page?: string): Promise<{ folders: SourceFolder[]; next?: string }> {
    const { entries, next } = await this.list(folderId, page);
    return { folders: entries.filter((entry) => entry.kind === 'folder').map((entry) => ({ id: entry.id, name: entry.name })), ...(next ? { next } : {}) };
  }

  async download(entry: Pick<SourceEntry, 'id' | 'revision' | 'export' | 'name'>, options: { offset?: number; length?: number; signal?: AbortSignal } = {}) {
    const controller = this.controller(options.signal);
    if (entry.export) {
      const response = await this.request(new URL('/2/files/export', this.endpoints.dropboxContent).href, { method: 'POST', signal: controller.signal,
        headers: { 'dropbox-api-arg': JSON.stringify({ path: entry.id, export_format: entry.export.mime }) } }, true);
      return { body: this.stream(response, controller) };
    }
    // The revision listed, so parts of a resumed download are of one file, never of two.
    const path = entry.revision && /^[0-9a-f]{9,}$/i.test(entry.revision) ? `rev:${entry.revision}` : entry.id;
    const response = await this.request(new URL('/2/files/download', this.endpoints.dropboxContent).href, { method: 'POST', signal: controller.signal,
      headers: { 'dropbox-api-arg': JSON.stringify({ path }), ...rangeHeader(options.offset, options.length) } }, true);
    if (options.offset && response.status !== 206) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderError('Dropbox did not resume the download where it stopped.', 502);
    }
    return { body: this.stream(response, controller) };
  }
}
