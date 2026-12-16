import crypto from 'node:crypto';
import type { Store } from '../store/db.js';
import type { ExecutionRecord, PreviewLease, ReviewAction, TaskView } from '../domain/types.js';
import { sharingPolicy } from './conversation-sharing.js';
import { FeatureOffError, ValidationError } from '../platform/errors.js';
import { FILE_LINKS_OFF } from './file-sharing.js';

/**
 * Public links to a task's Review info (wiki features/share-review-info):
 *
 * - an attachment (an `open` action on a file, or a Status item's): a fixed
 *   snapshot, the saved copy it was made from (`artifact`, content-addressed),
 *   shown on the shared-files page (/share/files/<id>) like a shared file;
 * - a live preview (a `run` action with `server`): the app that action runs,
 *   while it runs, framed by a page on the preview domain's share host
 *   (share.<preview base>/p/<id>) through a preview lease of the link's own.
 *   It expires (1, 7 or 30 days) and can never start, wake or keep anything.
 *
 * One link per item (`key`), stored like file and conversation links
 * (`review-share:<id>`, indexed by `review-share-index:<task>:<key>`), and
 * answering only while the organization and project allow public links.
 */
export interface ReviewShare {
  id: string;
  kind: 'file' | 'preview';
  key: string;
  taskId: string;
  projectId: string;
  organizationId: string;
  createdAt: number;
  createdBy?: string;
  /** file: the saved copy shown, and its name. */
  artifact?: string;
  name?: string;
  /** preview: the run action's label (the link follows the action), and when it stops answering. */
  label?: string;
  expiresAt?: number;
}

/** How long a preview link lasts, in days; the first is the default. */
export const PREVIEW_SHARE_DAYS = [1, 7, 30] as const;
const DAY_MS = 24 * 60 * 60_000;

export const fileShareKey = (artifact: string) => `file:${artifact}`;
export const previewShareKey = (label: string) => `preview:${label}`;
const indexKey = (taskId: string, key: string) => `review-share-index:${taskId}:${key}`;
const recordKey = (id: string) => `review-share:${id}`;
/** A shared preview's lease: who made it says which link it serves. */
export const SHARED_LEASE_CREATOR = 'share:';
/** A person who confirmed, once, what a preview link gives away. */
const ackKey = (userId: string) => `preview-share-ack:${userId}`;

export async function currentReviewShare(store: Store, taskId: string, key: string): Promise<ReviewShare | undefined> {
  const id = await store.kvGet(indexKey(taskId, key));
  const raw = id && await store.kvGet(recordKey(id));
  return raw ? JSON.parse(raw) : undefined;
}

/** Every link of a task, newest first (expired preview links too: they still need revoking to disappear). */
export async function taskReviewShares(store: Store, taskId: string): Promise<ReviewShare[]> {
  const shares: ReviewShare[] = [];
  for (const entry of await store.kvEntries(`review-share-index:${taskId}:`)) {
    const raw = await store.kvGet(recordKey(entry.value));
    if (raw) shares.push(JSON.parse(raw));
  }
  return shares.sort((a, b) => b.createdAt - a.createdAt);
}

/** The saved copies a task's links keep (wiki features/share-review-info § Attachments). */
export async function sharedArtifacts(store: Store, taskId: string): Promise<Set<string>> {
  const kept = new Set<string>();
  for (const entry of await store.kvEntries(`review-share-index:${taskId}:${fileShareKey('')}`)) {
    const raw = await store.kvGet(recordKey(entry.value));
    const share: ReviewShare | undefined = raw ? JSON.parse(raw) : undefined;
    if (share?.artifact) kept.add(share.artifact);
  }
  return kept;
}

export interface NewReviewShare {
  kind: 'file' | 'preview';
  taskId: string;
  createdBy?: string;
  artifact?: string; name?: string;
  label?: string; days?: number;
}

