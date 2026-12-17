import crypto from 'node:crypto';
import type http from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DAV, DavXmlError, parseXml, serializeElement, escapeXml } from '../domain/dav-xml.js';
import {
  DAV_PREFIX, LOCK_TIMEOUT, MULTISTATUS_CLOSE, MULTISTATUS_OPEN, SHARED_FOLDER, XML_HEAD, contentType, davError, davHref, davSegments,
  desktopJunk, destinationSegments, projectFolder, evaluateIf, httpDate, lockRequest, parseDepth, parseIf, parseTimeout, propName, propXml, propertyUpdate,
  propfindRequest, propstat, response, submittedTokens, type IfList, type PropfindRequest,
} from '../domain/dav.js';
import type { SqlDatabase } from '../store/sql.js';
import { LISTING_PAGE_MAX } from '../world/project-files.js';
import {
  DAV_LIMITS, LockConflict, LockLimit, PropertyLimit, carryProperties, childLocks, childProperties, dropProperties, getLock, locksCovering, locksWithin, patchProperties, propertiesOf,
  refreshLock, removeLock, removeLocksWithin, takeLock, type DavLock, type DeadProperty,
} from '../store/dav.js';

/**
 * WebDAV (RFC 4918, classes 1 and 2) over Files (wiki features/project-files
 * § WebDAV; planned/files-drive P4-1): `/dav/<organization>/<project>/…`
 * shows exactly a project's Files — its top-level files, repositories at
 * their default branch, data and wiki, as Files lays them out — and
 * `/dav/Shared with me/<name>/…` what is shared with the caller, from any
 * organization (Files shows that list on every organization's page; a drive
 * shows it once, beside the organizations).
 *
 * A protocol adapter and nothing more: every read and write is a request of
 * Files' own API (`/api/projects/:id/files…`) made as the caller, through the
 * gateway's front door (`call`), so access, shares, app-grant limits, quotas,
 * the activity log (`via: 'sync'`) and the bytes' path are Files' own — no
 * second access check, no second path to the bytes. WebDAV keeps only its
 * locks and dead properties (src/store/dav.ts).
 *
 * Sign-in: HTTP Basic whose password is a token (an app password: a
 * Files-only personal token; any tavya token works), the user name ignored;
 * or `Authorization: Bearer` (a CLI login). Never a browser cookie, so no
 * page can make a mounted drive act. Failed attempts are limited per address.
 * Nothing the caller cannot read is ever named: it answers 404.
 */

export interface WebDavDeps {
  db: SqlDatabase;
  /** Who a token acts as (the principal its locks are bound to), or undefined when it is no credential here. */
  authenticate(token: string, req: http.IncomingMessage): Promise<{ principal: string } | undefined>;
  /** A request of the gateway's own API as the token's holder (the front door: every check a request of theirs gets).
   * A stream body (a PUT's own request) is piped with backpressure: the client is read only as fast as Files takes it. */
  call(token: string, method: string, target: string, init?: { headers?: Record<string, string>; body?: string | NodeJS.ReadableStream; signal?: AbortSignal }): Promise<Response>;
  clientAddress(req: http.IncomingMessage): string;
  now?: () => number;
}

/** Failed sign-ins answered 401 per address in `windowMs`; after them a wrong password is answered 429 until the window ends (a right one always gets in). */
export const AUTH_FAILURES = { max: 30, windowMs: 10 * 60_000 } as const;
/** Below this a PUT goes in one request (staged); at or above it, and into data, in resumable parts (as the console sends them). */
export const RESUMABLE_FROM = 16 * 1024 * 1024;
/** A PROPFIND reads a big folder's first page this size (then LISTING_PAGE_MAX at a time), writing each as it comes. */
export const LISTING_PAGE = 5_000;
/** How long a caller's lists (organizations, projects, shares) are reused. */
const LIST_TTL_MS = 30_000;

const ALLOW = 'OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, COPY, MOVE, PROPFIND, PROPPATCH, LOCK, UNLOCK';
/** Live properties a client cannot set. */
const PROTECTED = new Set(['getetag', 'getcontentlength', 'getlastmodified', 'resourcetype', 'lockdiscovery', 'supportedlock', 'creationdate',
  'getcontenttype', 'displayname', 'quota-used-bytes', 'quota-available-bytes']);
/** What allprop answers (quota is only ever asked for: RFC 4331). */
const ALLPROP = ['resourcetype', 'displayname', 'getcontentlength', 'getlastmodified', 'getetag', 'getcontenttype', 'supportedlock', 'lockdiscovery'];

class DavError extends Error {
  constructor(readonly status: number, message: string, readonly body?: string, readonly headers: Record<string, string> = {}) { super(message); }
}

interface Organization { id: string; slug: string; name: string; previousSlugs?: string[] }
interface Project { id: string; name: string; organizationId?: string; createdAt?: number; folder: string }
interface Shared { id: string; projectId: string; organizationId: string; path: string; name: string; kind: 'file' | 'folder'; folder: string }

/** Where a WebDAV path is. */
type Place =
  | { kind: 'root' }
  | { kind: 'organization'; organization: Organization }
  | { kind: 'shared-root' }
  /** A path of a project's Files, reached as `base` (`<organization>/<project>`, or `Shared with me/<name>` through a share).
   * `reader`: the caller reads the project itself (not only through a share). */
  | { kind: 'files'; organizationId: string; base: string[]; projectId: string; path: string; share?: Shared; reader: boolean };

/** One item as Files answers it. */
interface Node { kind: 'directory' | 'file' | 'symlink' | 'submodule'; size?: number; version?: string; modified?: number;
  entries?: Array<{ name: string; kind: string; size?: number; modified?: number; version?: string }>; next?: string }

interface Caller { token: string; principal: string; key: string }

export class WebDav {
  private readonly failures = new Map<string, { count: number; until: number }>();
  private readonly lists = new Map<string, { at: number; value: Promise<unknown> }>();
  /** A listing's first page, then each page after it (tests make them small). */
  listingPage = LISTING_PAGE;
  restPage = LISTING_PAGE_MAX;
  /** Live locks one person may hold in one project (tests make it small). */
  locksPerPrincipal: number = DAV_LIMITS.locksPerPrincipal;
  constructor(private readonly deps: WebDavDeps) {}

  private now(): number { return (this.deps.now ?? Date.now)(); }

