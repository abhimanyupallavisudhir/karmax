import type { AuthorizationSelection } from '../domain/types.js';
import type { VaultTaskPolicyOverrides } from '../autonomy/vault-items.js';
import { ValidationError } from '../platform/errors.js';

/**
 * The body of PATCH /api/tasks/:id/authorization, read strictly. It is a
 * PATCH: a field left out keeps its current value, and a field it does not
 * know is refused (400) rather than ignored. An agent once sent
 * `permissionGrants`, which the route did not read, got 200 and believed its
 * sub-tasks could push (tavya-error 7863c25594cf3582).
 */
export interface TaskAuthorizationPatch {
  /** The level and scope; absent: the task keeps its own. */
  authorization?: AuthorizationSelection | string;
  /** Vault grants (`use-credential:…`); absent: the task keeps the ones it has. */
  credentialGrants?: string[];
  credentialPolicies?: VaultTaskPolicyOverrides;
  /** Capabilities its main agent holds as if approved through request_permission. Added, never removed. */
  permissionGrants?: string[];
  allowAttenuation: boolean;
  acceptAttenuation: boolean;
}

export const TASK_AUTHORIZATION_FIELDS = ['authorization', 'profileId', 'credentialGrants', 'credentialPolicies',
  'permissionGrants', 'allowAttenuation', 'acceptAttenuation'] as const;

export function authorizationSelectionFromBody(value: unknown): AuthorizationSelection | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.level !== 'string' || typeof candidate.scope !== 'string') return undefined;
  return {
    level: candidate.level,
    scope: candidate.scope as AuthorizationSelection['scope'],
    ...(Array.isArray(candidate.projectIds) ? { projectIds: candidate.projectIds.map(String) } : {}),
  };
}

function strings(body: Record<string, unknown>, field: string): string[] | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string'))
    throw new ValidationError(`${field} must be an array of strings`);
  return value as string[];
}

function flag(body: Record<string, unknown>, field: string): boolean {
  const value = body[field];
  if (value === undefined || value === null || typeof value === 'boolean') return value === true;
  throw new ValidationError(`${field} must be true or false`);
}

export function taskAuthorizationPatch(body: unknown): TaskAuthorizationPatch {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('the body must be a JSON object');
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter((key) => !(TASK_AUTHORIZATION_FIELDS as readonly string[]).includes(key));
  if (unknown.length) throw new ValidationError(`unknown field${unknown.length > 1 ? 's' : ''} ${unknown.map((key) => `"${key}"`).join(', ')}: `
    + `a task's authorization takes ${TASK_AUTHORIZATION_FIELDS.join(', ')}`);
  let authorization: AuthorizationSelection | string | undefined;
  if (b.authorization !== undefined && b.authorization !== null) {
    authorization = authorizationSelectionFromBody(b.authorization);
    if (!authorization) throw new ValidationError('authorization must be {level, scope, projectIds?}');
  } else if (b.profileId !== undefined && b.profileId !== null) {
    if (typeof b.profileId !== 'string' || !b.profileId) throw new ValidationError('profileId must be a level name');
    authorization = b.profileId;
  }
  const credentialPolicies = b.credentialPolicies;
  if (credentialPolicies !== undefined && credentialPolicies !== null
    && (typeof credentialPolicies !== 'object' || Array.isArray(credentialPolicies)))
    throw new ValidationError('credentialPolicies must be an object');
  return {
    ...(authorization !== undefined ? { authorization } : {}),
    ...(strings(b, 'credentialGrants') ? { credentialGrants: strings(b, 'credentialGrants') } : {}),
    ...(credentialPolicies ? { credentialPolicies: credentialPolicies as VaultTaskPolicyOverrides } : {}),
    ...(strings(b, 'permissionGrants') ? { permissionGrants: strings(b, 'permissionGrants') } : {}),
    allowAttenuation: flag(b, 'allowAttenuation'),
    acceptAttenuation: flag(b, 'acceptAttenuation'),
  };
}

/** Whether the patch changes nothing but the main agent's permission grants. */
export function onlyPermissionGrants(patch: TaskAuthorizationPatch): boolean {
  return patch.permissionGrants !== undefined && patch.authorization === undefined
    && patch.credentialGrants === undefined && patch.credentialPolicies === undefined;
}
