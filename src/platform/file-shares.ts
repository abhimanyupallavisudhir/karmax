import crypto from 'node:crypto';
import type { Store } from '../store/db.js';
import {
  claimEmailGrants, claimFileGrantByLink, countFileGrantsAt, deleteFileGrant, fileGrant, fileGrantById, fileGrantsAt, FILE_GRANTS_PER_PATH_MAX, putFileGrant, sharedWith, updateFileGrant,
  type FileGrant, type FileGrantAccess,
} from '../store/file-shares.js';
import { outsideSharingAllowed } from './authz/rules/file-shares.js';
import { CapabilityError, ValidationError } from './errors.js';
import type { CreatorReach, ShareCreators } from './file-share-creators.js';

/**
 * Sharing files and folders with people (wiki planned/files-drive D11;
 * features/project-files § Sharing): who a path is shared with, sharing it,
 * changing and ending a share, and a person's Shared with me. The gateway
 * decides who may (project:files:share; a sharer gives at most what they can
 * read); the grants themselves are read by the permission engine's
 * `file-share` rule on every Files request.
 */

/** A share as the dialog and the API show it. */
export interface PersonShareView {
  id: string;
  path: string;
  kind: 'file' | 'folder';
  grantee: string;
  access: FileGrantAccess;
  expiresAt?: number;
  /** Its expiry has passed: it no longer opens anything (shown until removed). */
  expired?: true;
  /** Shared with an address nobody has signed in with yet. */
  pending?: true;
  userId?: string;
  name?: string;
  email?: string;
  /** Not a member of the project's organization. */
  outside?: true;
  createdBy: string;
  createdByLabel?: string;
  createdAt: number;
}

/** An entry of Shared with me. */
export interface SharedWithMeView {
  id: string;
  projectId: string;
  projectName: string;
  organizationId: string;
  organizationName?: string;
  path: string;
  name: string;
  kind: 'file' | 'folder';
  access: FileGrantAccess;
  expiresAt?: number;
  sharedBy: string;
  sharedByLabel?: string;
  sharedAt: number;
}

export interface ShareInput {
  projectId: string;
  organizationId: string;
  path: string;
  kind: 'file' | 'folder';
  /** `user:<id>` or email addresses. */
  people: unknown[];
  access: unknown;
  expiresAt?: unknown;
  /** Whether data inside is shared too (the sharer reads the project's data). */
  data: boolean;
  createdBy: string;
}

/** At most this many people in one request. */
export const SHARE_PEOPLE_MAX = 50;
const EMAIL = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;

export class FileShares {
  constructor(private readonly deps: { store: Store; now?: () => number;
    /** Whether each share's sharer still reads what it shares (review 4a). */
    creators?: ShareCreators;
    /** Tell someone at an address no verified account has that a file was shared with them, with the secret
     * that claims it (`claimByLink`); whether it was sent. */
    invite?: (input: { to: string; path: string; kind: 'file' | 'folder'; sharedBy: string; organizationName: string; claim: string }) => Promise<boolean> }) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** Who `path` is shared with, oldest first. */
  async people(projectId: string, path: string): Promise<PersonShareView[]> {
    const grants = await fileGrantsAt(this.deps.store.db, projectId, path);
    return Promise.all(grants.map((grant) => this.viewOf(grant)));
  }