  /** Answer one request under `/dav`. */
  async handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    res.setHeader('dav', '1, 2');
    res.setHeader('ms-author-via', 'DAV');
    res.setHeader('cache-control', 'private, no-cache');
    try {
      // OPTIONS says what this is to anyone (Windows asks before signing in); it names nothing.
      if (method === 'OPTIONS') { drain(req); res.writeHead(200, { allow: ALLOW, 'content-length': '0' }); return void res.end(); }
      // A fragment is never part of what a request names (a `#` in a name arrives as %23).
      if ((req.url ?? '').includes('#')) throw new DavError(400, 'A request names no fragment');
      const caller = await this.signIn(req, res);
      if (!caller) return;
      const segments = davSegments(url.pathname);
      if (!segments) throw new DavError(404, 'Nothing here');
      switch (method) {
        case 'PROPFIND': return await this.propfind(req, res, caller, segments);
        case 'GET': case 'HEAD': return await this.get(req, res, caller, segments, method === 'HEAD');
        case 'PUT': return await this.put(req, res, caller, segments);
        case 'MKCOL': return await this.mkcol(req, res, caller, segments);
        case 'DELETE': return await this.delete(req, res, caller, segments);
        case 'COPY': case 'MOVE': return await this.copyMove(req, res, caller, segments, method);
        case 'PROPPATCH': return await this.proppatch(req, res, caller, segments);
        case 'LOCK': return await this.lock(req, res, caller, segments);
        case 'UNLOCK': return await this.unlock(req, res, caller, segments);
        default: drain(req); res.writeHead(405, { allow: ALLOW, 'content-length': '0' }); return void res.end();
      }
    } catch (error) {
      drain(req);
      if (res.headersSent) return void res.destroy();
      if (error instanceof DavXmlError) return this.answer(res, 400, error.message);
      if (error instanceof DavError) {
        if (error.body) { res.writeHead(error.status, { 'content-type': 'application/xml; charset=utf-8', ...error.headers }); return void res.end(error.body); }
        return this.answer(res, error.status, error.message, error.headers);
      }
      console.warn('[webdav]', error instanceof Error ? error.stack ?? error.message : error);
      return this.answer(res, 502, 'Files could not be reached');
    }
  }

  private answer(res: http.ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
    const body = `${message}\n`;
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': String(Buffer.byteLength(body)), ...headers });
    res.end(body);
  }

  // ── sign-in ────────────────────────────────────────────────────────────

  private async signIn(req: http.IncomingMessage, res: http.ServerResponse): Promise<Caller | undefined> {
    const header = req.headers.authorization ?? '';
    let token: string | undefined;
    const basic = /^Basic\s+(\S+)$/i.exec(header);
    if (basic) {
      const decoded = Buffer.from(basic[1]!, 'base64').toString('utf8');
      // The user name is ignored: the password (a token) says who it is.
      token = decoded.includes(':') ? decoded.slice(decoded.indexOf(':') + 1) : undefined;
    } else if (/^Bearer\s+\S+$/i.test(header)) token = header.replace(/^Bearer\s+/i, '');
    // The credential first: a right one always gets in. Tokens are 256-bit, so the limit is not what stops guessing; it slows
    // a client retrying a wrong or revoked password, and never locks out everyone else behind the same address.
    const who = token ? await this.deps.authenticate(token, req) : undefined;
    if (!who || !token) {
      if (token) {
        const address = this.deps.clientAddress(req);
        const now = this.now();
        const failed = this.failures.get(address);
        if (this.failures.size > 50_000) for (const [key, value] of this.failures) if (value.until <= now) this.failures.delete(key);
        const bucket = failed && failed.until > now ? failed : { count: 0, until: now + AUTH_FAILURES.windowMs };
        bucket.count++;
        this.failures.set(address, bucket);
        if (bucket.count > AUTH_FAILURES.max) {
          drain(req);
          this.answer(res, 429, 'Too many failed sign-ins from this network: try again later.', { 'retry-after': String(Math.ceil((bucket.until - now) / 1000)) });
          return undefined;
        }
      }
      drain(req);
      this.answer(res, 401, 'Sign in with an app password (Files → ⋯ → Connect a drive…).', { 'www-authenticate': 'Basic realm="tavya", charset="UTF-8"' });
      return undefined;
    }
    return { token, principal: who.principal, key: crypto.createHash('sha256').update(token).digest('hex').slice(0, 32) };
  }

  // ── where a path is ────────────────────────────────────────────────────

  private cached<T>(caller: Caller, name: string, load: () => Promise<T>): Promise<T> {
    const key = `${caller.key}:${name}`;
    const now = this.now();
    const hit = this.lists.get(key);
    if (hit && now - hit.at < LIST_TTL_MS) return hit.value as Promise<T>;
    if (this.lists.size > 5_000) for (const [stale, value] of this.lists) if (now - value.at >= LIST_TTL_MS) this.lists.delete(stale);
    const value = load();
    value.catch(() => this.lists.delete(key));
    this.lists.set(key, { at: now, value });
    return value;
  }

  private async json<T>(caller: Caller, target: string): Promise<{ status: number; body: T }> {
    const answer = await this.deps.call(caller.token, 'GET', target);
    const text = await answer.text();
    let body: any;
    try { body = JSON.parse(text); } catch { body = { error: text }; }
    return { status: answer.status, body };
  }

  private organizations(caller: Caller): Promise<Organization[]> {
    return this.cached(caller, 'organizations', async () => {
      const answer = await this.json<Organization[]>(caller, '/api/organizations');
      return answer.status === 200 && Array.isArray(answer.body) ? answer.body : [];
    });
  }

  /** An organization's projects the caller reads, each with its folder name: the name made a path (projectFolder); two that
   * make the same one are told apart by id, the older keeping the plain name. */
  private projects(caller: Caller, organizationId: string): Promise<Project[]> {
    return this.cached(caller, `projects:${organizationId}`, async () => {
      const answer = await this.json<Array<Omit<Project, 'folder'>>>(caller, `/api/projects?organization=${encodeURIComponent(organizationId)}`);
      const projects = answer.status === 200 && Array.isArray(answer.body)
        ? answer.body.filter((project) => (project.organizationId ?? 'org_personal') === organizationId) : [];
      const taken = new Set<string>();
      const named = new Map<string, string>();
      for (const project of [...projects].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
        const plain = projectFolder(project.name);
        const folder = taken.has(plain) ? `${plain}-${project.id}` : plain;
        taken.add(folder);
        named.set(project.id, folder);
      }
      return projects.map((project) => ({ ...project, folder: named.get(project.id)! }));
    });
  }

  /** What is shared with the caller by name, each under one folder name (repeated names numbered in the order they were shared). */
  private shared(caller: Caller): Promise<Shared[]> {
    return this.cached(caller, 'shared', async () => {
      const rows: Array<Omit<Shared, 'folder'> & { sharedAt: number }> = [];
      let after: string | undefined;
      for (let page = 0; page < 20; page++) {
        const answer = await this.json<{ shared?: Array<Omit<Shared, 'folder'> & { sharedAt: number }>; next?: string }>(caller,
          `/api/files/shared-with-me?limit=500${after ? `&after=${encodeURIComponent(after)}` : ''}`);
        if (answer.status !== 200) break;
        rows.push(...answer.body.shared ?? []);
        after = answer.body.next;
        if (!after) break;
      }
      rows.sort((a, b) => a.sharedAt - b.sharedAt || a.id.localeCompare(b.id));
      const used = new Map<string, number>();
      return rows.map((row) => {
        const base = row.name || 'Shared';
        const n = (used.get(base.toLowerCase()) ?? 0) + 1;
        used.set(base.toLowerCase(), n);
        const dot = row.kind === 'file' ? base.lastIndexOf('.') : -1;
        const folder = n === 1 ? base : dot > 0 ? `${base.slice(0, dot)} (${n})${base.slice(dot)}` : `${base} (${n})`;
        return { id: row.id, projectId: row.projectId, organizationId: row.organizationId, path: row.path, name: row.name, kind: row.kind, folder };
      });
    });
  }

  private async place(caller: Caller, segments: readonly string[]): Promise<Place> {
    if (!segments.length) return { kind: 'root' };
    const [first, second, ...rest] = segments;
    if (first === SHARED_FOLDER) {
      if (second === undefined) {
        if (!(await this.shared(caller)).length) throw new DavError(404, 'Nothing here');
        return { kind: 'shared-root' };
      }
      const share = (await this.shared(caller)).find((item) => item.folder === second);
      if (!share || (share.kind === 'file' && rest.length)) throw new DavError(404, 'Nothing here');
      return this.sharePlace(caller, share, rest);
    }
    const organization = (await this.organizations(caller))
      .find((org) => org.slug === first || org.id === first || (org.previousSlugs ?? []).includes(first!));
    if (!organization) throw new DavError(404, 'Nothing here');
    if (second === undefined) return { kind: 'organization', organization };
    const projects = await this.projects(caller, organization.id);
    const project = projects.find((candidate) => candidate.folder === second) ?? projects.find((candidate) => candidate.id === second);
    if (!project) throw new DavError(404, 'Nothing here');
    return { kind: 'files', organizationId: organization.id, base: [organization.slug, project.folder], projectId: project.id, path: rest.join('/'), reader: true };
  }

  private async sharePlace(caller: Caller, share: Shared, inside: readonly string[]): Promise<Extract<Place, { kind: 'files' }>> {
    const reader = (await this.projects(caller, share.organizationId)).some((project) => project.id === share.projectId);
    return { kind: 'files', organizationId: share.organizationId, base: [SHARED_FOLDER, share.folder], projectId: share.projectId,
      path: [share.path, ...inside].join('/'), share, reader };
  }

  /** A path the caller writes to: a project's Files (never the lists above them). */
  private async filesPlace(caller: Caller, segments: readonly string[]): Promise<Extract<Place, { kind: 'files' }>> {
    const place = await this.place(caller, segments);
    if (place.kind !== 'files') throw new DavError(403, 'Organizations and projects are made in tavya, not here.');
    return place;
  }

  // ── Files' answers ─────────────────────────────────────────────────────

  private filesRoute(place: Extract<Place, { kind: 'files' }>, suffix = ''): string {
    return `/api/projects/${encodeURIComponent(place.projectId)}/files${suffix}`;
  }

  /** What Files says is at a path (a folder with at most `limit` entries after `after`), or undefined when nothing is. */
  private async stat(caller: Caller, place: Extract<Place, { kind: 'files' }>, options: { limit?: number; after?: string } = {}): Promise<Node | undefined> {
    const query = new URLSearchParams({ path: place.path, versions: '1', limit: String(options.limit ?? 1) });
    if (options.after !== undefined) query.set('after', options.after);
    const answer = await this.json<Node & { error?: string }>(caller, `${this.filesRoute(place)}?${query}`);
    if (answer.status === 200) return answer.body;
    if (answer.status === 404) return undefined;
    return this.refused(caller, place, answer.status, answer.body.error);
  }

  /** A refusal from Files, as WebDAV says it: nothing the caller cannot read is named (404). */
  private async refused(caller: Caller, place: Extract<Place, { kind: 'files' }>, status: number, error?: string): Promise<never> {
    if (status === 403 && !place.share) {
      // Refused at the project's door (no read access at all) reads as nothing there; inside it (a viewer writing) as forbidden.
      const readable = await this.json(caller, `${this.filesRoute(place)}?path=&limit=1`);
      if (readable.status !== 200) throw new DavError(404, 'Nothing here');
    }
    if (status === 401) throw new DavError(401, 'Sign in again', undefined, { 'www-authenticate': 'Basic realm="tavya", charset="UTF-8"' });
    throw new DavError(status === 413 ? 413 : status === 507 ? 507 : status === 404 ? 404 : status === 403 ? 403 : status === 423 ? 423 : status === 429 ? 503 : 502,
      error || 'Files refused');
  }

  private async change(caller: Caller, place: Extract<Place, { kind: 'files' }>, changes: unknown[]): Promise<{ status: number; body: any }> {
    const answer = await this.deps.call(caller.token, 'POST', this.filesRoute(place, '/changes'), { headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ changes, via: 'sync' }) });
    const text = await answer.text();
    let body: any;
    try { body = JSON.parse(text); } catch { body = { error: text }; }
    return { status: answer.status, body };
  }

  // ── locks ──────────────────────────────────────────────────────────────

  private ifLists(req: http.IncomingMessage): IfList[] | undefined {
    const header = req.headers.if;
    return typeof header === 'string' && header.trim() ? parseIf(header) : undefined;
  }

  /** The If header holds (412 otherwise), its tokens judged against the locks of each path it names. */
  private async checkIf(caller: Caller, req: http.IncomingMessage, segments: readonly string[], lists: IfList[] | undefined): Promise<void> {
    if (!lists) return;
    const requestPath = davHref(segments, false);
    const holds = await evaluateIf(lists, requestPath, async (href) => {
      const at = davSegments(href.replace(/\/$/, ''));
      if (!at) return { tokens: [] };
      try {
        const place = await this.place(caller, at);
        if (place.kind !== 'files') return { tokens: [] };
        const [node, locks] = await Promise.all([this.stat(caller, place).catch(() => undefined),
          locksCovering(this.deps.db, place.projectId, place.path, this.now())]);
        return { ...(node?.version ? { etag: `"${node.version}"` } : {}), tokens: locks.map((lock) => lock.token) };
      } catch { return { tokens: [] }; }
    });
    if (!holds) throw new DavError(412, 'The If header does not hold');
  }

  /**
   * Whether the caller may change `path` (and, `within`, everything below it)
   * given the locks there: each lock must be the caller's, with its token
   * submitted (shared locks: one of them). `membership`: the folder holding
   * it gains or loses a member, so that folder's own locks count too.
   */
  private async checkLocks(caller: Caller, place: Extract<Place, { kind: 'files' }>, tokens: readonly string[], options: { within?: boolean; membership?: boolean } = {}): Promise<void> {
    const now = this.now();
    const db = this.deps.db;
    const paths = [place.path, ...(options.membership && place.path ? [parentPath(place.path)] : [])];
    const locks = new Map<string, DavLock>();
    for (const path of paths) for (const lock of await locksCovering(db, place.projectId, path, now))
      if (path === place.path || lock.path === path || lock.depth === 'infinity') locks.set(lock.token, lock);
    if (options.within) for (const lock of await locksWithin(db, place.projectId, place.path, now)) locks.set(lock.token, lock);
    const blocking: DavLock[] = [];
    const byPath = new Map<string, DavLock[]>();
    for (const lock of locks.values()) (byPath.get(lock.path) ?? byPath.set(lock.path, []).get(lock.path)!).push(lock);
    for (const group of byPath.values()) {
      const held = (lock: DavLock) => tokens.includes(lock.token) && lock.principal === caller.principal;
      const exclusive = group.filter((lock) => lock.scope === 'exclusive');
      if (exclusive.length ? !exclusive.every(held) : !group.some(held)) blocking.push(group[0]!);
    }
    if (blocking.length) {
      const hrefs = blocking.map((lock) => `<D:href>${escapeXml(this.pathHref(place, lock.path))}</D:href>`).join('');
      throw new DavError(423, 'Locked', davError('lock-token-submitted', hrefs));
    }
  }

  /** A Files path as a WebDAV href under the folder the request came through. Through a share, a path above the share
   * (a lock taken on a folder holding it) is the share itself: as far up as the caller can see. */
  private pathHref(place: Extract<Place, { kind: 'files' }>, path: string): string {
    if (place.share) {
      const root = place.share.path;
      const inside = path === root || !(root === '' || path.startsWith(`${root}/`)) ? [] : path.slice(root ? root.length + 1 : 0).split('/');
      return davHref([...place.base, ...inside], false);
    }
    return davHref([...place.base, ...(path ? path.split('/') : [])], false);
  }

  /** How a lock reads at a place: its root there, and its owner only to whom reads the project (or holds the lock). */
  private lockView(place: Extract<Place, { kind: 'files' }>, caller: Caller): LockView {
    return (lock) => ({ root: this.pathHref(place, lock.path), owner: place.reader || lock.principal === caller.principal });
  }

  private lockDiscovery(locks: readonly DavLock[], view: LockView): string {
    return locks.map((lock) => {
      const seen = view(lock);
      return `<D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:${lock.scope}/></D:lockscope>`
        + `<D:depth>${lock.depth === 'infinity' ? 'infinity' : '0'}</D:depth>${lock.owner !== undefined && seen.owner ? `<D:owner>${lock.owner}</D:owner>` : ''}`
        + `<D:timeout>Second-${Math.max(0, Math.round((lock.expiresAt - this.now()) / 1000))}</D:timeout>`
        + `<D:locktoken><D:href>${escapeXml(lock.token)}</D:href></D:locktoken><D:lockroot><D:href>${escapeXml(seen.root)}</D:href></D:lockroot></D:activelock>`;
    }).join('');
  }

  // ── PROPFIND ───────────────────────────────────────────────────────────

  private async propfind(req: http.IncomingMessage, res: http.ServerResponse, caller: Caller, segments: string[]): Promise<void> {
    const depth = parseDepth(req.headers.depth, 'infinity');
    if (depth === undefined) throw new DavError(400, 'Depth is 0, 1 or infinity');
    if (depth === 'infinity') {
      drain(req);
      throw new DavError(403, 'Depth infinity is not answered', davError('propfind-finite-depth'));
    }
    const body = await readSmall(req);
    const request = propfindRequest(body.length ? parseXml(body) : undefined);
    const place = await this.place(caller, segments);
    const organizationId = place.kind === 'organization' ? place.organization.id : place.kind === 'files' ? place.organizationId : undefined;
    const quota = wantsQuota(request) && organizationId ? await this.quota(caller, organizationId) : undefined;
    const writeHead = () => res.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' });
    if (place.kind !== 'files') {
      // The lists above Files: organizations and Shared with me, an organization's projects, what is shared.
      const self = this.entryXml(request, davHref(segments, true), { folder: true, name: segments.at(-1) ?? 'tavya' }, [], [], quota);
      const children: string[] = [];
      if (depth === '1') {
        if (place.kind === 'root') {
          for (const org of await this.organizations(caller))
            children.push(this.entryXml(request, davHref([org.slug], true), { folder: true, name: org.slug }, [], [], undefined));
          if ((await this.shared(caller)).length)
            children.push(this.entryXml(request, davHref([SHARED_FOLDER], true), { folder: true, name: SHARED_FOLDER }, [], [], undefined));
        }
        if (place.kind === 'organization') for (const project of await this.projects(caller, place.organization.id))
          children.push(this.entryXml(request, davHref([place.organization.slug, project.folder], true), { folder: true, name: project.folder }, [], [], quota));
        if (place.kind === 'shared-root') for (const share of await this.shared(caller)) {
          const node = await this.stat(caller, await this.sharePlace(caller, share, [])).catch(() => undefined);
          if (!node) continue;
          children.push(this.entryXml(request, davHref([SHARED_FOLDER, share.folder], node.kind === 'directory'), this.itemOf(share.folder, node), [], [], undefined));
        }
      }
      writeHead();
      return void res.end(`${MULTISTATUS_OPEN}${self}${children.join('')}${MULTISTATUS_CLOSE}`);
    }
    const node = await this.stat(caller, place);
    const name = segments.at(-1) ?? '';
    if (!node) throw new DavError(404, 'Nothing here');
    const folder = node.kind === 'directory';
    const now = this.now();
    const [ownProps, ownLocks] = await Promise.all([propertiesOf(this.deps.db, place.projectId, place.path), locksCovering(this.deps.db, place.projectId, place.path, now)]);
    const view = this.lockView(place, caller);
    writeHead();
    res.write(MULTISTATUS_OPEN);
    res.write(this.entryXml(request, davHref(segments, folder), this.itemOf(name, node), ownProps, ownLocks, quota, view));
    if (folder && depth === '1') {
      const [props, locksBelow] = await Promise.all([childProperties(this.deps.db, place.projectId, place.path),
        childLocks(this.deps.db, place.projectId, place.path, now)]);
      const inherited = ownLocks.filter((lock) => lock.depth === 'infinity');
      const lockedBelow = new Map<string, DavLock[]>();
      for (const lock of locksBelow) (lockedBelow.get(lock.path) ?? lockedBelow.set(lock.path, []).get(lock.path)!).push(lock);
      // A big folder streams: a small first page is read and written at once (the first byte), then the rest a page of
      // Files' largest (LISTING_PAGE_MAX) at a time, each written as it is turned into XML, with backpressure.
      let page = await this.stat(caller, place, { limit: this.listingPage });
      while (page) {
        const entries = page.entries ?? [];
        for (let at = 0; at < entries.length; at += 1_000) {
          let chunk = '';
          for (const entry of entries.slice(at, at + 1_000)) {
            const childPath = place.path ? `${place.path}/${entry.name}` : entry.name;
            const locks = [...inherited, ...lockedBelow.get(childPath) ?? []];
            chunk += this.entryXml(request, davHref([...segments, entry.name], entry.kind === 'directory'), this.itemOf(entry.name, entry as Node),
              props.get(childPath) ?? [], locks, quota, view);
          }
          if (!res.write(chunk)) await new Promise((resolve) => res.once('drain', resolve));
          if (res.destroyed) return;
        }
        page = page.next !== undefined ? await this.stat(caller, place, { limit: this.restPage, after: page.next }) : undefined;
      }
    }
    res.end(MULTISTATUS_CLOSE);
  }

  private itemOf(name: string, node: Pick<Node, 'kind' | 'size' | 'version' | 'modified'>): Item {
    return { folder: node.kind === 'directory', name, ...(node.size !== undefined && node.kind !== 'directory' ? { size: node.size } : {}),
      ...(node.version && node.kind !== 'directory' ? { etag: `"${node.version}"` } : {}), ...(node.modified !== undefined ? { modified: node.modified } : {}) };
  }

  private async quota(caller: Caller, organizationId: string): Promise<{ used: number; available?: number } | undefined> {
    return this.cached(caller, `quota:${organizationId}`, async () => {
      const answer = await this.json<{ organization?: { usedBytes: number; quotaBytes: number | null } }>(caller,
        `/api/organizations/${encodeURIComponent(organizationId)}/storage-usage`);
      const org = answer.status === 200 ? answer.body.organization : undefined;
      if (!org) return undefined;
      return { used: org.usedBytes, ...(org.quotaBytes != null ? { available: Math.max(0, org.quotaBytes - org.usedBytes) } : {}) };
    });
  }

  /** One `<D:response>` of a PROPFIND. */
  private entryXml(request: PropfindRequest, href: string, item: Item, dead: readonly DeadProperty[], locks: readonly DavLock[],
    quota: { used: number; available?: number } | undefined, view: LockView = () => ({ root: href, owner: true })): string {
    const live = (name: string): string | undefined => {
      switch (name) {
        case 'resourcetype': return item.folder ? '<D:collection/>' : '';
        case 'displayname': return escapeXml(item.name);
        case 'getcontentlength': return item.folder ? undefined : String(item.size ?? 0);
        case 'getlastmodified': return item.modified !== undefined ? httpDate(item.modified) : undefined;
        case 'getetag': return item.etag !== undefined ? escapeXml(item.etag) : undefined;
        case 'getcontenttype': return item.folder ? undefined : contentType(item.name);
        case 'supportedlock': return '<D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>'
          + '<D:lockentry><D:lockscope><D:shared/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>';
        case 'lockdiscovery': return this.lockDiscovery(locks, view);
        case 'quota-used-bytes': return quota ? String(quota.used) : undefined;
        case 'quota-available-bytes': return quota?.available !== undefined ? String(quota.available) : undefined;
        default: return undefined;
      }
    };
    const deadOf = (ns: string, name: string) => dead.find((prop) => prop.ns === ns && prop.name === name);
    if (request.kind === 'propname') {
      const names = [...ALLPROP.filter((name) => live(name) !== undefined).map((name) => propName(DAV, name)), ...dead.map((prop) => propName(prop.ns, prop.name))];
      return response(href, propstat('200 OK', names));
    }
    const found: string[] = [], missing: string[] = [];
    const wanted = request.kind === 'allprop' ? [...ALLPROP.map((name) => ({ ns: DAV, name })), ...request.include] : request.props;
    for (const { ns, name } of wanted) {
      const value = ns === DAV ? live(name) : undefined;
      if (value !== undefined) { found.push(propXml(DAV, name, value)); continue; }
      const stored = deadOf(ns, name);
      if (stored) { found.push(stored.value); continue; }
      if (request.kind === 'prop' || (ns !== DAV || !ALLPROP.includes(name))) missing.push(propName(ns, name));
    }
    if (request.kind === 'allprop') for (const prop of dead) if (!wanted.some((one) => one.ns === prop.ns && one.name === prop.name)) found.push(prop.value);
    return response(href, propstat('200 OK', found) + propstat('404 Not Found', missing));
  }

  // ── GET / HEAD ─────────────────────────────────────────────────────────

  private async get(req: http.IncomingMessage, res: http.ServerResponse, caller: Caller, segments: string[], head: boolean): Promise<void> {
    drain(req);
    const place = await this.place(caller, segments);
    if (place.kind !== 'files') return this.folderPage(res, segments, head);
    const node = await this.stat(caller, place);
    if (!node) throw new DavError(404, 'Nothing here');
    if (node.kind === 'directory') return this.folderPage(res, segments, head);
    const headers: Record<string, string> = {};
    for (const name of ['range', 'if-range', 'if-none-match', 'if-match'] as const) {
      const value = req.headers[name];
      if (typeof value === 'string') headers[name] = value;
    }
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const answer = await this.deps.call(caller.token, head ? 'HEAD' : 'GET', `${this.filesRoute(place, '/raw')}?path=${encodeURIComponent(place.path)}`,
      { headers, signal: abort.signal });
    if (answer.status !== 200 && answer.status !== 206 && answer.status !== 304 && answer.status !== 412 && answer.status !== 416) {
      const text = await answer.text().catch(() => '');
      let error: string | undefined;
      try { error = JSON.parse(text).error; } catch {}
      return this.refused(caller, place, answer.status, error);
    }
    // Files' own headers, as its raw route serves the bytes: its type (an active document only under a CSP sandbox, so a writer's
    // page never runs on this origin), disposition and nosniff. Never a type of WebDAV's own guessing.
    const out: Record<string, string> = {};
    for (const name of ['etag', 'content-length', 'content-range', 'accept-ranges', 'content-type', 'content-disposition', 'content-security-policy', 'x-content-type-options']) {
      const value = answer.headers.get(name);
      if (value) out[name] = value;
    }
    if ((answer.status === 200 || answer.status === 206) && node.modified !== undefined) out['last-modified'] = httpDate(node.modified);
    res.writeHead(answer.status, out);
    if (head || !answer.body) { await answer.body?.cancel().catch(() => undefined); return void res.end(); }
    await pipeline(Readable.fromWeb(answer.body as import('node:stream/web').ReadableStream<Uint8Array>), res).catch(() => { if (!res.writableEnded) res.destroy(); });
  }

  /** A folder opened in a browser: its address, nothing listed (a mount lists with PROPFIND). */
  private folderPage(res: http.ServerResponse, segments: string[], head: boolean): void {
    const body = `<!doctype html><meta charset="utf-8"><title>${escapeXml(segments.at(-1) ?? 'tavya')}</title>`
      + `<p>This is a WebDAV folder of tavya Files. Connect a drive to it (Files → ⋯ → Connect a drive…).</p>`;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': String(Buffer.byteLength(body)) });
    res.end(head ? undefined : body);
  }

  // ── PUT ────────────────────────────────────────────────────────────────

  private async put(req: http.IncomingMessage, res: http.ServerResponse, caller: Caller, segments: string[]): Promise<void> {
    if (req.headers['content-range']) { drain(req); throw new DavError(400, 'PUT with Content-Range is not taken: send the whole file'); }
    const place = await this.filesPlace(caller, segments);
    const name = segments.at(-1)!;
    if (!place.path || (place.share && place.share.kind === 'folder' && place.path === place.share.path)) { drain(req); throw new DavError(405, 'A folder is not a file'); }
    const lists = this.ifLists(req);
    const [node, parent] = await Promise.all([this.stat(caller, place), this.stat(caller, { ...place, path: parentPath(place.path) })]);
    if (!parent || parent.kind !== 'directory') { drain(req); throw new DavError(409, 'Its folder does not exist'); }
    if (node?.kind === 'directory') { drain(req); throw new DavError(405, 'A folder is there'); }
    await this.checkIf(caller, req, segments, lists);
    const etag = node?.version ? `"${node.version}"` : undefined;
    const ifMatch = req.headers['if-match'], ifNoneMatch = req.headers['if-none-match'];
    if (typeof ifNoneMatch === 'string' && (ifNoneMatch.trim() === '*' ? node : etag && ifNoneMatch.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag)))
      { drain(req); throw new DavError(412, 'It exists'); }
    if (typeof ifMatch === 'string' && (ifMatch.trim() === '*' ? !node : !etag || !ifMatch.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag)))
      { drain(req); throw new DavError(412, 'It changed (or is not there)', undefined, etag ? { etag } : {}); }
    await this.checkLocks(caller, place, submittedTokens(lists ?? []), { membership: !node });
    // What desktops leave behind is taken and not kept (src/domain/dav.ts desktopJunk).
    if (desktopJunk(name)) {
      await consume(req);
      res.writeHead(node ? 204 : 201, { 'content-length': '0' });
      return void res.end();
    }
    // Never a silent overwrite of a newer version: a condition the client gave is checked again under the write's lock.
    const expect = typeof ifMatch === 'string' && ifMatch.trim() !== '*' ? node?.version ?? null
      : typeof ifNoneMatch === 'string' && ifNoneMatch.trim() === '*' ? null : undefined;
    const written = await this.upload(caller, place, req, expect);
    const after = written.versions?.[place.path] ?? (await this.stat(caller, place).catch(() => undefined))?.version;
    res.writeHead(node ? 204 : 201, { 'content-length': '0', ...(after ? { etag: `"${after}"` } : {}) });
    res.end();
  }

  /**
   * The request's bytes written at `place`: through Files' resumable uploads
   * (parts chunked into the data's repository as they arrive, any size) when
   * the size is known and large, else Files' one-request upload; then one
   * change, as Files writes.
   */
  private async upload(caller: Caller, place: Extract<Place, { kind: 'files' }>, req: http.IncomingMessage, expect: string | null | undefined)
    : Promise<{ versions?: Record<string, string> }> {
    const declared = req.headers['content-length'] ?? req.headers['x-expected-entity-length'];
    const size = typeof declared === 'string' && /^\d{1,16}$/.test(declared.trim()) ? Number(declared) : undefined;
    let upload: string | undefined;
    if (size !== undefined && size >= RESUMABLE_FROM) upload = await this.resumable(caller, place, req, size);
    if (!upload) {
      const answer = await this.deps.call(caller.token, 'POST', this.filesRoute(place, '/uploads'),
        { headers: { 'content-type': 'application/octet-stream' }, body: req });
      const body = await answer.json().catch(() => ({})) as { upload?: string; error?: string };
      if (answer.status !== 200 && answer.status !== 201 || !body.upload) return this.refused(caller, place, answer.status, body.error);
      upload = body.upload;
    }
    const changed = await this.change(caller, place, [{ op: 'write', path: place.path, upload, ...(expect !== undefined ? { expect } : {}) }]);
    if (changed.status === 409) throw new DavError(expect !== undefined ? 412 : 409, changed.body.error ?? 'It changed meanwhile');
    if (changed.status !== 200) return this.refused(caller, place, changed.status, changed.body.error);
    return changed.body;
  }

  /** A resumable upload of the request's `size` bytes, sent as one part; undefined when Files takes this place only in one request (a repository). */
  private async resumable(caller: Caller, place: Extract<Place, { kind: 'files' }>, req: http.IncomingMessage, size: number): Promise<string | undefined> {
    const created = await this.deps.call(caller.token, 'POST', this.filesRoute(place, '/uploads'), { headers: { 'tus-resumable': '1.0.0',
      'upload-length': String(size), 'upload-metadata': `path ${Buffer.from(place.path).toString('base64')}` } });
    const made = await created.json().catch(() => ({})) as { upload?: string; error?: string };
    if (created.status === 507) throw new DavError(507, made.error ?? 'Not enough storage');
    if (created.status !== 201 || !made.upload) {
      if (created.status === 404 || created.status === 401) return this.refused(caller, place, created.status, made.error);
      return undefined;
    }
    const location = created.headers.get('location')!;
    const abort = new AbortController();
    req.on('close', () => { if (!req.complete) abort.abort(); });
    const sent = await this.deps.call(caller.token, 'PATCH', location, { headers: { 'tus-resumable': '1.0.0', 'content-type': 'application/offset+octet-stream',
      'upload-offset': '0', 'content-length': String(size) }, body: req, signal: abort.signal }).catch(() => undefined);
    const offset = Number(sent?.headers.get('upload-offset') ?? -1);
    if (!sent || sent.status !== 204 || offset !== size) {
      const error = sent ? (await sent.json().catch(() => ({})) as { error?: string }).error : undefined;
      await this.deps.call(caller.token, 'DELETE', location, { headers: { 'tus-resumable': '1.0.0' } }).catch(() => undefined);
      if (sent?.status === 507) throw new DavError(507, error ?? 'Not enough storage');
      throw new DavError(sent?.status === 413 ? 413 : 400, error ?? 'The file did not arrive whole');
    }
    return made.upload;
  }

  // ── MKCOL ──────────────────────────────────────────────────────────────

  private async mkcol(req: http.IncomingMessage, res: http.ServerResponse, caller: Caller, segments: string[]): Promise<void> {
    const body = await readSmall(req);
    if (body.length) throw new DavError(415, 'MKCOL takes no body');
    const place = await this.filesPlace(caller, segments);
    if (!place.path) throw new DavError(405, 'It exists');
    const [node, parent] = await Promise.all([this.stat(caller, place), this.stat(caller, { ...place, path: parentPath(place.path) })]);
    if (node) throw new DavError(405, 'It exists');
    if (!parent || parent.kind !== 'directory') throw new DavError(409, 'Its folder does not exist');
    const lists = this.ifLists(req);
    await this.checkIf(caller, req, segments, lists);
    await this.checkLocks(caller, place, submittedTokens(lists ?? []), { membership: true });
    if (!desktopJunk(segments.at(-1)!)) {
      const changed = await this.change(caller, place, [{ op: 'mkdir', path: place.path }]);
      if (changed.status !== 200) return this.refused(caller, place, changed.status, changed.body.error);
    }
    res.writeHead(201, { 'content-length': '0' });
    res.end();
  }

  // ── DELETE ─────────────────────────────────────────────────────────────

  private async delete(req: http.IncomingMessage, res: http.ServerResponse, caller: Caller, segments: string[]): Promise<void> {
    drain(req);
    const place = await this.filesPlace(caller, segments);
    if (!place.path || (place.share && place.path === place.share.path)) throw new DavError(403, 'This folder can’t be deleted here');
    const node = await this.stat(caller, place);
    if (!node) {
      if (desktopJunk(segments.at(-1)!)) { res.writeHead(204, { 'content-length': '0' }); return void res.end(); }
      throw new DavError(404, 'Nothing here');
    }
    const lists = this.ifLists(req);
    await this.checkIf(caller, req, segments, lists);
    await this.checkLocks(caller, place, submittedTokens(lists ?? []), { within: true, membership: true });
    // Into Trash, as every delete in Files (restorable for 30 days).
    const changed = await this.change(caller, place, [{ op: 'delete', path: place.path }]);
    if (changed.status !== 200) return this.refused(caller, place, changed.status, changed.body.error);
    await dropProperties(this.deps.db, place.projectId, place.path);
    await removeLocksWithin(this.deps.db, place.projectId, place.path, this.now());
    res.writeHead(204, { 'content-length': '0' });
    res.end();
  }

  // ── COPY / MOVE ────────────────────────────────────────────────────────

  private async copyMove(req: http.IncomingMessage, res: http.ServerResponse, caller: Caller, segments: string[], method: 'COPY' | 'MOVE'): Promise<void> {
    drain(req);
    const target = destinationSegments(req.headers.destination, req.headers.host);
    if (!target) throw new DavError(req.headers.destination ? 502 : 400, req.headers.destination ? 'The destination is not on this server' : 'Destination is missing');
    const depth = parseDepth(req.headers.depth, 'infinity');
    if (!depth || depth === '1' || (method === 'MOVE' && depth !== 'infinity')) throw new DavError(400, 'Depth is 0 or infinity (MOVE: infinity)');
    const overwrite = String(req.headers.overwrite ?? 'T').trim().toUpperCase() !== 'F';
    const from = await this.filesPlace(caller, segments);
    const node = await this.stat(caller, from);
    const sourceJunk = desktopJunk(segments.at(-1)!);
    if (!node && !sourceJunk) throw new DavError(404, 'Nothing here');
    const to = await this.place(caller, target).catch((error) => { if (error instanceof DavError && error.status === 404) throw new DavError(409, 'Its destination folder does not exist'); throw error; });
    if (to.kind !== 'files' || !to.path) throw new DavError(403, 'Not a place in Files');
    if (to.projectId !== from.projectId) throw new DavError(502, 'Moving and copying go within one project');
    if (to.path === from.path) throw new DavError(403, 'The source and the destination are the same');
    if (to.path.startsWith(`${from.path}/`)) throw new DavError(409, 'A folder can’t go inside itself');
    const [existing, parent] = await Promise.all([this.stat(caller, to), this.stat(caller, { ...to, path: parentPath(to.path) })]);
    if (!parent || parent.kind !== 'directory') throw new DavError(409, 'Its destination folder does not exist');
    if (existing && !overwrite) throw new DavError(412, 'Something is at the destination');
    const lists = this.ifLists(req);
    await this.checkIf(caller, req, segments, lists);
    const tokens = submittedTokens(lists ?? []);
    if (method === 'MOVE' && node) await this.checkLocks(caller, from, tokens, { within: true, membership: true });
    await this.checkLocks(caller, to, tokens, { within: !!existing, membership: !existing });
    const done = () => { res.writeHead(existing ? 204 : 201, { 'content-length': '0' }); res.end(); };
    // A desktop's own files go nowhere (they were never kept).
    if (sourceJunk && !node || desktopJunk(target.at(-1)!)) return done();
    const changes: unknown[] = [];
    if (existing) changes.push({ op: 'delete', path: to.path });
    if (method === 'COPY' && depth === '0' && node!.kind === 'directory') changes.push({ op: 'mkdir', path: to.path });
    else changes.push({ op: method === 'MOVE' ? 'move' : 'copy', from: from.path, to: to.path });
    const changed = await this.change(caller, from, changes);
    if (changed.status !== 200) return this.refused(caller, from, changed.status, changed.body.error);
    const now = this.now();
    if (existing) await removeLocksWithin(this.deps.db, to.projectId, to.path, now);
    await carryProperties(this.deps.db, from.projectId, from.path, to.path, method === 'COPY', now);
    // Locks stay where they were taken: what moved away leaves them (RFC 4918 §7.7).
    if (method === 'MOVE') await removeLocksWithin(this.deps.db, from.projectId, from.path, now);
    done();
  }

  // ── PROPPATCH ──────────────────────────────────────────────────────────

  private async proppatch(req: http.IncomingMessage, res: http.ServerResponse, caller: Caller, segments: string[]): Promise<void> {
    const body = await readSmall(req);
    const update = propertyUpdate(parseXml(body));
    const place = await this.filesPlace(caller, segments);
    const node = await this.stat(caller, place);
    if (!node) throw new DavError(404, 'Nothing here');
    const lists = this.ifLists(req);
    await this.checkIf(caller, req, segments, lists);
    await this.checkLocks(caller, place, submittedTokens(lists ?? []));
    // Only who may change the file may change what is said about it.
    const writable = await this.json<{ writable?: boolean }>(caller, `${this.filesRoute(place)}?path=${encodeURIComponent(place.path)}&limit=1`);
    const protectedOnes = update.filter((change) => change.ns === DAV && PROTECTED.has(change.name));
    const href = davHref(segments, node.kind === 'directory');
    const status = (changes: typeof update, code: string) => propstat(code, changes.map((change) => propName(change.ns, change.name)));
    res.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' });
    if (protectedOnes.length || writable.body.writable === false) {
      const refused = writable.body.writable === false ? update : protectedOnes;
      const rest = update.filter((change) => !refused.includes(change));
      return void res.end(`${MULTISTATUS_OPEN}${response(href, status(refused, '403 Forbidden') + status(rest, '424 Failed Dependency'))}${MULTISTATUS_CLOSE}`);
    }
    // Kept as the client sent it (src/store/dav.ts); Files keeps its own modified times (what a version recorded), not these.
    const changes = update.map((change) => change.op === 'set'
      ? { op: 'set' as const, ns: change.ns, name: change.name, value: serializeElement(change.value) } : change);
    // Bounded (DAV_LIMITS): a property too big to keep, or more than a path may hold, is 507 (RFC 4918 §9.2.1); nothing else of it applies.
    const tooBig = changes.filter((change) => change.op === 'set' && Buffer.byteLength(change.value) + Buffer.byteLength(change.ns) + Buffer.byteLength(change.name) > DAV_LIMITS.propertyBytes);
    const insufficient = (refused: readonly unknown[]) => res.end(`${MULTISTATUS_OPEN}${response(href,
      status(update.filter((_, i) => refused.includes(changes[i])), '507 Insufficient Storage') + status(update.filter((_, i) => !refused.includes(changes[i])), '424 Failed Dependency'))}${MULTISTATUS_CLOSE}`);
    if (tooBig.length) return void insufficient(tooBig);
    try {
      await patchProperties(this.deps.db, place.projectId, place.path, changes, this.now());
    } catch (error) {
      if (error instanceof PropertyLimit) return void insufficient(changes.filter((change) => change.op === 'set'));
      throw error;
    }
    res.end(`${MULTISTATUS_OPEN}${response(href, status(update, '200 OK'))}${MULTISTATUS_CLOSE}`);
  }

  // ── LOCK / UNLOCK ──────────────────────────────────────────────────────

  private async lock(req: http.IncomingMessage, res: http.ServerResponse, caller: Caller, segments: string[]): Promise<void> {
    const body = await readSmall(req);
    const place = await this.filesPlace(caller, segments);
    const timeout = parseTimeout(req.headers.timeout);
    const now = this.now();
    const lists = this.ifLists(req);
    const answer = (status: number, lock: DavLock, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/xml; charset=utf-8', ...headers });
      res.end(`${XML_HEAD}<D:prop xmlns:D="DAV:"><D:lockdiscovery>${this.lockDiscovery([lock], () => ({ root: davHref(segments, false), owner: true }))}</D:lockdiscovery></D:prop>`);
    };
    if (!body.length) {
      // A refresh: the If header names the lock.
      const token = submittedTokens(lists ?? [])[0];
      const lock = token ? await getLock(this.deps.db, token, now) : undefined;
      const covering = lock ? (await locksCovering(this.deps.db, place.projectId, place.path, now)).some((one) => one.token === lock.token) : false;
      if (!lock || !covering || lock.principal !== caller.principal) throw new DavError(412, 'No such lock here', davError('lock-token-matches-request-uri'));
      return answer(200, (await refreshLock(this.deps.db, lock.token, timeout, now))!);
    }
    const asked = lockRequest(parseXml(body));
    const depth = parseDepth(req.headers.depth, 'infinity');
    if (depth !== '0' && depth !== 'infinity') throw new DavError(400, 'A lock’s depth is 0 or infinity');
    const node = await this.stat(caller, place);
    await this.checkIf(caller, req, segments, lists);
    let created = false;
    if (!node) {
      // A lock on nothing makes an empty file there (RFC 4918 §9.10.4), unless it is a desktop's own (never kept).
      const parent = await this.stat(caller, { ...place, path: parentPath(place.path) });
      if (!parent || parent.kind !== 'directory') throw new DavError(409, 'Its folder does not exist');
      await this.checkLocks(caller, place, submittedTokens(lists ?? []), { membership: true });
      if (!desktopJunk(segments.at(-1)!)) {
        const changed = await this.change(caller, place, [{ op: 'write', path: place.path, text: '', expect: null }]);
        if (changed.status !== 200) return this.refused(caller, place, changed.status, changed.body.error);
      }
      created = true;
    } else {
      // Only who may change it may lock it.
      const writable = await this.json<{ writable?: boolean }>(caller, `${this.filesRoute(place)}?path=${encodeURIComponent(place.path)}&limit=1`);
      if (writable.body.writable === false) throw new DavError(403, 'You can read this, not change it');
    }
    let lock: DavLock;
    try {
      // An owner over DAV_LIMITS.ownerBytes is not kept (the lock is): it would be repeated in every lockdiscovery the lock covers.
      const owner = asked.owner !== undefined && Buffer.byteLength(asked.owner) <= DAV_LIMITS.ownerBytes ? asked.owner : undefined;
      lock = await takeLock(this.deps.db, { projectId: place.projectId, path: place.path, depth: depth === 'infinity' && (!node || node.kind === 'directory') ? 'infinity' : '0',
        scope: asked.scope, ...(owner !== undefined ? { owner } : {}), principal: caller.principal, timeoutSeconds: timeout }, now, this.locksPerPrincipal);
    } catch (error) {
      if (error instanceof LockConflict) throw new DavError(423, 'Locked', davError('no-conflicting-lock', `<D:href>${escapeXml(this.pathHref(place, error.path))}</D:href>`));
      if (error instanceof LockLimit) throw new DavError(403, `You hold ${error.limit} locks in this project already: unlock some, or wait for them to time out.`);
      throw error;
    }
    answer(created ? 201 : 200, lock, { 'lock-token': `<${lock.token}>` });
  }

  private async unlock(req: http.IncomingMessage, res: http.ServerResponse, caller: Caller, segments: string[]): Promise<void> {
    drain(req);
    const token = /^<(.+)>$/.exec(String(req.headers['lock-token'] ?? '').trim())?.[1];
    if (!token) throw new DavError(400, 'Lock-Token is missing');
    const place = await this.filesPlace(caller, segments);
    const now = this.now();
    const lock = (await locksCovering(this.deps.db, place.projectId, place.path, now)).find((one) => one.token === token);
    if (!lock) throw new DavError(409, 'That lock is not on this', davError('lock-token-matches-request-uri'));
    if (lock.principal !== caller.principal) throw new DavError(403, 'That lock is someone else’s');
    await removeLock(this.deps.db, token);
    res.writeHead(204, { 'content-length': '0' });
    res.end();
  }
}

interface Item { folder: boolean; name: string; size?: number; etag?: string; modified?: number }
/** How a lock reads where it is shown: its root as an href there, and whether its owner is shown. */
type LockView = (lock: DavLock) => { root: string; owner: boolean };

const parentPath = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';

function wantsQuota(request: PropfindRequest): boolean {
  return request.kind === 'prop' && request.props.some((prop) => prop.ns === DAV && (prop.name === 'quota-used-bytes' || prop.name === 'quota-available-bytes'));
}

/** A request body of at most 1 MB (XML). */
async function readSmall(req: http.IncomingMessage, max = 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > max) throw new DavError(413, 'Too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Read and drop a body. */
async function consume(req: http.IncomingMessage): Promise<void> { req.resume(); if (!req.readableEnded) await new Promise((done) => { req.once('end', done); req.once('close', done); }); }

/** Let a body we do not read go (so the connection can be reused). */
function drain(req: http.IncomingMessage): void { if (!req.complete && !req.readableEnded) req.resume(); }

export { DAV_PREFIX, LOCK_TIMEOUT };
