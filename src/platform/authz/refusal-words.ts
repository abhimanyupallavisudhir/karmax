/**
 * Refusals in plain words for people (wiki features/permission-engine §
 * Refusals people read). A person is told what they can't do, where — only a
 * place they may see — and the one thing that fixes it: who can give them
 * access, or which token or organization to use instead. Never a capability,
 * an id, a rule's name or token jargon ("token is scoped to …", "missing
 * capability …", "delegation …"). Agents keep the precise reason: they ask for
 * exactly the capability it names (`request_permission`).
 */
import { allows, type Capability } from '../capabilities.js';
import { personSessionUser, type FenceCause, type ScopedToken } from '../tokens.js';
import type { AuthorizationEngine, CapabilityCheck, Scope } from './engine.js';

/** What a capability lets someone do, as words after "can't" ("start tasks"). */
const ACTIONS: Array<[RegExp, string]> = [
  [/^task:create$/, 'start tasks'], [/^task:read$/, 'see tasks'], [/^task:delete$/, 'delete tasks'],
  [/^task:conversation:read$/, 'read tasks’ conversations'], [/^task:conversation:message$/, 'message tasks'],
  [/^task:conversation:(?:fork|share)$/, 'share or fork tasks’ conversations'], [/^task:review:execute$/, 'run Review actions'],
  [/^task:review:write$/, 'add to Reviews'], [/^task:event:read$/, 'read tasks’ events'], [/^task:escalate$/, 'ask people for decisions'],
  [/^task:git:/, 'publish or import tasks’ branches'], [/^task:manage-own$/, 'manage your own tasks'], [/^task:/, 'change tasks'],
  [/^review:approve$/, 'confirm Reviews'], [/^(?:confirm|resolve)-decision$/, 'answer this'], [/^merge-into:/, 'land changes on this branch'],
  [/^project:create$/, 'create projects'], [/^project:read$/, 'open this project'], [/^project:delete$/, 'delete this project'],
  [/^project:settings:read$/, 'see the project’s settings'], [/^project:settings:write$/, 'change the project’s settings'],
  [/^project:secret:use$/, 'use the project’s secrets'], [/^project:files:share$/, 'share files'], [/^project:files:/, 'open the project’s files'],
  [/^project:transfer-/, 'move projects'], [/^project:resource/, 'change the project’s resources'], [/^project:/, 'change this project'],
  [/^repository:read$/, 'see the project’s repositories'], [/^repository:/, 'change the project’s repositories'],
  [/^organization:wiki:write$/, 'edit the organization’s Memory'], [/^organization:wiki/, 'read the organization’s Memory'],
  [/^organization:read$/, 'see the organization'], [/^organization:create$/, 'create organizations'],
  [/^organization:member/, 'manage the organization’s people'], [/^organization:/, 'change the organization’s settings'],
  [/^team:/, 'manage teams'], [/^skill:/, 'edit Memory'],
  [/^payment:read$/, 'see payments'], [/^payment:/, 'manage payments'], [/^use-card:/, 'pay with cards'],
  [/^credential:read$/, 'see passwords, keys and app accounts'], [/^credential:reveal$/, 'reveal passwords and keys'],
  [/^(?:credential|vault):/, 'change passwords and keys'], [/^use-credential:/, 'use this password or key'],
  [/^connection:/, 'use connected apps'], [/^model-login:/, 'renew model sign-ins'],
  [/^inbox:read$/, 'read the inbox'], [/^inbox:/, 'change the inbox'], [/^profile:/, 'see profiles'],
  [/^settings:read$/, 'see the installation’s settings'], [/^settings:/, 'change the installation’s settings'],
  [/^user:read$/, 'see everyone’s accounts'], [/^user:/, 'manage accounts'], [/^workflow:read$/, 'see workflows'], [/^workflow:/, 'change workflows'],
  [/^github:actions:read$/, 'see GitHub Actions'], [/^github:/, 'run GitHub Actions'], [/^diagnostic:/, 'read diagnostics'],
  [/^(?:queue|process):/, 'see the queue'], [/^subscription:/, 'give plans'], [/^authorization:read$/, 'see who may do what'], [/^authorization:/, 'change who may do what'],
];

/** "start tasks", "change the project’s settings"; "do that" for a capability with no words yet. */
export function capabilityAction(capability: string | undefined): string {
  return ACTIONS.find(([pattern]) => pattern.test(capability ?? ''))?.[1] ?? 'do that';
}

/** Words that must never reach a person in a refusal (tests/refusal-words.test.ts). */
export const REFUSAL_JARGON = /\b(?:proj|org|task|usr|user|vi|vreq|preq|areq|grant|tok|spr|card)_[A-Za-z0-9]{6,}|\b(?:missing capability|token is scoped|scoped to|delegation|capabilit(?:y|ies)|request_permission)\b|\b[a-z]+(?:-[a-z]+)*:(?:[a-z*]+(?:[:-][a-z*]+)*)\b/i;

/**
 * A refused capability check in words for whoever holds `bearer`: a person's
 * session gets plain words (see the module comment); anyone else the check's
 * own precise reason.
 */
export async function refusalWords(engine: AuthorizationEngine, bearer: string, capability: Capability, scope: Scope | undefined,
  checked: CapabilityCheck): Promise<string> {
  const record = checked.record ?? await engine.tokens.verify(bearer);
  const precise = checked.reason ?? `missing capability ${capability}`;
  if (checked.fence === 'signed-out' && !record) return precise;
  const userId = record ? personSessionUser(record) : undefined;
  if (!record || !userId) return precise;
  return personRefusal(engine, record, userId, capability, scope ?? {}, checked.fence);
}

