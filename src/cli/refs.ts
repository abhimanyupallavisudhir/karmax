import { HttpError, SignedOutError, selectorFor, type Api } from './api.js';
import { accountName, type Account } from './config.js';
import { choose, CliError, EXIT, interactive } from './util.js';

export interface Project { id: string; name: string; organizationId?: string }
export interface Organization { id: string; name: string; slug?: string; previousSlugs?: string[] }
export interface Target { project: Project; organization?: Organization; taskId?: string; taskNumber?: number;
  /** Set when the task is one attempt of several, as `?attempt=` in its address says. */
  taskAttempt?: number; server?: string;
  /** The person (user id) the task acts for, when the server says (wiki features/cli-multi-account). */
  actsFor?: string }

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

/**
 * What a reference names, and — when the person has several accounts on the
 * server and named none — which account it is resolved as (wiki
 * features/cli-multi-account § Picking the account). Only reads are made
 * here, before the command does anything, so a command never runs, or runs
 * again, as an account the person did not mean:
 * - the task's own person, when that is a signed-in account;
 * - an account chosen before for its organization (dropped once it can no longer see it);
 * - else the account in use, if it can see it — unless another can too: then
 *   the person is asked once on a terminal (and it is remembered), and refused
 *   with the choices elsewhere;
 * - an account that cannot see it (404) gives way to the one that can. One that
 *   sees it but may not do something (403) is an error that names it.
 */
export async function resolveTarget(api: Api, ref: string, fallbackProjectId?: string): Promise<Target> {
  if (!api.switchable || api.store.signedIn(api.server).length < 2) return resolveOnce(api, ref, fallbackProjectId);
  return pickAccount(api, ref, fallbackProjectId);
}

/**
 * Cannot see it (as opposed to may not do it): a 404, or a 401 that stood after the sign-in was renewed. Never an
 * ended sign-in (its renewal refused, or none to renew): that is an error naming the account, not a reason to act as
 * another one.
 */
function notVisible(error: unknown): boolean {
  if (error instanceof HttpError) return error.status === 404 || error.status === 401;
  return !(error instanceof SignedOutError) && error instanceof CliError && error.code === EXIT.notFound;
}

/** An organization a route may be kept for (a personal project's has no shared id). */
function routable(organizationId: string | undefined): organizationId is string {
  return Boolean(organizationId && organizationId !== 'org_personal');
}

