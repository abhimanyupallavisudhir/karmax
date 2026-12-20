/**
 * What Tab offers that only the server knows — projects, organizations, tasks,
 * secret names — kept on this computer, so completion never waits on the
 * network (wiki features/tavya-cli § Completion). One small file per server and
 * account under the cache directory.
 *
 * Ordinary commands fill it: every list the CLI reads anyway (`tavya projects`,
 * `task list`, `secrets list`, resolving `<org>/<project>`…) is kept as it
 * passes through `Api` (`remember`). Tab may also start one refresh in the
 * background (`refreshLater`) when what it needs is missing or old: a detached
 * `tavya __refresh-completion` that reads with the stored access token only
 * (never renewing a sign-in, so it can never spend a refresh token), gives up
 * after a few seconds, and writes what it got. Stale is fine; a missing or
 * broken file offers nothing.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { cacheDir, Credentials } from './config.js';
import { PACKAGING } from './update.js';

export interface CachedTask { id?: string; num: number; title: string; status?: string }
interface Dated<T> { at: number; items: T[] }

export interface CompletionData {
  version: 1;
  organizations?: Dated<{ id: string; name: string; slug?: string }>;
  projects?: Dated<{ id: string; name: string; organizationId?: string }>;
  tasks?: Record<string, Dated<CachedTask>>;
  secrets?: Record<string, Dated<string>>;
  /** When a background refresh of each key last started. */
  refreshing?: Record<string, number>;
}

/** How old each list may get before Tab asks for a fresh one in the background. */
export const FRESH_MS = { projects: 10 * 60_000, tasks: 60_000, secrets: 10 * 60_000 } as const;
/** A background refresh started this recently is not started again. */
const REFRESH_EVERY_MS = 20_000;
/** The most a background refresh may take, all requests together. */
export const REFRESH_BUDGET_MS = 4000;
const MAX_TASKS = 100;
const MAX_PROJECTS = 500;

/** TAVYA_COMPLETION_DIR moves it (the test suite keeps each run's apart). */
export function completionDir(): string { return process.env.TAVYA_COMPLETION_DIR || path.join(cacheDir(), 'completion'); }

export function cacheFile(server: string, account: string, dir = completionDir()): string {
  const key = crypto.createHash('sha256').update(`${server}\0${account}`).digest('hex').slice(0, 16);
  return path.join(dir, `${key}.json`);
}

export function readCache(server: string, account: string, dir = completionDir()): CompletionData {
  try {
    const data = JSON.parse(fs.readFileSync(cacheFile(server, account, dir), 'utf8')) as CompletionData;
    return data && data.version === 1 ? data : { version: 1 };
  } catch { return { version: 1 }; }
}