/** The item's link, made now unless one exists (an expired preview link is replaced). */
export async function createReviewShare(store: Store, input: NewReviewShare, now = Date.now()): Promise<ReviewShare> {
  const task = await store.getTask(input.taskId);
  const project = task && await store.getProject(task.projectId);
  const organizationId = project?.organizationId;
  if (!task || !organizationId) throw new ValidationError('task not found');
  if (!(await sharingPolicy(store, task.projectId)).effective) throw new FeatureOffError(FILE_LINKS_OFF);
  let key: string;
  if (input.kind === 'file') {
    if (!input.artifact) throw new ValidationError('artifact is required');
    key = fileShareKey(input.artifact);
  } else {
    if (!input.label) throw new ValidationError('label is required');
    key = previewShareKey(input.label);
  }
  const days = input.days ?? PREVIEW_SHARE_DAYS[0];
  if (input.kind === 'preview' && !(PREVIEW_SHARE_DAYS as readonly number[]).includes(days))
    throw new ValidationError(`days is one of ${PREVIEW_SHARE_DAYS.join(', ')}`);
  return store.transaction(async () => {
    await store.lock(`kv:${indexKey(input.taskId, key)}`);
    const existing = await currentReviewShare(store, input.taskId, key);
    if (existing && !(existing.expiresAt !== undefined && existing.expiresAt <= now)) return existing;
    if (existing) await store.kvDelete(recordKey(existing.id));
    const share: ReviewShare = { id: crypto.randomBytes(32).toString('base64url'), kind: input.kind, key, taskId: input.taskId,
      projectId: task.projectId, organizationId, createdAt: now,
      ...(input.createdBy ? { createdBy: input.createdBy } : {}),
      ...(input.kind === 'file' ? { artifact: input.artifact, name: input.name ?? 'Attachment' }
        : { label: input.label, expiresAt: now + days * DAY_MS }) };
    await store.kvSet(recordKey(share.id), JSON.stringify(share));
    await store.kvSet(indexKey(input.taskId, key), share.id);
    return share;
  });
}

/** Remove the item's link; returns what it was, so its lease or copy can be released. */
export async function revokeReviewShare(store: Store, taskId: string, key: string): Promise<ReviewShare | undefined> {
  return store.transaction(async () => {
    await store.lock(`kv:${indexKey(taskId, key)}`);
    const old = await currentReviewShare(store, taskId, key);
    if (old) await store.kvDelete(recordKey(old.id));
    await store.kvDelete(indexKey(taskId, key));
    return old;
  });
}

/** A link anyone may open, or nothing (unknown, revoked, expired, sharing off, task or project gone). */
export async function publicReviewShare(store: Store, id: string, now = Date.now()): Promise<ReviewShare | undefined> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(id)) return;
  const raw = await store.kvGet(recordKey(id));
  if (!raw) return;
  const share: ReviewShare = JSON.parse(raw);
  if (share.expiresAt !== undefined && share.expiresAt <= now) return;
  const task = await store.getTask(share.taskId);
  if (!task || task.projectId !== share.projectId || !(await store.getProject(share.projectId))) return;
  try { if (!(await sharingPolicy(store, share.projectId)).effective) return; } catch { return; }
  return share;
}

/** Drop a task's links (the task is deleted). */
export async function deleteTaskReviewShares(store: Store, taskId: string): Promise<void> {
  for (const entry of await store.kvEntries(`review-share-index:${taskId}:`)) {
    await store.kvDelete(recordKey(entry.value));
    await store.kvDelete(entry.key);
  }
}

export async function previewShareAcknowledged(store: Store, userId: string): Promise<boolean> {
  return !!(await store.kvGet(ackKey(userId)));
}
export async function acknowledgePreviewShare(store: Store, userId: string, now = Date.now()): Promise<void> {
  if (!(await previewShareAcknowledged(store, userId))) await store.kvSet(ackKey(userId), String(now));
}

