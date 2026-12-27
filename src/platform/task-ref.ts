/**
 * Naming a task, the one way every tool and route reads it (wiki
 * features/task-references). A task number means a different task in each
 * project, so a reference says which project it means, or takes the caller's:
 *
 *   task_…                      its id: always the same task, from anywhere
 *   12, #12                     number 12 of the caller's project
 *   site#12                  number 12 of project "site" (its name as
 *                               links spell it, or its id proj_…) in one of
 *                               the caller's organizations
 *   acme/site#12           …of that organization
 *   https://…/acme/site/tasks/12[?attempt=2]   a console link, as copied
 *
 * The parser is the `tavya` CLI's (src/cli/ref-syntax.ts), so the CLI, links and
 * agents' tools all accept the same forms. A project named here is looked
 * up only in organizations the caller belongs to, so a refusal never tells a
 * stranger which projects exist; whether the caller may then read or act on
 * the task is the tool's own check, exactly as for an id.
 */
import { parseRef, slug } from '../cli/ref-syntax.js';
import type { Organization, Project, TaskRecord } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { NotFoundError, ValidationError } from './errors.js';

/** Where a reference is read from: the caller's project and organizations. */
export interface TaskRefPlace {
  /** Where a bare number is looked up: the caller's project (or the one a request names). */
  projectId?: string;
  /** The organizations whose projects a name may pick: the caller's own. */
  organizationIds: string[];
  /** Whether the caller may read tasks of a project: a refusal's example names
   * only such a project (none without it), so it never tells of one the caller cannot see. */
  readsProject?: (projectId: string) => Promise<boolean>;
}

/** The caller as a token describes it (a ScopedToken, or the parts that matter here). */
export interface TaskRefCaller {
  kind?: string;
  taskId?: string;
  projectId?: string;
  projectIds?: string[];
  organizationId?: string;
  humanSubject?: { userId?: string };
}

const TASK_ID = /^task[_-]/;

/** Whether `value` is a reference other than a bare id: a number, `<project>#<n>`
 * or a console link. Ids pass through every route untouched. */
export function isTaskReference(value: string): boolean {
  const named = value.trim();
  return /^#?\d+$/.test(named) || named.includes('#') || /^https?:\/\//.test(named) || /(^|\/)tasks\/[^/]+$/.test(named);
}

/** Whether `value` names a task without saying which of its attempts: a number,
 * `<project>#n` or a link without `?attempt=`. An id is always one attempt. */
export function namesNoAttempt(value: string): boolean {
  return isTaskReference(value) && !/[?&]attempt=[1-9]/.test(value);
}

/** The reference form `projectFor` resolves (its number in its project). */
export const TASK_REF_FORMS = 'its id (task_…), its number in your project (#12), or another project\'s number as <project>#12';

/** Where the caller stands: its task's project (else the one its token names,
 * or `projectId` when a request names one), and its organizations. */
export async function taskRefPlace(store: Store, caller: TaskRefCaller | undefined, projectId?: string): Promise<TaskRefPlace> {
  const own = caller?.taskId && caller.taskId !== '*' ? await store.getTask(caller.taskId).catch(() => undefined) : undefined;
  const here = projectId ?? own?.projectId ?? caller?.projectId;
  const organizations = new Set<string>();
  for (const id of [here, own?.projectId, caller?.projectId, ...(caller?.projectIds ?? [])]) {
    const organization = id ? await store.projectOrganizationAsync(id).catch(() => undefined) : undefined;
    if (organization) organizations.add(organization);
  }
  if (caller?.organizationId) organizations.add(caller.organizationId);
  // A person (never an agent acting for one) names projects of every organization they belong to.
  const userId = caller?.kind !== 'agent' ? caller?.humanSubject?.userId : undefined;
  if (userId) for (const organization of await store.listOrganizations(userId).catch(() => [])) organizations.add(organization.id);
  return { ...(here ? { projectId: here } : {}), organizationIds: [...organizations] };
}

