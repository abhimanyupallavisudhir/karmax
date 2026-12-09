import { allows, type Capability } from './capabilities.js';

/**
 * Who may manage or read a credential: its owner (wiki features/vault-encryption,
 * features/service-connections).
 *
 * A vault item or app connection belongs to the organization, or to one of its
 * projects (`ownerProjectId`). The organization's vault powers stay organization
 * capabilities — `credential:write` (manage) and `credential:reveal` (read
 * regardless of policy, loosen it, approve requests) — which no project grant
 * can carry (PROJECT_GRANT_CEILING). What a project owns is instead its own
 * project's setting, like its project secrets: whoever may write that project's
 * settings (`project:settings:write`, a Project maintainer) manages it and reads
 * it. Organization authority keeps working over everything.
 */
export type OwnerPower = 'manage' | 'reveal';

export const ORGANIZATION_OWNER_CAPABILITY: Record<OwnerPower, Capability> = {
  manage: 'credential:write',
  reveal: 'credential:reveal',
};

/** What a project's own credentials need, for either power. */
export const PROJECT_OWNER_CAPABILITY: Capability = 'project:settings:write';

/**
 * Whether `caps`, held in `callerProjectId`, give `power` over something owned
 * by `ownerProjectId` (undefined: the organization). Capabilities held in one
 * project say nothing about another project's credentials, so a project owner
 * must match the caller's project; `callerProjectId` undefined means `caps` are
 * organization-wide grants, which hold in every project of it (an
 * Administrator maintains every project, so it also reads their own items).
 */
export function ownerAuthority(caps: Capability[], power: OwnerPower, ownerProjectId: string | undefined,
  callerProjectId: string | undefined): boolean {
  if (allows(caps, ORGANIZATION_OWNER_CAPABILITY[power])) return true;
  return !!ownerProjectId && (callerProjectId === undefined || ownerProjectId === callerProjectId)
    && allows(caps, PROJECT_OWNER_CAPABILITY);
}

/**
 * Whether a person may still approve requests for a credential from a task of
 * `projectId`: what resolving one takes (the gateway's `ownerRefusal`), held
 * now. A credential allowed "for this task" holds while its person could allow
 * it again (vault-items.ts `connectVaultApprovers`).
 */
export function credentialApproverCheck(authorization: {
  capabilities(principalId: string, projectId?: string, organizationId?: string): Promise<Capability[]>;
}) {
  return async (userId: string, { organizationId, projectId, ownerProjectId }:
    { organizationId: string; projectId?: string; ownerProjectId?: string }): Promise<boolean> => {
    const where = ownerProjectId ?? projectId;
    return ownerAuthority(await authorization.capabilities(`user:${userId}`, where, organizationId), 'reveal', ownerProjectId, where);
  };
}

/**
 * OB-1 (wiki planned/operator-blind-secrets): the installation's operator — a
 * person whose own grant is the global God level — reads no credential of an
 * organization they are not a member of. The organization's vault capability
 * is already withheld from them there (`capabilityPolicy`); this covers the
 * other path, a project's own items, which `project:settings:write` reads and
 * God still holds for support. Their one way in is an audited break-glass
 * reveal (the gateway's `/api/vault/items/:id/reveal` with `breakGlass`).
 * `principalId` is whose authority the caller carries: a person, or the person
 * a task acts for.
 */
export async function operatorOutside(store: {
  organizationMembership(organizationId: string, userId: string): Promise<unknown>;
  listPrincipalGrants(principalId?: string): Promise<Array<{ scopeKey: string; profileId: string }>>;
} | undefined, principalId: string | undefined, organizationId: string): Promise<boolean> {
  if (!store || !principalId?.startsWith('user:')) return false;
  if (await store.organizationMembership(organizationId, principalId.slice(5))) return false;
  return (await store.listPrincipalGrants(principalId)).some((grant) => grant.scopeKey === 'global' && grant.profileId === 'god');
}