/** The server action a preview link names, as the task's Review has it now. */
export function previewAction(view: TaskView | undefined, label: string): ReviewAction | undefined {
  return view?.reviewInfo?.actions?.find((action) => action.kind === 'run' && action.server && action.label === label);
}

/** Where an action's app is: the port and path of its first page on the world's own loopback. */
export function previewTarget(action: ReviewAction | undefined): { port: number; path: string } | undefined {
  for (const value of action?.openUrls ?? []) {
    try {
      const url = new URL(value);
      if (!['localhost', '127.0.0.1', '0.0.0.0', '[::1]'].includes(url.hostname)) continue;
      const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
      if (Number.isInteger(port) && port >= 1 && port <= 65_535) return { port, path: `${url.pathname}${url.search}` };
    } catch { /* not a URL: not a page */ }
  }
  return undefined;
}

/** The action's server running now in the world's current generation, if it is. */
export function runningPreview(executions: ExecutionRecord[], label: string, generation: number): ExecutionRecord | undefined {
  return executions.find((execution) => execution.kind === 'review-action' && execution.server && execution.label === label
    && execution.generation === generation && ['starting', 'running'].includes(execution.state));
}

/** Whether a lease is a preview link's (and whose). */
export function leaseShareId(lease: Pick<PreviewLease, 'createdBy'>): string | undefined {
  return lease.createdBy?.startsWith(SHARED_LEASE_CREATOR) ? lease.createdBy.slice(SHARED_LEASE_CREATOR.length) : undefined;
}

/**
 * Paths of well-known development tools that give whoever reaches them more
 * than the app: files of the computer (Vite's /@fs/, /@id/), a console that
 * runs code (Werkzeug's debugger, Jupyter's kernels and terminals, Node's
 * inspector). A preview link answers them 403. This lowers the risk of
 * sharing a development server; it cannot remove it (any app may have its own).
 */
export function blockedPreviewPath(requestPath: string): boolean {
  // Split by hand: `//@fs/x` read as a URL would be a host named "fs".
  const at = requestPath.search(/[?#]/);
  const query = new URLSearchParams(at < 0 ? '' : requestPath.slice(at + 1).split('#')[0]);
  if (query.has('__debugger__')) return true;
  let path: string;
  try { path = decodeURIComponent(at < 0 ? requestPath : requestPath.slice(0, at)); } catch { return true; }
  // Backslashes, repeated slashes and (encoded) dot segments, as a lenient server reads them.
  path = `/${path}`.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  try { path = new URL(`http://preview.invalid${path}`).pathname.toLowerCase(); } catch { return true; }
  const under = (prefix: string) => path === prefix || path.startsWith(`${prefix}/`);
  const exact = path.replace(/(.)\/$/, '$1');
  return path.startsWith('/@fs/') || path.startsWith('/@id/') || path === '/@fs' || path === '/@id'
    || exact === '/__vite_ping'
    // Werkzeug's console page (its debugger's other requests carry ?__debugger__).
    || exact === '/console'
    || under('/api/terminals') || under('/api/kernels') || under('/terminals')
    // Node's inspector: exactly its own endpoints, so an app's /json/… routes still work.
    || INSPECTOR_PATHS.has(exact) || path.startsWith('/json/activate/') || path.startsWith('/json/close/');
}

const INSPECTOR_PATHS = new Set(['/json', '/json/list', '/json/version', '/json/new', '/json/protocol']);

/**
 * Requests a preview link may make: a token bucket per link, so one link
 * cannot turn the gateway (which proxies and buffers every response) into
 * someone's free bandwidth. A development page loads hundreds of modules at
 * once, hence the burst.
 */
export class LinkRateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private burst = 600, private perSecond = 30, private maxLinks = 10_000) {}

  /** Seconds to wait, or 0 when the request may go now. */
  take(id: string, now = Date.now()): number {
    let bucket = this.buckets.get(id);
    if (!bucket) {
      if (this.buckets.size >= this.maxLinks) this.buckets.delete(this.buckets.keys().next().value!);
      bucket = { tokens: this.burst, at: now };
      this.buckets.set(id, bucket);
    }
    bucket.tokens = Math.min(this.burst, bucket.tokens + (now - bucket.at) / 1000 * this.perSecond);
    bucket.at = now;
    if (bucket.tokens >= 1) { bucket.tokens -= 1; return 0; }
    return Math.ceil((1 - bucket.tokens) / this.perSecond);
  }
}

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export type SharedPreviewState =
  | { state: 'live'; frameUrl: string; fullUrl: string }
  | { state: 'stopped' }
  | { state: 'unavailable' };

