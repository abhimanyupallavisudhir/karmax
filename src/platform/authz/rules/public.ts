/**
 * `public-read`: may anyone read this organization, project, task or wiki
 * without access to it (wiki features/public-projects)?
 *
 * Two opt-ins, both needed: the organization allows public projects
 * (`Organization.publicProjects`, People & authorization), and the project
 * turns itself public (`Project.publicReadOnly`). Its wiki also needs
 * `Organization.publicWiki`. A task is public when its project is and it has
 * started: drafts, tasks armed on a trigger and repeatable series never are.
 *
 * The answer is the same for every principal — signed out, signed in without
 * access, or a member — so it never depends on who asks, and its refusal is
 * one sentence that names nothing: a private resource reads exactly as a
 * missing one (the routes answer 404 for both).
 */
import { taskUnstarted } from '../../../domain/triggers.js';
import { allowed, refused, step, type Decision } from '../decision.js';
import type { AuthorizationEngine, RuleContext } from '../engine.js';
import type { AnyPrincipal } from '../principal.js';

export const PUBLIC_READ = 'public-read';
/** `what`: the organization's wiki rather than the organization itself. */
export interface PublicReadAction { kind: typeof PUBLIC_READ; what?: 'organization-wiki' }

const NOT_PUBLIC = 'This is not public.';
const notPublic = (rule: string): Decision => refused([step(rule, false, NOT_PUBLIC)], { text: 'access to it' });

export async function publicReadRule(engine: AuthorizationEngine, _principal: AnyPrincipal, action: PublicReadAction,
  { scope }: RuleContext): Promise<Decision> {
  const store = engine.store;
  if (!store) return notPublic('public.store');
  let projectId = scope.projectId;
  const started: Decision['reasons'] = [];
  if (scope.taskId) {
    const task = await store.taskMetadataAsync(scope.taskId).catch(() => undefined);
    // A task outside the project named with it is no task of that project.
    if (!task || (projectId && task.projectId !== projectId)) return notPublic('public.task');
    if (taskUnstarted(task.params)) return notPublic('public.task');
    projectId = task.projectId;
    started.push(step('public.task', true, `{task:${task.id}} has started`));
  }
  if (projectId) {
    const project = await store.getProject(projectId).catch(() => undefined);
    if (!project?.publicReadOnly || project.coordinator) return notPublic('public.project');
    const organization = await store.getOrganization(project.organizationId ?? 'org_personal');
    if (!organization?.publicProjects || (scope.organizationId && scope.organizationId !== organization.id)) return notPublic('public.organization');
    return allowed(step('public.organization', true, `{organization:${organization.id}} allows public projects`),
      step('public.project', true, `{project:${project.id}} is public, read-only`), ...started);
  }
  if (!scope.organizationId) return notPublic('public.scope');
  const organization = await store.getOrganization(scope.organizationId);
  if (!organization?.publicProjects) return notPublic('public.organization');
  if (action.what === 'organization-wiki') return organization.publicWiki
    ? allowed(step('public.organization', true, `{organization:${organization.id}} shows its wiki to anyone`)) : notPublic('public.wiki');
  // Its page shows only while something in it is public.
  const projects = await store.listOrganizationProjects(organization.id);
  if (!organization.publicWiki && !projects.some((project) => project.publicReadOnly && !project.coordinator)) return notPublic('public.organization');
  return allowed(step('public.organization', true, `{organization:${organization.id}} shows its public projects to anyone`));
}