/** How a project is named in a reference read from `place`: `site`, or `acme/site` in another organization. */
async function projectName(store: Store, project: Project, place?: Pick<TaskRefPlace, 'projectId'>): Promise<string> {
  const organizationId = project.organizationId ?? 'org_personal';
  const hereOrganization = place?.projectId ? await store.projectOrganizationAsync(place.projectId).catch(() => undefined) : undefined;
  if (hereOrganization === organizationId) return slug(project.name);
  const organization = await store.getOrganization(organizationId).catch(() => undefined);
  return `${organization?.slug ?? organizationId}/${slug(project.name)}`;
}

/**
 * How a task is named to someone in `place` (a project id): `#12` in that
 * project, `site#12` in another of its organization, `acme/site#12`
 * elsewhere, and its id when it has no number. Every label one task's agent
 * reads about another (a message's sender, a creator, a reviewer) is built
 * here, so it is a reference the same agent can pass straight back.
 */
export async function taskRefLabel(store: Store, task: Pick<TaskRecord, 'id' | 'num' | 'projectId'>, place?: string): Promise<string> {
  if (task.num == null) return task.id;
  if (!place || place === task.projectId) return `#${task.num}`;
  const project = await store.getProject(task.projectId).catch(() => undefined);
  return project ? `${await projectName(store, project, { projectId: place })}#${task.num}` : task.id;
}

/** `Task #12` / `Task site#12`: a task as the sender of a message read in `place`. */
export async function taskSenderLabel(store: Store, task: Pick<TaskRecord, 'id' | 'num' | 'projectId'>, place?: string): Promise<string> {
  return `Task ${await taskRefLabel(store, task, place)}`;
}

/** A project a reference names, among the caller's organizations. */
async function namedProject(store: Store, organization: string | undefined, name: string, place: TaskRefPlace): Promise<Project> {
  const asked = `${organization ? `${organization}/` : ''}${name}`;
  const missing = () => new NotFoundError(`There is no project "${asked}" in your organization${place.organizationIds.length === 1 ? '' : 's'}. `
    + `Name a task as <project>#<number> with the project's name as its links spell it (…/<organization>/<project>/tasks/<number>), or by its id.`);
  if (/^proj[_-]/.test(name)) {
    const project = await store.getProject(name).catch(() => undefined);
    if (!project || !place.organizationIds.includes(project.organizationId ?? 'org_personal')) throw missing();
    return project;
  }
  let organizations = place.organizationIds;
  if (organization) {
    const found: Organization | undefined = (await store.organizationBySlug(organization).catch(() => undefined))
      ?? (await store.getOrganization(organization).catch(() => undefined));
    organizations = found && organizations.includes(found.id) ? [found.id] : [];
  }
  const wanted = slug(name);
  const matches: Project[] = [];
  for (const id of organizations)
    for (const project of await store.listOrganizationProjects(id)) if (slug(project.name) === wanted || project.id === name) matches.push(project);
  if (!matches.length) throw missing();
  if (matches.length > 1) {
    const names = await Promise.all(matches.map(async (project) => `${(await store.getOrganization(project.organizationId ?? 'org_personal'))?.slug}/${slug(project.name)}`));
    throw new ValidationError(`"${name}" names a project in ${matches.length} of your organizations; say which: ${names.join(', ')}`);
  }
  return matches[0]!;
}