/** Change the file in place (written whole, then renamed: a reader never sees half of it; a lost race loses only freshness). */
export function changeCache(server: string, account: string, change: (data: CompletionData) => void, dir = completionDir()): void {
  const data = readCache(server, account, dir);
  change(data);
  const file = cacheFile(server, account, dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(temporary, file);
}

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {};
const text = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;

function tasksOf(value: unknown): CachedTask[] | undefined {
  const list = Array.isArray(value) ? value : Array.isArray(record(value).tasks) ? record(value).tasks as unknown[] : undefined;
  if (!list) return undefined;
  return list.flatMap((entry) => {
    const task = record(entry);
    const live = record(task.lastView ?? task);
    const num = typeof task.num === 'number' ? task.num : undefined;
    const title = text(task.title) ?? text(live.title);
    if (num === undefined || !title || record(task.params).archived) return [];
    const status = text(live.status);
    return [{ ...(text(task.id) ? { id: text(task.id)! } : {}), num, title, ...(status ? { status } : {}) }];
  });
}

/** Open tasks first, newest (highest number) first, at most MAX_TASKS. */
function recentTasks(tasks: CachedTask[]): CachedTask[] {
  const closed = (task: CachedTask) => task.status === 'done' || task.status === 'cancelled';
  return [...tasks].sort((a, b) => Number(closed(a)) - Number(closed(b)) || b.num - a.num).slice(0, MAX_TASKS);
}

/**
 * What a response the CLI read means for completion, kept (called by `Api`
 * for every GET that succeeded). Paths it does not know are ignored.
 */
export function remember(server: string, account: string, route: string, value: unknown, dir = completionDir(), now = Date.now()): void {
  const pathname = route.split('?')[0]!;
  const change = (fn: (data: CompletionData) => void) => { try { changeCache(server, account, fn, dir); } catch { /* a cache, nothing more */ } };
  if (pathname === '/api/organizations' && Array.isArray(value)) {
    const items = value.map(record).flatMap((org) => text(org.id) && text(org.name)
      ? [{ id: text(org.id)!, name: text(org.name)!, ...(text(org.slug) ? { slug: text(org.slug)! } : {}) }] : []);
    return change((data) => { data.organizations = { at: now, items }; });
  }
  if (pathname === '/api/projects' && Array.isArray(value)) {
    const items = value.map(record).flatMap((project) => text(project.id) && text(project.name)
      ? [{ id: text(project.id)!, name: text(project.name)!, ...(text(project.organizationId) ? { organizationId: text(project.organizationId)! } : {}) }] : [])
      .slice(0, MAX_PROJECTS);
    return change((data) => { data.projects = { at: now, items }; });
  }
  const tasks = pathname.match(/^\/api\/projects\/([^/]+)\/tasks$/);
  if (tasks) {
    const items = tasksOf(value);
    if (items) change((data) => { (data.tasks ??= {})[decodeURIComponent(tasks[1]!)] = { at: now, items: recentTasks(items) }; });
    return;
  }
  const secrets = pathname.match(/^\/api\/projects\/([^/]+)\/secrets$/);
  if (secrets) {
    const list = record(value).secrets;
    if (Array.isArray(list)) {
      const items = list.map(record).flatMap((secret) => text(secret.name) ? [text(secret.name)!] : []);
      change((data) => { (data.secrets ??= {})[decodeURIComponent(secrets[1]!)] = { at: now, items }; });
    }
    return;
  }
  // One task read (show, open, resolving `#12`): it joins its project's list, which keeps its age.
  if (/^\/api\/tasks\/[^/]+$/.test(pathname) || /^\/api\/projects\/[^/]+\/tasks\/by-num\/\d+$/.test(pathname)) {
    const task = record(value);
    const projectId = text(task.projectId);
    const [one] = tasksOf([value]) ?? [];
    if (!projectId || !one) return;
    change((data) => {
      const list = (data.tasks ??= {})[projectId] ?? { at: 0, items: [] };
      data.tasks[projectId] = { at: list.at, items: recentTasks([one, ...list.items.filter((other) => other.num !== one.num)]) };
    });
  }
}

/** What a background refresh is asked for: `projects`, `tasks:<project id>` or `secrets:<project id>`. */
export type RefreshKey = 'projects' | `tasks:${string}` | `secrets:${string}`;

export function stale(data: CompletionData, key: RefreshKey, now = Date.now()): boolean {
  const [kind, id] = key.split(':') as ['projects' | 'tasks' | 'secrets', string | undefined];
  const at = kind === 'projects' ? data.projects?.at : kind === 'tasks' ? data.tasks?.[id!]?.at : data.secrets?.[id!]?.at;
  return !at || now - at > FRESH_MS[kind];
}

/** How to run this same tavya again (the bundle under node, or a single executable). */
export function selfCommand(): string[] {
  return PACKAGING === 'binary' || !process.argv[1] ? [process.execPath] : [process.execPath, process.argv[1]];
}

/**
 * Start one background refresh of what is stale among `keys`, unless one ran
 * in the last REFRESH_EVERY_MS. Returns at once; the refresh outlives this process.
 * Off with TAVYA_COMPLETION_REFRESH=0.
 */
export function refreshLater(server: string, account: string, keys: RefreshKey[], dir = completionDir(), now = Date.now(),
  start: (command: string, args: string[], env: NodeJS.ProcessEnv) => void = (command, args, env) => {
    spawn(command, args, { detached: true, stdio: 'ignore', env }).unref();
  }): boolean {
  if (process.env.TAVYA_COMPLETION_REFRESH === '0' || !keys.length) return false;
  let wanted: RefreshKey[] = [];
  try {
    changeCache(server, account, (data) => {
      wanted = keys.filter((key) => stale(data, key, now) && now - (data.refreshing?.[key] ?? 0) > REFRESH_EVERY_MS);
      for (const key of wanted) (data.refreshing ??= {})[key] = now;
    }, dir);
  } catch { return false; }
  if (!wanted.length) return false;
  const [command, ...args] = selfCommand();
  try {
    start(command!, [...args, '__refresh-completion', server, account, ...wanted], { ...process.env, TAVYA_COMPLETION_DIR: dir });
    return true;
  } catch { return false; }
}

/**
 * `tavya __refresh-completion <server> <account> <key>…` (what refreshLater starts):
 * read those lists with the account's stored access token and keep them.
 * Never renews a sign-in: an access token about to expire is left for the next ordinary command.
 */
export async function refreshCompletion(args: string[], credentials = new Credentials(), dir = completionDir()): Promise<void> {
  const [server, account, ...keys] = args;
  if (!server || !account) return;
  const credential = credentials.get(server, account);
  if (!credential?.accessToken || (credential.expiresAt && credential.expiresAt - Date.now() < 60_000)) return;
  const signal = AbortSignal.timeout(REFRESH_BUDGET_MS);
  const get = async (route: string) => {
    const response = await fetch(new URL(route, server), { signal, headers: { authorization: `Bearer ${credential.accessToken}`, accept: 'application/json' } });
    if (!response.ok) throw new Error(String(response.status));
    remember(server, account, route, await response.json(), dir);
  };
  const routes = keys.flatMap((key) => {
    const [kind, id] = key.split(':');
    if (kind === 'projects') return ['/api/organizations', '/api/projects'];
    if (kind === 'tasks' && id) return [`/api/projects/${encodeURIComponent(id)}/tasks?page=1&limit=${MAX_TASKS}`];
    if (kind === 'secrets' && id) return [`/api/projects/${encodeURIComponent(id)}/secrets`];
    return [];
  });
  await Promise.allSettled(routes.map(get));
}
