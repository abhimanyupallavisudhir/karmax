/**
 * `/api/public/*`: what anyone may read of a public organization or project,
 * without signing in (wiki features/public-projects).
 *
 * The routes mirror the member routes the console reads — `/api/public` + the
 * same path — and answer the same shapes, built by `PublicView` field by field.
 * They are the only way in for a reader without access: the rest of `/api/`
 * still answers 401 to anyone signed out, and its usual refusals to anyone
 * signed in without access.
 *
 * Fail-closed by construction:
 * - GET and HEAD only; any other method, and any path not listed, is a 404.
 * - The session is never read: the answer is the same for everyone.
 * - Every read asks the permission engine's `public-read` (in PublicView and
 *   KarmaxApi's public wiki readers); a private or missing resource is the same
 *   404 with the same body.
 * - Only the default branches' files, the current version of data a project
 *   shows too ("Data too": `public-read` with `what: 'project-data'`), and the
 *   canonical wikis: asking for a task's, a branch's or an older version is a
 *   404, so no world is ever opened (data is read with restic on the host).
 * - Each client address has its own budget (PUBLIC_READS_PER_MINUTE).
 * - Nothing is kept or indexed: `cache-control: no-store`, `x-robots-tag: noindex`.
 */
import type http from 'node:http';
import type { KarmaxApi } from '../platform/api.js';
import type { PublicView } from '../platform/public-view.js';
import { CONVERSATION_CHARS_MAX, CONVERSATION_WINDOW_MAX, conversationAfter, conversationAround, conversationSlice, conversationWindowChars, conversationWindowSize, windowedConversation } from '../platform/conversation-window.js';
import { FileAccessError, FileNotFoundError, type FileNode, type FileSource, type OpenedFile, type ProjectFiles } from '../world/project-files.js';
import type { PromotedArtifact } from '../domain/types.js';

export const PUBLIC_API_PREFIX = '/api/public/';
/** Reads one client address may make a minute (a task page is about ten). */
export const PUBLIC_READS_PER_MINUTE = Number(process.env.KARMAX_PUBLIC_READS_PER_MINUTE) || 600;

export const PUBLIC_HEADERS = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'no-referrer' } as const;
const NOT_FOUND = { error: 'Not found' };

/** A fixed window per client address; at most `max` addresses are tracked (beyond that, everyone waits a minute). */
export class PublicReadLimits {
  private buckets = new Map<string, { count: number; until: number }>();
  constructor(private readonly perMinute = PUBLIC_READS_PER_MINUTE, private readonly max = 50_000) {}
  /** Counts the read; the seconds until the address may read again, when over its budget. */
  exceeded(address: string, now = Date.now()): number | undefined {
    let bucket = this.buckets.get(address);
    if (!bucket || bucket.until <= now) {
      if (!bucket && this.buckets.size >= this.max) {
        for (const [key, value] of this.buckets) if (value.until <= now) this.buckets.delete(key);
        if (this.buckets.size >= this.max) return 60;
      }
      bucket = { count: 0, until: now + 60_000 };
      this.buckets.set(address, bucket);
    }
    return ++bucket.count > this.perMinute ? Math.ceil((bucket.until - now) / 1000) : undefined;
  }
}

export interface PublicReadDeps {
  view: PublicView;
  api: Pick<KarmaxApi, 'readPublicWiki' | 'readPublicWikiFile' | 'searchPublicWiki'>;
  projectFiles: () => ProjectFiles;
  hiddenFiles: (projectId: string) => Promise<(rel: string) => boolean>;
  clientAddress: (req: http.IncomingMessage) => string;
  sendFile: (req: http.IncomingMessage, res: http.ServerResponse, file: OpenedFile, download: boolean) => Promise<void>;
  sendArtifact: (req: http.IncomingMessage, res: http.ServerResponse, artifact: PromotedArtifact, download: boolean) => Promise<void>;
  sendBytes: (res: http.ServerResponse, name: string, data: Buffer) => void;
  limits?: PublicReadLimits;
}

/** Query parameters that pick another version than the default: never served publicly. */
const OTHER_VERSIONS = ['task', 'taskId', 'branch', 'from', 'attempt', 'offline', 'cited'];

export class PublicReads {
  private readonly limits: PublicReadLimits;
  constructor(private readonly deps: PublicReadDeps) { this.limits = deps.limits ?? new PublicReadLimits(); }