/**
 * The page a preview link opens, on the share host: tavya's header and a thin
 * bar above the app, which is framed from its own lease host, never altered.
 * Its styles come from the console's origin; it runs no script of its own.
 */
export function sharedPreviewHtml(preview: SharedPreviewState, options: { title?: string; siteName: string; consoleOrigin: string }): string {
  const name = escape(options.siteName);
  const home = escape(options.consoleOrigin);
  const title = preview.state === 'unavailable' ? 'Link unavailable' : escape(options.title || 'Live preview');
  const tip = 'An app an AI agent runs in a task. It isn’t checked: never enter a password here.';
  const bar = preview.state === 'unavailable' ? '' : `
  <div class="preview-share-bar"><span class="preview-share-state${preview.state === 'live' ? ' live' : ''}"><i aria-hidden="true"></i><span class="preview-share-label">${preview.state === 'live' ? 'Live preview' : 'Stopped'}</span></span>
    <b>${title}</b><button type="button" class="info-dot" title="${escape(tip)}" aria-label="${escape(tip)}">ⓘ</button>
    <span class="spacer"></span>${preview.state === 'live' ? `<a href="${escape(preview.fullUrl)}" rel="noopener noreferrer" title="Open without this bar"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6"/><path d="M20 4 10 14"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg><span class="preview-share-label">Full page</span></a>` : ''}</div>`;
  const body = preview.state === 'live'
    ? `<iframe class="preview-share-frame" src="${escape(preview.frameUrl)}" title="${title}" referrerpolicy="no-referrer"
    sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals"
    allow="clipboard-write; fullscreen"></iframe>`
    : preview.state === 'stopped'
      ? `<main class="shared-main"><section class="shared-unavailable"><div class="shared-eyebrow">Live preview</div>
    <h1>Not running right now</h1><p>It shows here whenever the app runs in its task again.</p><a class="btn" href="">Try again</a></section></main>`
      : `<main class="shared-main"><section class="shared-unavailable"><div class="shared-eyebrow">Live preview</div>
    <h1>Link unavailable</h1><p>This link may have expired, been revoked, or sharing turned off.</p><a class="btn" href="${home}/">Go to ${name}</a></section></main>`;
  return `<!doctype html>
<html lang="en"><head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>${title} · ${name}</title>
  <link rel="icon" href="${home}/brand/icon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="${home}/styles.css"><link rel="stylesheet" href="${home}/shared-conversation.css">
</head><body class="shared-page preview-share-page">
  <header class="topbar shared-topbar">
    <a class="brand" href="${home}/" aria-label="${name} home"><img class="mark" src="${home}/brand/icon-192.png" alt=""><span>${name}</span></a>
    <span class="spacer"></span>
    <nav aria-label="Main navigation"><a class="shared-home" href="${home}/">Home</a><a class="btn sm" href="${home}/login">Sign in</a><a class="btn sm primary" href="${home}/signup">Join ${name}</a></nav>
  </header>${bar}
  ${body}
</body></html>`;
}

/** What the share page may load: the console's styles and images, and its one frame. */
export function sharedPreviewCsp(consoleOrigin: string, frameOrigin?: string): string {
  return `default-src 'none'; style-src ${consoleOrigin} 'unsafe-inline'; img-src ${consoleOrigin} data:; font-src ${consoleOrigin}; `
    + `frame-src ${frameOrigin ?? "'none'"}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
}
