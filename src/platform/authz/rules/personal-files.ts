/**
 * Who reaches a person's My files (wiki features/my-files, planned/files-drive
 * § D6, question Q2). The one place this is decided: the capability policy
 * (authorization.ts `capabilityPolicy`, what a person holds in a project) and
 * the token check (tokens.ts `TokenAuthority.check`, what any token may do
 * there) both ask `personalFilesAccess`.
 *
 * - Its owner, while they belong to its organization: what any owner of a
 *   project holds. Leaving the organization leaves them nothing there.
 * - An organization administrator (holds `organization:member:write` there,
 *   from an organization or installation grant), only while
 *   `PERSONAL_FILES_POLICY.adminsMayOpen`: what their grant holds, through the
 *   project's address. It is never listed for them (`listableBy`), and each
 *   access is audited as `files.personal.access`.
 * - Nobody else: no project grant, team, membership or organization-wide
 *   developer grant reaches it. To them it answers as a missing project.
 */
import type { Capability } from '../../capabilities.js';

/** Q2, still with the owner: may organization administrators open a member's My files? One line. */
export const PERSONAL_FILES_POLICY = { adminsMayOpen: true };

/** What makes someone an organization administrator here: they manage its members. */
export const PERSONAL_FILES_ADMIN_CAPABILITY: Capability = 'organization:member:write';

/** The audit action written for every request someone other than its owner makes there. */
export const PERSONAL_FILES_ACCESS_AUDIT = 'files.personal.access';

export type PersonalFilesAccess = 'owner' | 'admin' | 'none';

/** How `person` reaches the My files of `owner`: `ownerIsMember` (the owner
 * still belongs to its organization), `adminCapabilities` (what `person` holds
 * there from organization and installation grants alone). */
export function personalFilesAccess(input: { owner: string; person: string | undefined; ownerIsMember: boolean;
  adminCapabilities: () => Capability[] }, allows: (held: Capability[], wanted: Capability) => boolean): PersonalFilesAccess {
  if (input.person && input.person === input.owner) return input.ownerIsMember ? 'owner' : 'none';
  if (!input.person || !PERSONAL_FILES_POLICY.adminsMayOpen) return 'none';
  return allows(input.adminCapabilities(), PERSONAL_FILES_ADMIN_CAPABILITY) ? 'admin' : 'none';
}
