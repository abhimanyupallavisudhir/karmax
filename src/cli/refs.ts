import type { Api } from './api.js';
import { CliError, EXIT } from './util.js';

export interface Project { id: string; name: string; organizationId?: string }
export interface Organization { id: string; name: string; slug?: string; previousSlugs?: string[] }
export interface Target { project: Project; organization?: Organization; taskId?: string; taskNumber?: number;
  /** Set when the task is one attempt of several, as `?attempt=` in its address says. */
  taskAttempt?: number; server?: string }

/** The same slug the console puts in URLs (web/app.js `slugify`). */
export function slug(value: string): string {
  return String(value || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'item';
}

/** Whether `ref` names this organization: its id, its slug, or a slug it had
 * before a rename (old console URLs and `org/project` refs keep working). */
export function namesOrganization(organization: Organization, ref: string): boolean {
  return organization.id === ref || orgSlug(organization) === ref || (organization.previousSlugs ?? []).includes(ref);
}

export interface ParsedRef { server?: string; organization?: string; project?: string; task?: string; attempt?: number }

/**
 * `acme/site`, `acme/site#123`, `site#123`, `#123` (in a workspace), a task
 * or project id, or any console URL (`https://tavya.io/acme/site/tasks/123`,
 * `…/tasks/123?attempt=2`).
 */
export function parseRef(ref: string): ParsedRef {
  const value = ref.trim();
  if (/^https?:\/\//.test(value)) {
    const url = new URL(value);
    const segments = decodeURIComponent(url.pathname).split('/').filter(Boolean);
    const at = segments.indexOf('tasks');
    const head = at >= 0 ? segments.slice(0, at) : segments.slice(0, 2);
    const task = at >= 0 ? segments[at + 1] : undefined;
    const attempt = task && /^[1-9]\d{0,8}$/.test(url.searchParams.get('attempt') ?? '') ? Number(url.searchParams.get('attempt')) : undefined;
    const named = { ...(task ? { task } : {}), ...(attempt ? { attempt } : {}) };
    if (head[0] === 'projects') return { server: url.origin, project: head[1], ...named };
    return { server: url.origin, organization: head[0], project: head[1], ...named };
  }
  const [path, task] = value.split('#') as [string, string | undefined];
  if (/^task[_-]/.test(path)) return { task: path };
  const parts = path.split('/').filter(Boolean);
  const parsed: ParsedRef = parts.length >= 2 ? { organization: parts[0], project: parts.slice(1).join('/') }
    : parts.length === 1 ? (/^\d+$/.test(parts[0]!) && task === undefined ? { task: parts[0] } : { project: parts[0] }) : {};
  return task ? { ...parsed, task } : parsed;
}

export async function resolveTarget(api: Api, ref: string, fallbackProjectId?: string): Promise<Target> {
  const parsed = parseRef(ref);
  if (parsed.task && /^task[_-]/.test(parsed.task) && !parsed.project) {
    const task = await taskAddress(api, parsed.task);
    const project = await api.get<Project>(`/api/projects/${encodeURIComponent(task.projectId)}`);
    return { project, ...taskOf(task) };
  }
  let project: Project | undefined;
  let organization: Organization | undefined;
  if (parsed.project) {
    if (/^proj[_-]/.test(parsed.project)) project = await api.get<Project>(`/api/projects/${encodeURIComponent(parsed.project)}`);
    else {
      // A login limited to projects cannot list organizations; its project list is then the whole scope.
      const [organizations, projects] = await Promise.all([api.get<Organization[]>('/api/organizations').catch(() => undefined), api.get<Project[]>('/api/projects')]);
      const orgMatches = parsed.organization && organizations
        ? organizations.filter((entry) => namesOrganization(entry, parsed.organization!))
        : organizations ?? [];
      if (parsed.organization && organizations && !orgMatches.length) throw new CliError(`no organization "${parsed.organization}" that you can access`, EXIT.notFound);
      const allowed = new Set(orgMatches.map((entry) => entry.id));
      const matches = projects.filter((entry) => (!parsed.organization || !organizations || allowed.has(entry.organizationId ?? 'org_personal'))
        && (slug(entry.name) === slug(parsed.project!) || entry.id === parsed.project));
      if (!matches.length) throw new CliError(`no project "${parsed.organization ? `${parsed.organization}/` : ''}${parsed.project}" that you can access`, EXIT.notFound);
      if (matches.length > 1) throw new CliError(`"${parsed.project}" names ${matches.length} projects; say which organization: ${matches
        .map((entry) => `${orgSlug(organizations?.find((o) => o.id === entry.organizationId))}/${slug(entry.name)}`).join(', ')}`, EXIT.usage);
      project = matches[0]!;
      organization = organizations?.find((entry) => entry.id === project!.organizationId);
    }
  } else if (fallbackProjectId) project = await api.get<Project>(`/api/projects/${encodeURIComponent(fallbackProjectId)}`);
  else throw new CliError(`"${ref}" does not name a project; use <organization>/<project>[#<task>]`, EXIT.usage);
  if (!parsed.task) return { project, ...(organization ? { organization } : {}) };
  if (/^task[_-]/.test(parsed.task)) return { project, ...(organization ? { organization } : {}), ...taskOf(await taskAddress(api, parsed.task)) };
  const number = Number(parsed.task);
  if (!Number.isInteger(number) || number < 1) throw new CliError(`"${parsed.task}" is not a task number`, EXIT.usage);
  const task = await api.get<{ id: string }>(`/api/projects/${encodeURIComponent(project.id)}/tasks/by-num/${number}${
    parsed.attempt ? `?attempt=${parsed.attempt}` : ''}`);
  return { project, ...(organization ? { organization } : {}), taskId: task.id, taskNumber: number,
    ...(parsed.attempt ? { taskAttempt: parsed.attempt } : {}) };
}

interface TaskAddress { id: string; projectId: string; num?: number; attempt?: number }

/** A task named by its id, with the number its address has. */
function taskAddress(api: Api, id: string): Promise<TaskAddress> {
  return api.get<TaskAddress>(`/api/tasks/${encodeURIComponent(id)}/address`);
}

function taskOf(task: TaskAddress): Pick<Target, 'taskId' | 'taskNumber' | 'taskAttempt'> {
  return { taskId: task.id, ...(task.num != null ? { taskNumber: task.num } : {}), ...(task.attempt ? { taskAttempt: task.attempt } : {}) };
}

function orgSlug(organization: Organization | undefined): string {
  return organization ? organization.slug ?? slug(organization.name) : '?';
}