async function personRefusal(engine: AuthorizationEngine, record: ScopedToken, userId: string, capability: Capability, scope: Scope,
  fence: FenceCause | undefined): Promise<string> {
  const action = capabilityAction(capability);
  switch (fence) {
    case 'signed-out': return 'You were signed out. Sign in again to continue.';
    case 'moving': return 'This project is being moved. Try again when the move finishes.';
    case 'history': return 'This task is from before its project moved. Start a new task to continue its work.';
    case 'other-organization': return `You can’t ${action} there from here: it belongs to another organization. Switch to that organization and try again.`;
    default: break;
  }
  // A request that names no project or organization asks for what only the installation's operator holds.
  if (!scope.projectId && !scope.taskId && !scope.organizationId) return `Only this installation’s operator can ${action} across the whole installation.`;
  const { projectId, organizationId, own, visible, where: place } = await personPlace(engine, userId, scope, record.organizationId);
  const where = place ? ` in ${place}` : '';
  if (fence === 'elsewhere') return `You can’t ${action}${where} from here. Open it there and try again.`;
  // An app grant (CLI, MCP client, personal token) may be what limits them, not their access.
  const grantId = record.identitySessionId?.startsWith('grant_') ? record.identitySessionId : undefined;
  if (grantId && allows(own, capability)) {
    const grant = await engine.store?.kvGet(`app-grant:${grantId}`).then((raw) => raw ? JSON.parse(raw) as { name?: string; kind?: string } : undefined).catch(() => undefined);
    const what = grant?.kind === 'token' ? `This token${grant.name ? ` (${grant.name})` : ''}` : `This app${grant?.name ? ` (${grant.name})` : ''}`;
    return `${what} can’t ${action}${where}: it was given less access than you have. Make one with that access in Apps and tokens.`;
  }
  // Who could give them access: the people who manage who works there and hold it themselves, named only where the
  // person may see the place (never themself).
  const holders = visible && organizationId
    ? (await engine.holders(organizationId, [
      // A project's members are managed by whoever may edit the project; the organization's roles by whoever manages its people.
      ...(projectId ? [{ capabilities: ['project:edit', capability], projectId }] : []),
      { capabilities: ['organization:member:write', capability] }])
      .catch(() => [] as string[])).filter((holder) => holder !== `user:${userId}`)
    : [];
  const who = holders.length ? await engine.names(holders).catch(() => undefined) : undefined;
  const roles = visible && organizationId ? await roleWords(engine, userId, capability, organizationId).catch(() => '') : '';
  if (roles === 'operator') return `You can’t ${action}${where}: only this installation’s operator can.`;
  return `You can’t ${action}${where}${roles}. ${who ? `${who} can give you access.` : 'Ask an administrator of this organization for access.'}`;
}

const LEVELS = ['viewer', 'developer', 'maintainer', 'administrator', 'superadmin', 'god'];

/** ": you’re a Viewer there, and it takes Developer or above" — the person's role and the lowest one that may (or 'operator'). */
async function roleWords(engine: AuthorizationEngine, userId: string, capability: Capability, organizationId: string): Promise<string> {
  const authorization = engine.authorization;
  if (typeof authorization?.profile !== 'function' || typeof authorization.selectionForPrincipal !== 'function') return '';
  const profile = (level: string) => authorization.profile(level, undefined, organizationId);
  let lowest: string | undefined;
  for (const level of LEVELS) {
    const found = await profile(level);
    if (found && allows(found.capabilities, capability)) { lowest = level; break; }
  }
  if (!lowest) return '';
  if (lowest === 'god') return 'operator';
  const name = async (level: string) => (await profile(level))?.name ?? level;
  const selection = await authorization.selectionForPrincipal(`user:${userId}`, organizationId);
  const takes = `it takes ${await name(lowest)} or above`;
  if (!selection) return `: ${takes}`;
  const role = await name(selection.level);
  return `: you’re ${/^[AEIOU]/i.test(role) ? 'an' : 'a'} ${role} there, and ${takes}`;
}

/**
 * Where a person was refused, only as they may see it themself (#1102; an app
 * grant may see less, but who reads this is the person): "project tavya", "a
 * project you can’t see", the organization's name, or "this organization".
 */
export async function personPlace(engine: AuthorizationEngine, userId: string, scope: Scope, fallbackOrganizationId?: string): Promise<{
  projectId?: string; organizationId?: string; own: Capability[]; visible: boolean; where: string;
}> {
  const store = engine.store;
  const authorization = engine.authorization;
  const projectId = scope.projectId ?? (scope.taskId ? await store?.taskProjectIdAsync(scope.taskId) : undefined);
  const organizationId = scope.organizationId ?? (projectId ? await store?.projectOrganizationAsync(projectId) : undefined) ?? fallbackOrganizationId;
  const own = authorization ? await authorization.capabilitiesAsync(`user:${userId}`, projectId, organizationId).catch(() => [] as Capability[]) : [];
  const project = projectId ? await store?.getProject(projectId).catch(() => undefined) : undefined;
  const organization = !projectId && organizationId ? await store?.getOrganization(organizationId).catch(() => undefined) : undefined;
  const visible = projectId ? !!project && allows(own, 'project:read') : !!organization && allows(own, 'organization:read');
  const where = projectId ? (visible ? `project ${project!.name}` : 'a project you can’t see')
    : organization ? (visible ? organization.name : 'this organization') : '';
  return { ...(projectId ? { projectId } : {}), ...(organizationId ? { organizationId } : {}), own, visible, where };
}