/** The parts of a reference: an id, or a number with the project it names (if any). */
function parse(value: string): { id: string } | { num: number; organization?: string; project?: string; attempt?: number } {
  // A console path without its origin reads like the link it came from.
  const linked = /^\/?[^#?]+\/tasks\/[^/?#]+/.test(value) && !/^https?:\/\//.test(value)
    ? parseRef(`https://link.invalid/${value.replace(/^\/+/, '')}`) : parseRef(value);
  const task = linked.task?.replace(/^#/, '');
  if (!task) throw new ValidationError(`"${value}" names no task: name it by ${TASK_REF_FORMS}.`);
  if (TASK_ID.test(task)) return { id: task };
  if (!/^\d{1,9}$/.test(task) || Number(task) < 1) throw new ValidationError(`"${value}": "${task}" is not a task number. Name a task by ${TASK_REF_FORMS}.`);
  return { num: Number(task), ...(linked.organization ? { organization: linked.organization } : {}),
    ...(linked.project ? { project: linked.project } : {}), ...(linked.attempt ? { attempt: linked.attempt } : {}) };
}

/**
 * The task `ref` names, read from `place`. An id is that task wherever it is
 * (the tool then checks the caller may use it); a bare number is the caller's
 * project's; `<project>#<n>` is that project's. A refusal says where it
 * looked and how to name a task elsewhere.
 */
export async function resolveTaskRef(store: Store, ref: string, place: TaskRefPlace, attemptAsked?: number): Promise<TaskRecord> {
  const value = String(ref ?? '').trim();
  if (!value) throw new ValidationError(`Name the task: ${TASK_REF_FORMS}.`);
  const named = isTaskReference(value) ? parse(value) : { id: value };
  // An attempt asked for beside the reference (`?attempt=` of an API address).
  const parsed = 'num' in named && attemptAsked ? { ...named, attempt: attemptAsked } : named;
  if ('id' in parsed) {
    const task = await store.getTask(parsed.id);
    if (!task) throw new NotFoundError(`There is no task ${parsed.id}.`);
    return task;
  }
  const project = await numberedProject(store, parsed, place);
  const root = await store.getTaskByNum(project.id, parsed.num);
  if (!root || root.projectId !== project.id) throw await numberMissing(store, parsed, project, place);
  const where = await projectName(store, project, place);
  if (!parsed.attempt || (root.attemptNumber ?? 1) === parsed.attempt) return root;
  const attempt = (await store.attemptsOf(root.id)).find((candidate) => (candidate.attemptNumber ?? 1) === parsed.attempt);
  if (!attempt || attempt.projectId !== project.id) throw new NotFoundError(`Task ${where}#${parsed.num} has no attempt ${parsed.attempt}.`);
  return attempt;
}

/** The project a number is read in: the one it names, else the caller's. */
async function numberedProject(store: Store, parsed: { num: number; organization?: string; project?: string }, place: TaskRefPlace): Promise<Project> {
  const project = parsed.project ? await namedProject(store, parsed.organization, parsed.project, place)
    : place.projectId ? await store.getProject(place.projectId) : undefined;
  if (!project) throw new ValidationError(`Task #${parsed.num}: which project? Name it as <project>#${parsed.num} (or <organization>/<project>#${parsed.num}), or by its id.`);
  return project;
}

/** "There is no task #9 in project site." — and, for a bare number, how to name another project's. */
async function numberMissing(store: Store, parsed: { num: number; project?: string }, project: Project, place: TaskRefPlace): Promise<NotFoundError> {
  const example = parsed.project ? undefined : await otherProjectExample(store, project, place);
  return new NotFoundError(`There is no task #${parsed.num} in project ${await projectName(store, project, place)}.${parsed.project ? ''
    : ` A task of another project: <project>#${parsed.num}${example ? ` (e.g. ${example}#${parsed.num})` : ''}, or its id.`}`);
}

/**
 * The refusal `resolveTaskRef` gives for a task that does not exist, for one
 * that does but the caller may not see (#1102): the two answer alike, so a
 * refusal never tells a stranger a task is there.
 */
export async function taskRefMissing(store: Store, ref: string, place: TaskRefPlace): Promise<Error> {
  const value = String(ref ?? '').trim();
  const parsed = isTaskReference(value) ? parse(value) : { id: value };
  if ('id' in parsed) return new NotFoundError(`There is no task ${parsed.id}.`);
  try { return await numberMissing(store, parsed, await numberedProject(store, parsed, place), place); }
  catch (error) { return error as Error; }
}

/** Another project of the caller's organization, to show the qualified form with a real name. */
async function otherProjectExample(store: Store, project: Project, place: TaskRefPlace): Promise<string | undefined> {
  if (!place.readsProject) return undefined;
  const projects = await store.listOrganizationProjects(project.organizationId ?? 'org_personal').catch(() => []);
  for (const candidate of projects)
    if (candidate.id !== project.id && place.organizationIds.includes(candidate.organizationId ?? 'org_personal')
      && await place.readsProject(candidate.id).catch(() => false)) return slug(candidate.name);
  return undefined;
}