async function pickAccount(api: Api, ref: string, fallbackProjectId?: string): Promise<Target> {
  const { server, store } = api;
  const everyone = store.accounts(server);
  const candidates = store.signedIn(server);
  const name = (account: Account) => accountName(account, everyone);
  const parsed = parseRef(ref);
  type Outcome = { account: Account; target?: Target; error?: unknown };
  const attempt = async (account: Account): Promise<Outcome> => {
    try { return { account, target: await resolveOnce(account.id === api.account?.id ? api : api.as(account.id), ref, fallbackProjectId) }; }
    catch (error) { return { account, error }; }
  };
  const organizationOf = (target: Target) => ({ id: target.organization?.id ?? target.project.organizationId,
    slug: target.organization ? (target.organization.slug ?? slug(target.organization.name)) : parsed.organization });
  const choose_ = (account: Account, target: Target, why?: string) => { api.switchTo(account.id, why); return target; };

  // The account in use has no sign-in any more: that is said, naming it; never quietly another account instead.
  if (api.account?.signedOut) await api.token();
  // Where to look first: an account chosen before for this organization, else the one in use.
  const routed = parsed.organization ? store.route(server, { slug: parsed.organization }) : undefined;
  const current = api.account && !api.account.signedOut ? api.account : undefined;
  const first = candidates.find((account) => account.id === routed) ?? current ?? candidates[0]!;
  const tried = await attempt(first);
  if (tried.target) {
    const target = tried.target;
    const organization = organizationOf(target);
    // The task's own person wins, when signed in here and able to see it.
    if (target.actsFor && target.actsFor !== first.id) {
      const person = candidates.find((account) => account.id === target.actsFor);
      const own = person && await attempt(person);
      if (own?.target) return choose_(person!, own.target, target.taskNumber != null ? `#${target.taskNumber} acts for this account` : 'the task acts for this account');
    }
    if (target.actsFor === first.id) return choose_(first, target, first.id !== api.account?.id ? 'the task acts for this account' : undefined);
    const remembered = routable(organization.id) ? store.route(server, { id: organization.id }) : undefined;
    if (remembered === first.id) return choose_(first, target);
    if (remembered) {
      const other = candidates.find((account) => account.id === remembered);
      const there = other && await attempt(other);
      if (there?.target) return choose_(other!, there.target, 'chosen before for this organization');
      if (other && there && notVisible(there.error)) await store.dropRoute(server, organization, other.id);
    }
    // Who else sees it: once per organization (then remembered).
    const others = await Promise.all(candidates.filter((account) => account.id !== first.id).map(attempt));
    const readers = [tried, ...others.filter((outcome) => outcome.target)];
    if (readers.length === 1) {
      if (routable(organization.id)) await store.setRoute(server, { id: organization.id, ...(organization.slug ? { slug: organization.slug } : {}) }, first.id);
      return choose_(first, target);
    }
    return ask(readers);
  }
  if (!notVisible(tried.error)) throw named(tried.error, first, candidates, everyone);
  if (routed === first.id && parsed.organization) await store.dropRoute(server, { slug: parsed.organization }, first.id);
  const others = await Promise.all(candidates.filter((account) => account.id !== first.id).map(attempt));
  const readers = others.filter((outcome) => outcome.target);
  if (!readers.length) {
    const refused = others.find((outcome) => outcome.error && !notVisible(outcome.error));
    if (refused) throw named(refused.error, refused.account, candidates, everyone);
    // An organization that went to an account whose sign-in ended: say which (never who owns what nobody here can see).
    const gone = parsed.organization ? store.route(server, { slug: parsed.organization }) : undefined;
    const ended = gone ? everyone.find((account) => account.id === gone && account.signedOut) : undefined;
    throw new CliError(`none of your accounts on ${server} (${candidates.map(name).join(', ')}) can see ${ref}`
      + (ended ? `; it was ${name(ended)}’s, whose sign-in ended: \`tavya login --account ${selectorFor(ended, everyone)}\`` : ''), EXIT.notFound);
  }
  if (readers.length === 1) {
    const only = readers[0]!;
    const organization = organizationOf(only.target!);
    if (routable(organization.id)) await store.setRoute(server, { id: organization.id, ...(organization.slug ? { slug: organization.slug } : {}) }, only.account.id);
    return choose_(only.account, only.target!, `${first.active ? `${name(first)} cannot see it` : 'the only one of your accounts that can see it'}`);
  }
  const person = readers.find((outcome) => outcome.target!.actsFor === outcome.account.id);
  if (person) return choose_(person.account, person.target!, 'the task acts for this account');
  return ask(readers);

  async function ask(readers: Outcome[]): Promise<Target> {
    const organization = organizationOf(readers[0]!.target!);
    const labels = readers.map((outcome) => name(outcome.account));
    const index = await choose(`${labels.join(' and ')} can all see ${ref}. Act as which? (remembered for this organization)`, labels);
    if (index === undefined)
      throw new CliError(`${labels.join(' and ')} can all see ${ref}; say which: ${readers.map((outcome) => `--account ${selectorFor(outcome.account, everyone)}`).join(' or ')}`
        + `${interactive() ? '' : ' (or TAVYA_ACCOUNT)'}`, EXIT.usage);
    const picked = readers[index]!;
    if (routable(organization.id)) await store.setRoute(server, { id: organization.id, ...(organization.slug ? { slug: organization.slug } : {}) }, picked.account.id);
    return choose_(picked.account, picked.target!);
  }
}

/** A refusal (403 and the like) as the account that got it, and how to use another. */
function named(error: unknown, account: Account, candidates: Account[], everyone: Account[]): unknown {
  // The API names the account in its own refusals already, and an ended sign-in says how to sign it in again.
  if (!(error instanceof CliError) || error instanceof HttpError || error instanceof SignedOutError) return error;
  const others = candidates.filter((other) => other.id !== account.id);
  if (!others.length) return error;
  const message = `${error.message.replace(/[.;]+$/, '')} (as ${accountName(account, everyone)}; another account: ${others.map((other) => `--account ${selectorFor(other, everyone)}`).join(' or ')})`;
  return new CliError(message, error.code);
}

async function resolveOnce(api: Api, ref: string, fallbackProjectId?: string): Promise<Target> {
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
  const task = await api.get<{ id: string; actsFor?: string }>(`/api/projects/${encodeURIComponent(project.id)}/tasks/by-num/${number}${
    parsed.attempt ? `?attempt=${parsed.attempt}` : ''}`);
  return { project, ...(organization ? { organization } : {}), taskId: task.id, taskNumber: number,
    ...(parsed.attempt ? { taskAttempt: parsed.attempt } : {}), ...(task.actsFor ? { actsFor: task.actsFor } : {}) };
}

interface TaskAddress { id: string; projectId: string; num?: number; attempt?: number; actsFor?: string }

/** A task named by its id, with the number its address has. */
function taskAddress(api: Api, id: string): Promise<TaskAddress> {
  return api.get<TaskAddress>(`/api/tasks/${encodeURIComponent(id)}/address`);
}

function taskOf(task: TaskAddress): Pick<Target, 'taskId' | 'taskNumber' | 'taskAttempt' | 'actsFor'> {
  return { taskId: task.id, ...(task.num != null ? { taskNumber: task.num } : {}), ...(task.attempt ? { taskAttempt: task.attempt } : {}),
    ...(task.actsFor ? { actsFor: task.actsFor } : {}) };
}

function orgSlug(organization: Organization | undefined): string {
  return organization ? organization.slug ?? slug(organization.name) : '?';
}