  /** A share as the dialog and the API show it. */
  async viewOf(grant: FileGrant): Promise<PersonShareView> {
    const { store } = this.deps;
    const person = grant.grantee.startsWith('user:') ? await store.findPerson({ id: grant.grantee.slice(5) }) : undefined;
    const member = person ? Boolean(await store.organizationMembership(grant.organizationId, person.id)) : false;
    const by = grant.createdBy.startsWith('user:') ? await store.userDisplayName(grant.createdBy.slice(5)) : undefined;
    return { id: grant.id, path: grant.path, kind: grant.kind, grantee: grant.grantee, access: grant.access,
      ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}), ...(grant.expiresAt !== undefined && grant.expiresAt <= this.now() ? { expired: true as const } : {}),
      ...(grant.grantee.startsWith('email:') ? { pending: true as const, email: grant.grantee.slice(6) } : {}),
      ...(person ? { userId: person.id, name: person.name, ...(person.email ? { email: person.email } : {}) } : {}),
      ...(!member ? { outside: true as const } : {}),
      createdBy: grant.createdBy, ...(by ? { createdByLabel: by } : {}), createdAt: grant.createdAt };
  }

  /** An expiry as given: a future time (ms), or none. */
  private expiry(value: unknown): number | undefined {
    if (value === undefined || value === null) return undefined;
    const at = typeof value === 'string' ? Date.parse(value) : Number(value);
    if (!Number.isFinite(at)) throw new ValidationError('expiresAt must be a time (ms since 1970, or ISO 8601), or null for none');
    if (at <= this.now()) throw new ValidationError('expiresAt must be in the future');
    return Math.floor(at);
  }

  /**
   * Share `path` with each of `people` (Can view `read` / Can edit `write`),
   * or change how it is shared with them. `user:<id>` names someone of the
   * organization (a member, or someone it already shares with); anyone else
   * is named by address. An address is someone's only once they verified it:
   * else the share waits for whoever opens its invite's link (an email with a
   * secret, the only email sharing sends), so nobody gets it by signing up
   * with someone else's address.
   */
  async share(input: ShareInput): Promise<{ people: PersonShareView[]; invited: string[] }> {
    const { store } = this.deps;
    if (input.access !== 'read' && input.access !== 'write') throw new ValidationError('access must be read (Can view) or write (Can edit)');
    const access = input.access;
    const expiresAt = this.expiry(input.expiresAt);
    if (!Array.isArray(input.people) || !input.people.length || input.people.length > SHARE_PEOPLE_MAX)
      throw new ValidationError(`people must list 1 to ${SHARE_PEOPLE_MAX} people (user:<id> or email addresses)`);
    const resolved: Array<{ grantee: string; email?: string; outside: boolean }> = [];
    for (const raw of input.people) {
      const entry = typeof raw === 'string' ? raw.trim() : '';
      if (entry.startsWith('user:')) {
        // Only people of the organization (or already shared with in it) by id: anyone else's id says nothing here.
        const member = Boolean(await store.organizationMembership(input.organizationId, entry.slice(5)));
        const person = member || await organizationGrantee(store, input.organizationId, entry) ? await store.findPerson({ id: entry.slice(5) }) : undefined;
        if (!person) throw new ValidationError(`Not someone of this organization: share with ${entry} by their email address instead.`);
        resolved.push({ grantee: `user:${person.id}`, outside: !member });
      } else if (EMAIL.test(entry)) {
        const person = await store.findPerson({ email: entry });
        resolved.push(person?.emailVerified ? { grantee: `user:${person.id}`, outside: !(await store.organizationMembership(input.organizationId, person.id)) }
          : { grantee: `email:${entry.toLowerCase()}`, email: entry.toLowerCase(), outside: !person || !(await store.organizationMembership(input.organizationId, person.id)) });
      } else throw new ValidationError(`Not a person or an email address: ${entry || String(raw)}`);
    }
    if (resolved.some((person) => person.outside) && !(await outsideSharingAllowed(store, input.organizationId))) {
      const organization = await store.getOrganization(input.organizationId);
      throw new CapabilityError(`Sharing files outside ${organization?.name ?? 'the organization'} is turned off in its settings: share with its members, or ask an administrator.`);
    }
    if ((await countFileGrantsAt(store.db, input.projectId, input.path)) + resolved.length > FILE_GRANTS_PER_PATH_MAX)
      throw new ValidationError(`A file or folder is shared with at most ${FILE_GRANTS_PER_PATH_MAX} people.`);
    const at = this.now();
    const out: PersonShareView[] = [];
    const invited: string[] = [];
    const organization = await store.getOrganization(input.organizationId);
    const sharedBy = (input.createdBy.startsWith('user:') ? await store.userDisplayName(input.createdBy.slice(5)) : undefined) ?? 'Someone';
    for (const person of resolved) {
      const claim = person.email ? crypto.randomBytes(32).toString('base64url') : undefined;
      const { grant, created } = await putFileGrant(store.db, { projectId: input.projectId, organizationId: input.organizationId, path: input.path, kind: input.kind,
        grantee: person.grantee, access, data: input.data, ...(expiresAt !== undefined ? { expiresAt } : {}), createdBy: input.createdBy, at,
        ...(claim ? { claimHash: claimHash(claim) } : {}) });
      if (created && person.email && claim && this.deps.invite && await this.deps.invite({ to: person.email, path: input.path, kind: input.kind, sharedBy,
        organizationName: organization?.name ?? 'an organization', claim }).catch(() => false)) invited.push(person.email);
      out.push(await this.viewOf(grant));
    }
    return { people: out, invited };
  }

  async grant(projectId: string, id: string): Promise<FileGrant | undefined> {
    return fileGrant(this.deps.store.db, projectId, id);
  }

  /** Change how a path is shared with someone: access, or expiry (null: none). */
  async update(projectId: string, id: string, patch: { access?: unknown; expiresAt?: unknown }): Promise<PersonShareView | undefined> {
    if (patch.access !== undefined && patch.access !== 'read' && patch.access !== 'write') throw new ValidationError('access must be read or write');
    const expiresAt = patch.expiresAt === undefined ? undefined : patch.expiresAt === null ? null : this.expiry(patch.expiresAt)!;
    const grant = await updateFileGrant(this.deps.store.db, projectId, id, { ...(patch.access ? { access: patch.access as FileGrantAccess } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}) }, this.now());
    return grant ? this.viewOf(grant) : undefined;
  }

  async revoke(projectId: string, id: string): Promise<FileGrant | undefined> {
    return deleteFileGrant(this.deps.store.db, projectId, id);
  }

  /** Whatever was shared with `email` becomes `userId`'s: only an address they verified (else the invite's link claims it). */
  async claim(userId: string, email: string | undefined, verified: boolean | undefined): Promise<number> {
    if (!email || !verified) return 0;
    return claimEmailGrants(this.deps.store.db, email, userId, this.now());
  }

  /**
   * An invite's link, opened by someone signed in: they read that address's
   * mail, so what was shared with it becomes theirs (whatever address their
   * account has). One use. The entry of their Shared with me it opens.
   */
  async claimByLink(userId: string, secret: unknown): Promise<SharedWithMeView | undefined> {
    if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(secret)) return undefined;
    const claimed = await claimFileGrantByLink(this.deps.store.db, claimHash(secret), userId, this.now());
    return claimed ? this.sharedItem(userId, claimed.id) : undefined;
  }

  /**
   * Shared with me: what is shared with this person by name, from every
   * organization, newest first — from the grants' own rows (an index walk,
   * no scan). Expired ones, those of projects gone, and outside shares while
   * their organization does not allow them are left out.
   */
  async sharedWithMe(userId: string, options: { after?: string; limit?: number } = {}): Promise<{ shared: SharedWithMeView[]; next?: string }> {
    const { store } = this.deps;
    const person = await store.findPerson({ id: userId });
    if (person?.email) await this.claim(userId, person.email, person.emailVerified);
    const page = await sharedWith(store.db, `user:${userId}`, this.now(), { ...(decodeCursor(options.after) ? { before: decodeCursor(options.after)! } : {}),
      ...(options.limit ? { limit: options.limit } : {}) });
    const shared: SharedWithMeView[] = [];
    const usable = new Map<string, Promise<boolean>>();
    const seen = new Map<string, Promise<CreatorReach>>();
    for (const grant of page.grants) {
      const view = await this.sharedView(userId, grant, usable, seen);
      if (view) shared.push(view);
    }
    return { shared, ...(page.next ? { next: encodeCursor(page.next) } : {}) };
  }

  /** One entry of the person's Shared with me (the console opens it by id), or nothing. */
  async sharedItem(userId: string, id: string): Promise<SharedWithMeView | undefined> {
    const grant = await fileGrantById(this.deps.store.db, id);
    if (!grant || grant.grantee !== `user:${userId}` || (grant.expiresAt !== undefined && grant.expiresAt <= this.now())) return undefined;
    return this.sharedView(userId, grant, new Map(), new Map());
  }

  private async sharedView(userId: string, grant: FileGrant, usable: Map<string, Promise<boolean>>, seen: Map<string, Promise<CreatorReach>>)
    : Promise<SharedWithMeView | undefined> {
    const { store, creators } = this.deps;
    const project = await store.getProject(grant.projectId);
    if (!project) return undefined;
    // A share opens only while its sharer reads what it shares (fileShareRoots): one that opens nothing is not listed.
    if (creators) {
      if (!(await creators.opens(grant.createdBy, grant.projectId, grant.path, seen)).read) return undefined;
    }
    const organizationId = project.organizationId ?? grant.organizationId;
    let allowed = usable.get(organizationId);
    if (!allowed) usable.set(organizationId, allowed = (async () => Boolean(await store.organizationMembership(organizationId, userId))
      || outsideSharingAllowed(store, organizationId))());
    if (!(await allowed)) return undefined;
    const organization = await store.getOrganization(organizationId);
    const by = grant.createdBy.startsWith('user:') ? await store.userDisplayName(grant.createdBy.slice(5)) : undefined;
    return { id: grant.id, projectId: project.id, projectName: project.name, organizationId, ...(organization ? { organizationName: organization.name } : {}),
      path: grant.path, name: grant.path.split('/').filter(Boolean).pop() || project.name, kind: grant.kind, access: grant.access,
      ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}), sharedBy: grant.createdBy, ...(by ? { sharedByLabel: by } : {}), sharedAt: grant.createdAt };
  }
}

const claimHash = (secret: string) => crypto.createHash('sha256').update(secret).digest('hex');

/** Whether the organization already shares something with `grantee` (so the sharer may name them by id). */
async function organizationGrantee(store: Store, organizationId: string, grantee: string): Promise<boolean> {
  return Boolean(await store.db.prepare('SELECT 1 AS found FROM file_grants WHERE grantee = ? AND organizationId = ? AND endedAt IS NULL LIMIT 1').get(grantee, organizationId));
}

function encodeCursor(cursor: { at: number; id: string }): string {
  return Buffer.from(JSON.stringify([cursor.at, cursor.id])).toString('base64url');
}
function decodeCursor(value: string | undefined): { at: number; id: string } | undefined {
  if (!value) return undefined;
  try {
    const [at, id] = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    return typeof at === 'number' && Number.isFinite(at) && typeof id === 'string' ? { at, id } : undefined;
  } catch { return undefined; }
}