  /** Answers every `/api/public/*` request (true), or leaves it alone (false). */
  async handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
    const p = url.pathname;
    if (!p.startsWith(PUBLIC_API_PREFIX)) return false;
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') return this.send(res, 404, NOT_FOUND), true;
    const wait = this.limits.exceeded(this.deps.clientAddress(req));
    if (wait) {
      res.setHeader('retry-after', String(wait));
      return this.send(res, 429, { error: 'Too many requests from this network', code: 'network_limit' }), true;
    }
    try { if (!(await this.route(req, res, url, p.slice(PUBLIC_API_PREFIX.length - 1)))) this.send(res, 404, NOT_FOUND); }
    catch (error) {
      if (res.headersSent) { res.destroy(); return true; }
      // Nothing of a failure's detail: it may name what is not public.
      this.send(res, error instanceof FileNotFoundError ? 404 : error instanceof FileAccessError ? 404 : 503,
        error instanceof FileNotFoundError || error instanceof FileAccessError ? NOT_FOUND : { error: 'Couldn’t read this right now.' });
    }
    return true;
  }

  private send(res: http.ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(text)), ...PUBLIC_HEADERS });
    res.end(text);
  }

  /** `path` is what follows `/api/public`: the member route's own path after `/api`. */
  private async route(req: http.IncomingMessage, res: http.ServerResponse, url: URL, path: string): Promise<boolean> {
    const { view, api } = this.deps;
    const q = url.searchParams;
    const ok = (body: unknown) => { if (body === undefined || body === null) return false; this.send(res, 200, body); return true; };
    if (path === '/search/fields') return ok(view.fields());

    let m = path.match(/^\/organizations\/([^/]+)$/);
    if (m) return ok(await view.organization(decodeURIComponent(m[1]!)));
    m = path.match(/^\/(organizations|projects)\/([^/]+)\/(?:wiki|memory)(?:\/(page|file|search))?$/);
    if (m) {
      if (OTHER_VERSIONS.some((name) => q.has(name))) return false;
      const scope = m[1] === 'projects' ? 'project' as const : 'organization' as const;
      const id = decodeURIComponent(m[2]!);
      const sub = m[3];
      if (sub === 'search') return ok(await api.searchPublicWiki(scope, id, q.get('q') ?? ''));
      if (sub === 'file') {
        const file = await api.readPublicWikiFile(scope, id, q.get('path') ?? '');
        if (!file) return false;
        this.deps.sendBytes(res, file.name, file.data);
        return true;
      }
      const read = await api.readPublicWiki(scope, id, q.get('path') ?? '');
      if (!read) return false;
      if (sub === 'page') return 'page' in read && read.page ? ok(read.page) : false;
      return ok(read);
    }

    m = path.match(/^\/projects\/([^/]+)(?:\/(tasks|search|tags|files|files\/raw))?$/);
    if (m) {
      const projectId = decodeURIComponent(m[1]!);
      switch (m[2]) {
        case undefined: return ok(await view.project(projectId));
        case 'tasks': return ok(await view.tasks(projectId, { limit: Number(q.get('limit') ?? 200), offset: Number(q.get('offset') ?? 0) }));
        case 'search': return ok(await view.search(projectId, q.get('q') ?? '', { limit: Number(q.get('limit') ?? 200), offset: Number(q.get('offset') ?? 0) }));
        case 'tags': return ok(await view.tags(projectId));
        default: return this.files(req, res, url, projectId, m[2] === 'files/raw');
      }
    }
    m = path.match(/^\/projects\/([^/]+)\/tasks\/by-num\/(\d{1,9})$/);
    if (m) return q.has('attempt') ? false : ok(await view.taskByNum(decodeURIComponent(m[1]!), Number(m[2])));

    m = path.match(/^\/tasks\/([^/]+)\/file-location$/);
    if (m) return ok(await this.fileLocation(decodeURIComponent(m[1]!), q.get('path') ?? ''));
    m = path.match(/^\/tasks\/([^/]+)\/(runs|address)$/);
    if (m) return ok(m[2] === 'runs' ? await view.runs(decodeURIComponent(m[1]!)) : await view.address(decodeURIComponent(m[1]!)));
    m = path.match(/^\/tasks\/([^/]+)(?:\/(transcript))?$/);
    if (m) {
      const taskView = await view.task(decodeURIComponent(m[1]!));
      if (taskView === undefined) return false;
      // Public, with no execution of its own (waiting for its trigger, a series): what members read too.
      if (taskView === null) return m[2] ? false : (this.send(res, 200, null), true);
      if (!m[2]) {
        const size = conversationWindowSize(q.get('messages'));
        if (size === null) return this.send(res, 400, { error: `messages must be a whole number from 1 to ${CONVERSATION_WINDOW_MAX}` }), true;
        const chars = conversationWindowChars(q.get('chars'));
        if (chars === null) return this.send(res, 400, { error: `chars must be a whole number from 1 to ${CONVERSATION_CHARS_MAX}` }), true;
        return ok(size ? windowedConversation(taskView, size, q.get('known') ?? undefined, chars || undefined) : taskView);
      }
      const around = q.get('around');
      const at = Number(q.get(q.has('after') ? 'after' : 'before'));
      const limit = conversationWindowSize(q.get('limit'));
      if ((around === null && (!Number.isSafeInteger(at) || at < 0)) || (around !== null && !around) || !limit)
        return this.send(res, 400, { error: `name a message (around) or an index (before, after), and limit a whole number from 1 to ${CONVERSATION_WINDOW_MAX}` }), true;
      const chars = conversationWindowChars(q.get('chars'));
      if (chars === null) return this.send(res, 400, { error: `chars must be a whole number from 1 to ${CONVERSATION_CHARS_MAX}` }), true;
      const role = q.get('role') ?? 'do';
      if (around !== null) return ok(conversationAround(taskView, role, around, limit));
      return ok(q.has('after') ? conversationAfter(taskView, role, at, limit) : conversationSlice(taskView, role, at, limit, chars || undefined));
    }
    m = path.match(/^\/tasks\/([^/]+)\/artifacts\/([^/]+)(?:\/[^/]*)?$/);
    if (m) {
      const artifact = await view.artifact(decodeURIComponent(m[1]!), decodeURIComponent(m[2]!));
      if (!artifact) return false;
      await this.deps.sendArtifact(req, res, artifact, q.has('download'));
      return true;
    }
    return false;
  }

  /**
   * Where a file a public task's agent cited is in its project's public Files:
   * the same path on the default branches and current data (what the task
   * landed), never its world. Undefined when the task is not public or the
   * path is one Files hides.
   */
  private async fileLocation(taskId: string, cited: string): Promise<{ projectId: string; taskId: string; path: string } | undefined> {
    const task = cited ? await this.deps.view.taskProject(taskId) : undefined;
    if (!task) return undefined;
    const data = await this.deps.view.readable({ projectId: task.projectId }, 'project-data');
    const path = await this.deps.projectFiles().citedPath(task.projectId, taskId, cited, data, { landed: true });
    if ((await this.deps.hiddenFiles(task.projectId))(path)) return undefined;
    return { projectId: task.projectId, taskId, path };
  }

  /**
   * A public project's Files: the branches tasks start from, without what
   * `read_task_file` hides; its data mounts at their current version only when
   * the project shows its data too (else a data path is refused by ProjectFiles,
   * the same 404 as a missing one). Nodes are built field by field.
   */
  private async files(req: http.IncomingMessage, res: http.ServerResponse, url: URL, projectId: string, raw: boolean): Promise<boolean> {
    const q = url.searchParams;
    if (OTHER_VERSIONS.some((name) => q.has(name)) || !(await this.deps.view.project(projectId))) return false;
    const rel = (q.get('path') ?? '').split('/').filter(Boolean).join('/');
    const hidden = await this.deps.hiddenFiles(projectId);
    if (rel && hidden(rel)) return false;
    const files = this.deps.projectFiles();
    const data = await this.deps.view.readable({ projectId }, 'project-data');
    const options = { data };
    if (raw) {
      await files.open(projectId, rel, options, (file) => this.deps.sendFile(req, res, { ...file, node: publicNode(file.node, () => false) }, q.has('download')));
      return true;
    }
    const node = await files.stat(projectId, rel, options);
    if (node.source.kind === 'data' && !data) return false;
    this.send(res, 200, publicNode(node, (entry) => (!data && entry.mount === 'data') || hidden(rel ? `${rel}/${entry.name}` : entry.name)));
    return true;
  }
}

/** A Files node as anyone reads it: what a reader of the default view needs, nothing of ids, versions behind it or tasks. */
export function publicNode(node: FileNode, leaveOut: (entry: NonNullable<FileNode['entries']>[number]) => boolean): FileNode {
  return {
    path: node.path, kind: node.kind, source: publicSource(node.source),
    ...(node.entries ? { entries: node.entries.filter((entry) => !leaveOut(entry)).map(({ name, kind, size, mount }) =>
      ({ name, kind, ...(size !== undefined ? { size } : {}), ...(mount ? { mount } : {}) })) } : {}),
    ...(node.size !== undefined ? { size: node.size } : {}),
    ...(node.target !== undefined ? { target: node.target } : {}),
    ...(node.version ? { version: node.version } : {}),
  };
}

/** Where a node comes from, as anyone reads it: a repository's branch and commit, a data folder by its name (never its id or version), else the project. */
function publicSource(source: FileSource): FileSource {
  if (source.kind === 'repository') return { kind: 'repository', name: source.name, role: source.role, branch: source.branch, commit: source.commit };
  if (source.kind === 'data') return { kind: 'data', name: source.name, access: 'read' } as FileSource;
  return { kind: 'project' };
}
