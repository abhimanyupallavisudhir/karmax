import type { World } from '../world/types.js';
import { participantAuthorization } from '../platform/agent-authority.js';
import { delegatingAncestors } from '../platform/delegation.js';
import type { TaskRecord } from '../domain/types.js';
import type { SiteCame } from '../domain/site-came.js';
import { MAIN_AGENT } from '../domain/participants.js';
import { decayVaultUsage, type VaultUsage, type VaultSelectionUsage } from '../util/vault-usage.js';
import crypto from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { CredentialBroker } from './broker.js';
import { organizationScope, userScope, type VaultScope } from './vault-keys.js';
import { DEFAULT_SHARING, inResolutionOrder, normalizeSharing, resolutionTier, sharingAllows, sharingAlwaysFor, sharingShows,
  type PersonalSharing, type ResolutionTier } from '../domain/personal-items.js';
import { personalAvatar } from '../platform/personal-owner.js';
import { lendBrowser, lendSite, siteLent } from '../platform/lent.js';
import type { Store } from '../store/db.js';
import { deleteItemConnectorWrites } from './connector-writes.js';
import { Capability, allows } from '../platform/capabilities.js';
import { approvalHolds } from '../platform/approvals.js';
import { CapabilityError, ConflictError, NotFoundError, ValidationError } from '../platform/errors.js';
import { newId } from '../util/id.js';
import type { Urgency } from '../domain/types.js';
import type { CredentialWants } from '../domain/credential-fill.js';
import type { Via } from '../platform/sub-task-asks.js';
import { isEnvName } from '../util/shell.js';
import { envEntryProblem, type SkippedEnv } from '../util/work-env.js';
import { parseSavedSession, sessionDomainError } from './browser-session.js';
import { sharedDomainError, siteHost, siteMatches } from '../domain/site-domains.js';
import { isEnvelope } from '../../browser-extension/lib/seal.js';
import { handoverReaches, type SignInHandover } from '../domain/sign-in-handover.js';
import { paths } from '../config/paths.js';
import { handleRef, intentOf, recordSecretRefs } from './task-secrets.js';
import type { VaultReference } from './password-managers.js';

/**
 * Vault items (wiki plans/PLAN-passwords §4): the typed product layer over the raw
 * handle→secret vault. An item bundles what a human thinks of as "one
 * credential" — a site login (password + TOTP seed + domains), an API key, an
 * SSH key, a .env bag — so it can be granted to tasks as a unit.
 *
 * Metadata lives in the store's kv (like git profiles); secrets live in the
 * vault under item-scoped handles, resolved JIT through the broker after THIS
 * service's item-level capability + policy check (the broker call itself is
 * self-authorized, mirroring GitProfiles.resolveSecret — the real gate is here).
 *
 * Grants use the existing wildcard grammar (§6): a task may use an item when
 * its effective capabilities cover `use-credential:item:<id>`, one of the
 * item's `use-credential:tag:<tag>`s, or one of its
 * `use-credential:domain:<domain>`s — or when a human resolved an access
 * request for it (one-shot pass / task grant extension, §7).
 */

export type VaultItemType = 'login' | 'api-key' | 'ssh-key' | 'env' | 'passkey' | 'session' | 'note';
export type VaultFieldName = 'password' | 'totp' | 'secret' | 'privateKey' | 'env' | 'passkey' | 'session' | 'note';

/** The secret fields each item type may carry. Item CRUD never returns their
 * values; the gateway's separate human-administrator inspection route resolves
 * one field explicitly and records the reveal in the audit log. */
export const ITEM_FIELDS: Record<VaultItemType, VaultFieldName[]> = {
  login: ['password', 'totp', 'note'],
  'api-key': ['secret'],
  'ssh-key': ['privateKey'],
  env: ['env'],
  // A passkey stores the CDP virtual-authenticator credential as one JSON blob
  // ({credentialId, privateKey, rpId, userHandle, signCount}); §8.
  passkey: ['passkey'],
  // A signed-in browser session: the site's cookies and localStorage, as
  // browser-session.ts captures them; one JSON blob.
  session: ['session'],
  note: ['note'],
};

/**
 * A value a login holds under a name of its own: a bank's PIN, memorable word, security answer, customer number…
 * (wiki features/blind-use § Bank sign-ins). `secret` ones are typed masked and kept from the agent like a password;
 * plain ones (a customer number, an email) are typed as they are. Their values live in the vault under
 * `itemHandle(id, namedKey(name))`; the item lists names only.
 */
export interface NamedField { name: string; secret: boolean }

/** How a field of an item is addressed below the item: a built-in field, or a named one by its lower-cased name. */
export type ItemFieldKey = VaultFieldName | `named:${string}`;
export const namedKey = (name: string): `named:${string}` => `named:${name.trim().toLowerCase()}`;
export const isNamedKey = (key: string): key is `named:${string}` => key.startsWith('named:');

/** What fill_credential calls the built-in fields, which no named field may be called. */
export const BUILT_IN_FIELD_NAMES = ['username', 'password', 'totp', 'otpauth', 'note', 'notes', 'secret', 'privatekey', 'env', 'passkey', 'session'];

/** A login that names the payment card it signs in with (a bank that asks for a card number): what its fields are
 *  called. The values are the card's, typed only on the login's sites and never revealed. */
export const CARD_SIGN_IN_FIELDS = ['card number', 'card expiry'] as const;
export type CardSignInField = (typeof CARD_SIGN_IN_FIELDS)[number];

/** At most this many named fields on one item, each name at most this long. */
export const MAX_NAMED_FIELDS = 50;
export const MAX_FIELD_NAME = 64;

/** A named field's name as given, or why it cannot be one. */
export function namedFieldError(name: string): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return 'a named field needs a name';
  if (trimmed.length > MAX_FIELD_NAME) return `a field name is at most ${MAX_FIELD_NAME} characters`;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return 'a field name is one line of text';
  if (BUILT_IN_FIELD_NAMES.includes(trimmed.toLowerCase()) || trimmed.toLowerCase().replace(/\s+/g, '') === 'privatekey')
    return `"${trimmed}" is a built-in field: use that field instead`;
  return undefined;
}

/** The item's named field called `name` (any case), if it has one. */
export function namedField(item: Pick<VaultItem, 'named'>, name: string): NamedField | undefined {
  const wanted = name.trim().toLowerCase();
  return item.named?.find((field) => field.name.toLowerCase() === wanted);
}

/** Does the item hold a value for this field key? */
export function hasFieldKey(item: Pick<VaultItem, 'fields' | 'named'>, key: ItemFieldKey): boolean {
  return isNamedKey(key) ? !!item.named?.some((field) => namedKey(field.name) === key) : item.fields.includes(key);
}

/** The fields an item holds, by name only: the built-in ones, its named fields, and a linked card's (wiki
 *  features/blind-use § Bank sign-ins). Its username is metadata, said beside them. */
export function fieldNames(item: Pick<VaultItem, 'fields' | 'named' | 'card'>): string[] {
  const own = item.named?.map((field) => field.name) ?? [];
  const card = item.card ? CARD_SIGN_IN_FIELDS.filter((name) => !own.some((field) => field.toLowerCase() === name)) : [];
  return [...item.fields, ...own, ...card];
}

/** The field `asked` names on this item: a built-in field of its type, else one of its named fields (any case;
 *  `named:<name>` too). Undefined when it has neither. */
export function fieldKeyOf(item: Pick<VaultItem, 'type' | 'named'>, asked: string): ItemFieldKey | undefined {
  const name = asked.trim();
  if ((ITEM_FIELDS[item.type] as string[]).includes(name)) return name as VaultFieldName;
  const field = namedField(item, isNamedKey(name) ? name.slice('named:'.length) : name);
  return field ? namedKey(field.name) : undefined;
}

/** A linked card's field `asked` names (`card number`, `card expiry`), unless the login has its own field of that name. */
export function cardFieldOf(item: Pick<VaultItem, 'card' | 'named'>, asked: string): CardSignInField | undefined {
  const name = asked.trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  if (!item.card || namedField(item, name)) return undefined;
  return CARD_SIGN_IN_FIELDS.find((field) => field === name);
}

export interface VaultItemPolicy {
  /** Non-revealing use (browser fill, spawn-time injection). */
  use: 'auto' | 'ask';
  /** Plaintext to the agent — the audited exception (§5C). */
  reveal: 'auto' | 'ask' | 'never';
}

/** A task may override either policy dimension for each credential it was
 * explicitly granted. Missing dimensions inherit the item's organization-wide
 * default, so later global changes still flow through to the task. */
export type VaultTaskPolicyOverrides = Record<string, Partial<VaultItemPolicy>>;

const USE_RANK: Record<VaultItemPolicy['use'], number> = { auto: 0, ask: 1 };
const REVEAL_RANK: Record<VaultItemPolicy['reveal'], number> = { auto: 0, ask: 1, never: 2 };

/** Does `next` make `prior` easier to obtain than its policy allows? */
export function loosensPolicy(prior: VaultItemPolicy, next: Partial<VaultItemPolicy> | undefined): boolean {
  return (next?.use !== undefined && USE_RANK[next.use] < USE_RANK[prior.use])
    || (next?.reveal !== undefined && REVEAL_RANK[next.reveal] < REVEAL_RANK[prior.reveal]);
}

/**
 * An edit that would hand out an existing item's secret without revealing it
 * outright, and therefore needs vault read access (`credential:reveal`):
 * loosening its policy, or adding a site its password can be filled into
 * (a page the editor controls reads the filled value back).
 */
export function weakensProtection(prior: VaultItem,
  next: { policy?: Partial<VaultItemPolicy>; domains?: string[] }): string | undefined {
  if (loosensPolicy(prior.policy, next.policy)) return `loosen the policy of "${prior.label}"`;
  const known = new Set((prior.domains ?? []).map((domain) => domain.trim().toLowerCase()));
  if (next.domains?.some((domain) => domain.trim() && !known.has(domain.trim().toLowerCase())))
    return `add sites "${prior.label}" can be filled into`;
  return undefined;
}

export interface VaultItem {
  id: string;
  type: VaultItemType;
  label: string;
  /** Fill/domain-grant matching; a page origin must suffix-match one (§5B). */
  domains?: string[];
  /** An item a password manager keeps (`provenance.source` connector:…): the sites of `domains` added in tavya (a
   *  person's edit, an approved site request) that its store does not list. Each sync keeps them beside the store's,
   *  and drops one once the store lists it too (wiki features/login-sites § Synced items). */
  addedDomains?: string[];
  username?: string;
  tags?: string[];
  /** api-key: env var carrying the secret at spawn; ssh-key: env var carrying
   *  the materialized key file's path. Absent ⇒ not injected at spawn. */
  envVar?: string;
  /** The project that owns it; absent: the organization. A project's items are
   *  seen and used by that project's tasks only, and managed, read and decided
   *  by its maintainers as well as by organization authority (owner-authority.ts).
   *  The secrets stay under the organization's data key: the marker decides who,
   *  not which key (wiki features/vault-encryption). */
  ownerProjectId?: string;
  /** The person who owns it (wiki features/personal-items): kept in their own
   *  vault (`vault:personal-items:<id>`, secrets under their data key), usable in
   *  every organization they belong to as `sharing` allows, decided by them
   *  (or their Authorizer) alone. Exclusive with `ownerProjectId`. */
  ownerUserId?: string;
  /** A person's item: who sees it, whose tasks use it without asking, who decides. */
  sharing?: PersonalSharing;
  /** session: in at most one task's browser at a time, for sites that rotate
   *  their tokens on use and would sign the other copies out (session-holds.ts). */
  exclusive?: boolean;
  /** A live reference into a linked password manager (password-managers.ts):
   * the item holds no secret; each use fetches its value from the manager. */
  reference?: VaultReference;
  /** session: a sign-in a person gave from their own browser (wiki
   * features/browser-extension § Sign-in handover). Fixed once made. */
  handover?: SignInHandover;
  /** Which secret fields currently have stored values (never the values); a
   * reference's: the fields its manager supplies. */
  fields: VaultFieldName[];
  /** A login's own named values (PIN, memorable word…), names only: `NamedField`. */
  named?: NamedField[];
  /** A login that signs in with a payment card's number or expiry: that card's id (a person links it, never an
   *  agent). Its `CARD_SIGN_IN_FIELDS` are typed only on this login's sites. */
  card?: string;
  policy: VaultItemPolicy;
  /** `source`: manual | connector:<name> | task:<id>. `externalId` identifies
   *  an imported connector item (and remains the legacy single write-back
   *  binding). `externalIds` records every connector an agent-created item was
   *  pushed to, so later rotations update the right entries without guessing.
   *  `syncedAt` is when the secrets were last mirrored IN, which is what a
   *  re-sync compares against the store's own change time (never `updatedAt`,
   *  which also moves when the user edits a policy here). */
  provenance: {
    source: string;
    taskId?: string;
    externalId?: string;
    externalIds?: Record<string, string>;
    at: number;
    /** Import format marker: older pass entries need one complete notes refresh. */
    passNotesVersion?: number;
    connectorFormatVersion?: number;
    syncedAt?: number;
    /** Source fingerprint recorded with the last successful import. */
    sourceRevision?: string;
  };
  /** Successful field accesses; absent on items created before usage tracking. */
  useCount?: number;
  frecencyScore?: number;
  frecencyUpdatedAt?: number;
  lastUsedAt?: number;
  updatedAt: number;
}

export type AccessMode = 'use' | 'reveal';
export type AccessStatus = 'granted' | 'needs_approval' | 'denied';

export interface CredentialAccessRequest {
  id: string;
  taskId: string;
  projectId?: string;
  itemId?: string;
  /** Set when the agent asked by site rather than by item (incl. not-in-vault). */
  domain?: string;
  /** What the agent named when no item matched it (an id or a name such as
   * "R2"), so the person sees what is being asked for. */
  name?: string;
  field?: VaultFieldName;
  /** Not in the vault: what the agent said it needs (its type, label, variables),
   *  which the person's card asks for (src/domain/credential-fill.ts). */
  wants?: CredentialWants;
  mode: AccessMode;
  /** `access` (default) = the task lacks a grant/policy approval. `reset` = the
   *  stored secret appears WRONG (login rejected it) and the agent cannot
   *  self-reset because recovery goes to the human's own inbox — fix the item
   *  (or send the reset code as a follow-up), then grant to let it retry. */
  kind?: 'access' | 'reset' | 'site';
  /** `site`: the site a refused fill asks to add to the item (`itemId`) for good, decided as a reveal of it is (wiki
   *  features/login-sites § Adding a site). Approving adds it; it grants no use by itself. */
  addSite?: string;
  why?: string;
  /** `withdrawn`: the task that asked took it back (withdraw_ask): nobody decides it any more. */
  status: 'pending' | 'granted' | 'denied' | 'withdrawn';
  resolution?: { action: 'once' | 'task' | 'always' | 'deny'; by: string; at: number };
  withdrawn?: { by: string; at: number; reason: string };
  /** Ignored by a person: it no longer notifies anyone, but stays pending. */
  dismissed?: { by: string; at: number };
  /** Whom it asks, when its parent named them (sub-task-asks.ts); absent ⇒
   * the task's creator and the organization's owners. */
  audience?: string[];
  /** A sub-task's request: the parent it came through, and its agent's note. */
  via?: Via;
  /** A person's item: its owner, who alone (or their Authorizer) decides it. */
  ownerUserId?: string;
  /** A person's identity in a browser or app of theirs (wiki features/simple-permissions): a site of their Chrome (`signed-in`), a sign-in
   * into a site through another (`sso`, `from` the account's site), or an app on their computer (`app`: site `app:<app id>`, `from` its name).
   * A yes lends it to every task acting for them until they revoke it (src/platform/lent.ts). `personOnly`: only its owner lends it, in their
   * browser — never their Authorizer (the Terminal, wiki features/person-computer-use); `note` is tavya's line on the ask saying why.
   * `came`: a page held on its way to `site` came from the site `from` (one agents may use; `signIn`: a redirect to a sign-in page),
   * so the ask says so ("…? wikipedia.org’s sign-in goes there."). Wording only: the lend is `site` alone, and never an address. */
  site?: { site: string; reason: 'signed-in' | 'sso' | 'app'; from?: string; personOnly?: true; note?: string; came?: SiteCame };
  /** How the task's Authorizer field routed it (wiki features/task-authorizer). */
  authorizerRoute?: import('../domain/task-authorizer.js').AuthorizerRoute;
  /** The task's agent that asked (`do`, `responder`, `agent-3`…), when one did:
   *  a "once" that covers a turn covers that agent's next turn. Absent: any. */
  participant?: string;
  /** Why this task is asked again although a person decided an earlier
   * request of it for this item ("… allowed it once, and that use is spent").
   * Said to the person and to the agent, so neither is left guessing. */
  asksAgain?: string;
  createdAt: number;
  /** Human-facing task metadata added by the gateway; never persisted in the
   * organization-scoped request record. */
  task?: { id: string; num?: number; title: string; projectId: string };
  /** Added by the gateway too: a site request's line, the login's sites and whether the new one is of their domain. */
  line?: string;
  /** Added by the gateway too: an open request for an item the vault lacks, its card's fields. */
  fill?: import('../domain/credential-fill.js').CredentialFill;
}

export interface VaultItemStore {
  /** Serialize compound reads and writes on the same transaction connection. */
  transaction<T>(operation: () => Promise<T>): Promise<T>;
  /** Store.lock: entity locks held until the transaction ends. In-memory
   * stores, whose transactions never interleave, need none. */
  lock?(...keys: string[]): Promise<void>;
  vaultSelectionHistory?(organizationId: string, now: number): Promise<Record<string, VaultSelectionUsage>>;
  vaultUsageHistory?(itemIds: string[], now: number): (Record<string, VaultUsage>) | Promise<Record<string, VaultUsage>>;
  kvGet(k: string): (string | undefined) | Promise<string | undefined>;
  kvSet(k: string, v: string): (void) | Promise<void>;
  kvClaim?(k: string, v: string): boolean | Promise<boolean>;
  kvDelete?(k: string): (void) | Promise<void>;
  /** One range read of every key under a prefix; stores without it are read per key. */
  kvEntries?(prefix: string): Promise<Array<{ key: string; value: string }>>;
  appendAudit(entry: { principalId: string; action: string; scopeKey?: string; detail?: Record<string, unknown> }): (number) | Promise<number>;
  /** Store.appendEvent and the task's tenant: a parked request is announced on
   * its task in the same transaction (see `park`). Stores without them are
   * standalone vaults with no tasks to announce on. */
  appendEvent?(event: { taskId: string; type: string; ts: number; payload: Record<string, unknown> }): Promise<number>;
  taskAttribution?(taskId: string): Promise<{ organizationId: string; projectId?: string } | undefined>;
  /** A person's name, for a request that says who allowed it before. */
  userDisplayName?(userId: string): Promise<string | undefined>;
  /** The person a task acts for (wiki features/avatars § Who calls an Authorizer):
   * whose own personal items it uses. Stores without it see no personal items. */
  taskPersonUserId?(taskId: string): Promise<string | undefined>;
  /** Whether a person is still a member of an organization: their items
   * reach its tasks only while they are (checked live, on every use). */
  hasOrganizationMembershipAsync?(organizationId: string, userId: string): Promise<boolean>;
  listOrganizationMemberships?(organizationId: string): Promise<Array<{ userId: string }>>;
  getAvatar?(id: string): Promise<{ id: string; ownerUserId?: string; organizationId: string } | undefined>;
}

let copiesBroker: CredentialBroker | undefined;

/** Production connects the broker that deletes a finished task's copies of
 * password-manager values (`releaseReferenceCopies`, run as its requests
 * settle; runtime/execution-services.ts). The store that settles a task has no
 * broker of its own. */
export function connectReferenceCopies(broker: CredentialBroker | undefined): void {
  copiesBroker = broker;
}

/** Where a task's copy of a value it read from a password manager is kept. */
const referenceCopy = (intent: string, itemId: string, field: VaultFieldName) => `reference-use:${intent}:${itemId}:${field}`;

/** Delete the copies of password-manager values a task used, now that it has
 * ended: they were kept only to hide those values from what it showed. */
export async function releaseReferenceCopies(store: { kvEntries?(prefix: string): Promise<Array<{ key: string }>>; kvDelete?(k: string): void | Promise<void>;
  getTask?(id: string): Promise<{ intentId?: string } | undefined> }, taskId: string): Promise<void> {
  if (!copiesBroker || !store.kvEntries) return;
  const owner = `secretref:${await intentOf(store, taskId)}:handle:`;
  for (const { key } of await store.kvEntries(`${owner}reference-use:`)) {
    await copiesBroker.deleteHandle(key.slice(owner.length));
    await store.kvDelete?.(key);
  }
}

/** A person's decision that answers later asks for the rest of a task. A site request's yes adds a site and grants no
 *  use (wiki features/login-sites § Adding a site); a reset report's, none either. */
const forTheTask = (request: CredentialAccessRequest) =>
  request.status === 'granted' && (request.kind ?? 'access') === 'access' && (request.resolution?.action === 'task' || request.resolution?.action === 'always');
/** A reveal also lets the agent use it without seeing it. */
const modeCovers = (granted: AccessMode, asked: AccessMode) => granted === asked || granted === 'reveal';

// Items and access requests are ORGANIZATION resources (the tenant boundary):
// one org's agents must never see another's credentials. Grants and one-shot
// passes are keyed by taskId (a task belongs to exactly one org), so they need
// no org qualifier.
const kvItems = (org: string) => `vault:items:${org}`;
/** A person's own items, whichever organizations they use them in. */
export const kvPersonalItems = (userId: string) => `vault:personal-items:${userId}`;
/** Which person a personal item id belongs to (decisions find it by id). */
export const kvPersonalOwner = (itemId: string) => `vault:personal-owner:${itemId}`;
/** A person's item put into a task's environment is in their log once per task: claimed here. Deleted with the task
 * (Store.deleteTask) and with the owner's account (account erasure, by the item's id). */
export const usedLoggedPrefix = 'vault:used-logged:';
export const kvUsedLogged = (taskId: string, itemId: string) => `${usedLoggedPrefix}${taskId}:${itemId}`;
const kvRequests = (org: string) => `vault:requests:${org}`;
/** Access statistics live beside the index, one key per item: bumping them on
 *  every access used to rewrite the whole organization index (AU-25). */
export const kvUsagePrefix = (org: string) => `vault:usage:${org}:`;
type ItemUsage = Pick<VaultItem, 'useCount' | 'frecencyScore' | 'frecencyUpdatedAt' | 'lastUsedAt'>;

/** A damaged index must never read as empty: the next write would replace
 *  every entry with just the new one (AU-28). Fail closed; the stored bytes
 *  stay untouched for recovery. */
function parseIndex<T>(raw: string, what: string): T {
  try { return JSON.parse(raw) as T; }
  catch { throw new Error(`${what} is unreadable, so it was left untouched; restore it from a backup`); }
}
const kvGrant = (taskId: string) => `vault:grant:${taskId}`;
const kvPasses = (taskId: string) => `vault:pass:${taskId}`;
const kvTaskPolicies = (taskId: string) => `vault:task-policy:${taskId}`;
/** What `envFor` gave the last turn of each of a task's agents: which turn, and which items. */
const kvDelivered = (taskId: string) => `vault:delivered:${taskId}`;
type Delivered = Record<string, { turn: string; items: string[] }>;

/** A person's approval waiting to be used. A plain one is spent by the one use
 *  it answers (a fill, a reveal). A `turn` one answers a credential that reaches
 *  a task only in its turn's environment (`deliveredAtTurnStart`): it covers the
 *  first turn of the asking agent that starts (or uses it) after the approval,
 *  `boundTo` that turn's stable id, and is spent when any other turn starts. */
interface Pass { itemId: string; mode: AccessMode; turn?: true; participant?: string; boundTo?: string }

/** Whether an item reaches a task as an environment variable or a key file,
 *  written when one of its agent's turns starts (`envFor`) — never mid-turn. */
export function deliveredAtTurnStart(item: Pick<VaultItem, 'type' | 'envVar' | 'fields'>): boolean {
  if (item.type === 'env') return item.fields.includes('env');
  if (item.type === 'api-key') return !!item.envVar && item.fields.includes('secret');
  if (item.type === 'ssh-key') return !!item.envVar && item.fields.includes('privateKey');
  return false;
}

/** Where a credential delivered at turn start is, for an agent: `$VAR` (the
 *  path of its key file), or an env bag's own variables. */
export function deliveredWhere(item: Pick<VaultItem, 'type' | 'envVar'>): string {
  if (item.type === 'env') return 'its variables';
  return item.type === 'ssh-key' ? `$${item.envVar} (the path of its key file)` : `$${item.envVar}`;
}

/**
 * How the asking agent uses a credential just approved, said in the decision
 * message it gets. An item given at turn start is in no running turn's
 * environment: the agent must know to end its turn (#1316).
 */
export function credentialUseText(item: Pick<VaultItem, 'id' | 'type' | 'envVar' | 'fields'> | undefined, mode: AccessMode,
  action: 'once' | 'task' | 'always'): string {
  if (!item || mode !== 'use' || !deliveredAtTurnStart(item))
    return action === 'once' ? `It covers one ${mode}: retry the blocked ${mode} operation now.`
      : `Retry the blocked ${mode} operation now; the grant is already active.`;
  const where = deliveredWhere(item);
  const howToUse = `If this turn already has it (request_credential with item_id "${item.id}" says), use it now; `
    + `otherwise end this turn now with pause(1) and use it in your next turn.`;
  return action === 'once'
    ? `It covers one turn of yours: the first to start after this approval has ${where} in its environment, until that turn ends; a later turn must ask again. ${howToUse}`
    : `Every turn that starts from now on has ${where} in its environment. ${howToUse}`;
}

/** What `list_credentials` says of an approval not used yet. */
export function onceView(item: Pick<VaultItem, 'type' | 'envVar'>, pass: { mode: AccessMode; available: 'now' | TurnPassState }):
  { mode: AccessMode; available: 'now' | TurnPassState; note: string } {
  const note = pass.available === 'now'
    ? `allowed once: one ${pass.mode === 'reveal' ? 'reveal (get_credential)' : 'use (fill_credential)'}`
    : pass.available === 'this_turn'
      ? `allowed once, for this turn: ${deliveredWhere(item)} is set until it ends`
      : `allowed once, for your next turn: end this turn with pause(1); that turn has ${deliveredWhere(item)}`;
  return { mode: pass.mode, available: pass.available, note };
}

/** A once-approval of an item delivered at turn start, as one turn sees it:
 *  it covers this turn, or the next one to start. */
export type TurnPassState = 'this_turn' | 'next_turn';

export function itemHandle(itemId: string, field: ItemFieldKey): string {
  return `item:${itemId}:${field}`;
}

/** The capability patterns that authorize using an item (§6 grant grammar). */
export function itemCaps(item: VaultItem): Capability[] {
  return [
    `use-credential:item:${item.id}`,
    ...(item.tags ?? []).map((t) => `use-credential:tag:${t}`),
    ...(item.domains ?? []).map((d) => `use-credential:domain:${d}`),
  ];
}

/** The sites a save names, as hosts; a shared domain not stored before is refused, or dropped when `drop`. */
function siteList(given: string[], prior: string[] | undefined, drop: boolean): string[] {
  const kept = new Set((prior ?? []).map((domain) => domain.trim().toLowerCase()));
  const out: string[] = [];
  for (const raw of given) {
    const site = raw.trim();
    if (!site) continue;
    if (kept.has(site.toLowerCase())) { out.push(site); continue; }
    const host = siteHost(site);
    if (!host) continue;
    const error = sharedDomainError(host);
    if (error && drop) continue;
    if (error) throw new ValidationError(error);
    if (!out.includes(host)) out.push(host);
  }
  return out;
}

/** Does `host` belong to `domain` (exact or subdomain), inside the one registrable domain it names? Never for a
 *  domain many people's sites share (`github.io`): src/domain/site-domains.ts. */
export function domainMatches(host: string, domain: string): boolean {
  return siteMatches(host, domain);
}

// ── search: finding an item by what an agent knows about it ─────────────────

/** Host labels that say nothing about whose credential it is. */
const GENERIC_HOST_WORDS = new Set(['www', 'signin', 'signup', 'login', 'auth', 'account', 'accounts', 'app', 'my', 'secure', 'id', 'sso', 'portal', 'console']);

/** The words a site's host shares with how people name its credentials:
 *  `signin.aws.amazon.com` → aws, amazon (a pass entry `totp/aws` has no domain). */
export function hostWords(host: string): string[] {
  const labels = host.toLowerCase().replace(/^\*\./, '').replace(/\.$/, '').split('.');
  return labels.slice(0, -1).filter((word) => word.length > 1 && !GENERIC_HOST_WORDS.has(word));
}

/** How well one query term names an item: 3 a whole word or a covering domain,
 *  2 a word prefix, 1 any substring of its non-secret metadata, 0 no match. */
function termScore(item: VaultItem, term: string): number {
  const domains = item.domains ?? [];
  if (term.includes('.') && domains.some((domain) => domainMatches(term, domain))) return 3;
  const texts = [item.label, ...domains, item.username ?? '', item.envVar ?? '', ...(item.tags ?? [])].map((text) => text.toLowerCase());
  const words = texts.flatMap((text) => text.split(/[^a-z0-9]+/)).filter(Boolean);
  if (words.includes(term)) return 3;
  if (words.some((word) => word.startsWith(term))) return 2;
  return texts.some((text) => text.includes(term)) ? 1 : 0;
}

/**
 * The items best named by `query`, best first: each whitespace-separated term
 * is matched against the label, domains, username, env var and tags (never a
 * secret or a note). `every` term must match by default; `some` ranks items by
 * how many of the words they share. Ties go to the more recently used item.
 */
export function searchVaultItems<T extends VaultItem>(items: T[], query: string, opts: { limit?: number; match?: 'every' | 'some' } = {}): T[] {
  const terms = query.toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (!terms.length) return [];
  const scored = items.map((item) => {
    const scores = terms.map((term) => termScore(item, term));
    const matched = opts.match === 'some' ? scores.some(Boolean) : scores.every(Boolean);
    return { item, matched, score: scores.reduce((sum, score) => sum + score, 0) };
  }).filter((entry) => entry.matched);
  scored.sort((a, b) => b.score - a.score
    || (b.item.frecencyScore ?? 0) - (a.item.frecencyScore ?? 0)
    || a.item.label.localeCompare(b.item.label));
  return scored.slice(0, opts.limit ?? 20).map((entry) => entry.item);
}

/** Other items that may hold `field` for `host`: another account on the site,
 *  or an item named after it with no domains at all — a TOTP seed is often its
 *  own entry (`totp/aws`), which a lookup by domain never reaches. An item for
 *  a different site is never a candidate, whatever its name. */
export function relatedVaultItems<T extends VaultItem>(items: T[], host: string, field: VaultFieldName, exclude?: string): T[] {
  const words = hostWords(host);
  return items.flatMap((item) => {
    if (item.id === exclude || !item.fields.includes(field)) return [];
    const covers = (item.domains ?? []).some((domain) => domainMatches(host, domain));
    const named = words.reduce((sum, word) => sum + termScore(item, word), 0);
    return covers || (!item.domains?.length && named) ? [{ item, score: named + (covers ? 3 : 0) }] : [];
  }).sort((a, b) => b.score - a.score || (b.item.frecencyScore ?? 0) - (a.item.frecencyScore ?? 0))
    .slice(0, 5).map((entry) => entry.item);
}

// ── TOTP (RFC 6238, the broker-side code computation of §5B) ─────────────────

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('invalid base32 TOTP secret');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** Current TOTP code for a stored seed (accepts a bare base32 secret or an
 *  otpauth:// URI, which is what QR-code imports and connectors carry). */
export function totpCode(seed: string, nowMs = Date.now(), stepSeconds = 30, digits = 6): string {
  let secret = seed.trim();
  let step = stepSeconds;
  let len = digits;
  let algo = 'sha1';
  if (secret.startsWith('otpauth://')) {
    const u = new URL(secret);
    if (u.hostname !== 'totp') throw new Error('Only TOTP otpauth URIs are supported');
    secret = u.searchParams.get('secret') ?? '';
    step = Number(u.searchParams.get('period') ?? step) || step;
    len = Number(u.searchParams.get('digits') ?? len) || len;
    algo = (u.searchParams.get('algorithm') ?? algo).toLowerCase();
  }
  // The URI comes from an import; bound it before it reaches the HMAC.
  if (!['sha1', 'sha256', 'sha512'].includes(algo)) throw new Error(`unsupported TOTP algorithm "${algo}"`);
  if (!Number.isInteger(step) || step < 5 || step > 300) throw new Error(`unsupported TOTP period ${step}`);
  if (!Number.isInteger(len) || len < 4 || len > 10) throw new Error(`unsupported TOTP digit count ${len}`);
  if (!secret) throw new Error('TOTP seed is empty');
  const counter = Math.floor(nowMs / 1000 / step);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac(algo, base32Decode(secret)).update(msg).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const code = ((mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** len).toString().padStart(len, '0');
  return code;
}

// ── the service ────────────────────────────────────────────────────���─────────

const TURN_KEYS = '.karmax-injection/vault';

const TURN_KEY_PREFIX = 'karmax-turn-keys-';

/** A private host directory for one turn's key files, named by its owner's pid
 * so a later sweep can tell a crashed turn's plaintext keys from a live one's. */
export function turnKeyDirectory(tmp = os.tmpdir()): string {
  return fs.mkdtempSync(path.join(tmp, `${TURN_KEY_PREFIX}${process.pid}-`));
}

/** Remove the turn key directories whose process is gone (a crash skipped
 * `removeTurnKeys`). Run at primary and worker start; returns how many. */
export function sweepTurnKeys(tmp = os.tmpdir()): number {
  let swept = 0;
  for (const name of fs.readdirSync(tmp)) {
    if (!name.startsWith(TURN_KEY_PREFIX)) continue;
    const pid = Number(/^karmax-turn-keys-(\d+)-/.exec(name)?.[1]);
    if (pid > 0) {
      try { process.kill(pid, 0); continue; } // alive (or not ours to signal): a live turn may own it
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') continue; }
    }
    fs.rmSync(path.join(tmp, name), { recursive: true, force: true });
    swept++;
  }
  return swept;
}

/** Delete the key files `envFor` wrote for a turn that has ended. */
export async function removeTurnKeys(keys: World | string): Promise<void> {
  if (typeof keys === 'string') { fs.rmSync(keys, { recursive: true, force: true }); return; }
  const removed = await keys.exec('rm', ['-rf', '--', path.posix.join(keys.handle.root, TURN_KEYS)]);
  if (removed.code !== 0) throw new Error('could not remove the turn\'s key files');
}

/** Remove every host copy of a vault key left by versions before AU-33. */
export function removeLegacyKeyCopies(home = paths().state): void {
  fs.rmSync(path.join(home, 'vault-items'), { recursive: true, force: true });
}

export class VaultItems {
  constructor(
    private store: VaultItemStore,
    private broker?: CredentialBroker,
    private home = paths().state,
    /** The owning organization (tenant boundary). Every item/request key is
     *  scoped to it; the gateway binds it from the caller's token org. */
    private organizationId = 'org_personal',
    /** The task agent acting (`responder`, `agent-3`…, from its token). An agent
     *  with its own authority uses its own per-item policy overrides. */
    private participant?: string,
    /** The project the caller acts within: it sees the organization's items and
     *  that project's own, never another project's. Absent: the whole
     *  organization (organization authority and trusted machinery). */
    private projectId?: string,
    /** A task acting: its person's own items and other members' visible ones
     *  join the organization's (wiki features/personal-items). Absent: the
     *  organization's and its projects' only. */
    private reach?: { taskId: string },
  ) {}

  /** A person's own vault: their items, under their own data key, in no
   *  organization. Its CRUD is the person's; tasks reach it through an
   *  organization's `VaultItems` built with a `reach`. */
  static personal(store: VaultItemStore, broker: CredentialBroker | undefined, userId: string, home = paths().state): VaultItems {
    userScope(userId); // a valid scope id, or it throws
    const vault = new VaultItems(store, broker, home, 'org_personal');
    vault.person = userId;
    return vault;
  }
  /** Set on a person's own vault (`VaultItems.personal`). */
  private person?: string;

  /** Where this instance's items live: an organization's index or a person's. */
  private get itemsKey(): string { return this.person ? kvPersonalItems(this.person) : kvItems(this.organizationId); }
  private get usagePrefix(): string { return this.person ? `vault:personal-usage:${this.person}:` : kvUsagePrefix(this.organizationId); }
  private get secretScope(): VaultScope { return this.person ? userScope(this.person) : organizationScope(this.organizationId); }

  /** The organization's item index, access requests and connector outbox are
   * rewritten under one lock (`vault:<orgId>` in STORE_LOCK_ORDER); a person's
   * own index under `vault:user:<userId>`. */
  private lockVault(): Promise<void> | undefined {
    return this.store.lock?.(this.person ? `vault:user:${this.person}` : `vault:${this.organizationId}`);
  }

  // ── items ──
  /** The items this caller may see: all of the organization's, or within a
   *  project the organization's and that project's own; with a task's `reach`,
   *  also the personal items that task reaches. A person's own vault: theirs. */
  async list(): Promise<VaultItem[]> {
    if (this.person) return this.index();
    const items = (await this.index()).filter((item) => this.visibleIn(item, this.projectId));
    return this.reach ? [...items, ...(await this.personalReach(this.reach.taskId))] : items;
  }

  // ── a person's items, as an organization's tasks reach them ──

  /** A person's own items (their whole personal vault), read-only. */
  private async personalItems(userId: string): Promise<VaultItem[]> {
    const raw = await this.store.kvGet(kvPersonalItems(userId));
    if (!raw) return [];
    const items = parseIndex<VaultItem[]>(raw, 'A personal vault item index');
    const prefix = `vault:personal-usage:${userId}:`;
    for (const item of items) {
      item.ownerUserId = userId;
      item.sharing = normalizeSharing(item.sharing);
      const usage = await this.store.kvGet(prefix + item.id);
      if (usage) Object.assign(item, JSON.parse(usage) as ItemUsage);
    }
    return items;
  }

  /** Is `userId` still a member of this organization? Live, every time. */
  private async member(userId: string): Promise<boolean> {
    if (this.store.hasOrganizationMembershipAsync) return this.store.hasOrganizationMembershipAsync(this.organizationId, userId);
    if (this.store.listOrganizationMemberships)
      return (await this.store.listOrganizationMemberships(this.organizationId)).some((member) => member.userId === userId);
    return false;
  }

  /** The person `taskId` acts for, if the store can say. */
  private async taskPerson(taskId: string | undefined): Promise<string | undefined> {
    return taskId ? this.store.taskPersonUserId?.(taskId) : undefined;
  }

  /** The personal items a task of this organization reaches: its person's own
   * and the ones other members show to the organization, while each owner is
   * still a member. A task acting for nobody reaches none. */
  async personalReach(taskId: string): Promise<VaultItem[]> {
    if (this.person || !this.store.listOrganizationMemberships) return [];
    const person = await this.taskPerson(taskId);
    if (!person) return [];
    const out: VaultItem[] = [];
    for (const { userId } of await this.store.listOrganizationMemberships(this.organizationId))
      for (const item of await this.personalItems(userId))
        if (sharingShows(item.sharing!, userId, person) && handoverReaches(item, taskId)) out.push(item);
    return out;
  }

  /** A personal item by id, whoever owns it, for deciding a request of this
   * organization's: only while its owner is a member here. Never a lookup an
   * agent's call reaches (that is `get`, through its task's `reach`). */
  async personalItem(itemId: string): Promise<VaultItem | undefined> {
    if (this.person) return (await this.index()).find((item) => item.id === itemId);
    const owner = await this.store.kvGet(kvPersonalOwner(itemId));
    if (!owner || !(await this.member(owner))) return undefined;
    return (await this.personalItems(owner)).find((item) => item.id === itemId);
  }

  /** Whose own item `itemId` is, if a person's: whether or not they are still a member here (an approval of it
   * must not be judged as the organization's once they left). */
  async personalOwner(itemId: string): Promise<string | undefined> {
    return (await this.store.kvGet(kvPersonalOwner(itemId))) ?? undefined;
  }

  /** An item a request of this organization names: the organization's, a
   * project's, or a member's own. */
  async decisionItem(itemId: string): Promise<VaultItem | undefined> {
    return (await this.index()).find((item) => item.id === itemId) ?? this.personalItem(itemId);
  }

  /** Where `item` stands for `taskId`'s need (`resolutionTier`): chosen on the
   * task (an item grant naming it, or the task's own), its person's own, the
   * project's, the organization's, another person's. */
  async tierFor(item: VaultItem, taskId: string | undefined, caps: Capability[]): Promise<ResolutionTier> {
    // Chosen: named in the task's credential grants (or one it was given), or made by it.
    const chosen = !!taskId && (item.provenance.taskId === taskId
      || [...caps, ...(await this.extensionCaps(taskId))].some((cap) => cap === `use-credential:item:${item.id}`));
    return resolutionTier(item, { chosen, personUserId: await this.taskPerson(taskId) });
  }

  /** `items` in the order tavya picks them for `taskId` (wiki
   * features/personal-items § Resolution): another person's only when nothing
   * earlier fits, or when `named`. */
  async inOrderFor(items: VaultItem[], taskId: string | undefined, caps: Capability[], named?: string): Promise<VaultItem[]> {
    const ranked = [];
    for (const item of items) ranked.push({ item, tier: await this.tierFor(item, taskId, caps), named: item.id === named });
    return inResolutionOrder(ranked);
  }

  /** Is `item` the organization's, or `projectId`'s own? (No project: everything.) */
  private visibleIn(item: VaultItem, projectId: string | undefined): boolean {
    return !projectId || !item.ownerProjectId || item.ownerProjectId === projectId;
  }

  /** The project of the task acting, when the store can say. */
  private async taskProject(taskId: string): Promise<string | undefined> {
    return (await this.store.taskAttribution?.(taskId))?.projectId
      ?? (await (this.store as { getTask?(id: string): Promise<{ projectId?: string } | undefined> }).getTask?.(taskId))?.projectId;
  }

  /** May `taskId` (else this instance's project) see a project's own item? An
   *  item of the organization is everyone's; a project's is its tasks' only.
   *  Fails closed when the task's project cannot be told. */
  private async reaches(item: VaultItem, taskId: string | undefined): Promise<boolean> {
    // A person's item: a task of an organization they are still a member of,
    // acting for them, or for anyone when they show it to the organization.
    if (item.ownerUserId) {
      if (this.person) return false;
      const person = await this.taskPerson(taskId);
      return !!person && handoverReaches(item, taskId) && (await this.member(item.ownerUserId)) && sharingShows(normalizeSharing(item.sharing), item.ownerUserId, person);
    }
    if (!item.ownerProjectId) return true;
    if (taskId) return (await this.taskProject(taskId)) === item.ownerProjectId;
    return !this.projectId || this.projectId === item.ownerProjectId;
  }

  /** Every item of the organization, whoever owns it: the index writes rewrite. */
  private async index(): Promise<VaultItem[]> {
    return this.store.transaction(async () => {
    let raw = (await this.store.kvGet(this.itemsKey));
    if (!raw) return [];
    let items = parseIndex<VaultItem[]>(raw, 'The vault item index');
    let legacy = items.filter((item) => item.frecencyUpdatedAt === undefined);
    if (legacy.length && this.store.lock) {
      // Rewriting the index: re-read it under the lock its writers take.
      await this.lockVault();
      raw = (await this.store.kvGet(this.itemsKey));
      if (!raw) return [];
      items = parseIndex<VaultItem[]>(raw, 'The vault item index');
      legacy = items.filter((item) => item.frecencyUpdatedAt === undefined);
    }
    if (legacy.length) {
      const now = Date.now();
      const history = (await this.store.vaultUsageHistory?.(legacy.map((item) => item.id), now)) ?? {};
      for (const item of legacy) {
        // Prefer dated audit evidence. Without it, preserve the old count as
        // the initial score, but do not invent a last-use timestamp.
        Object.assign(item, history[item.id] ?? {
          useCount: item.useCount ?? 0, frecencyScore: item.useCount ?? 0, frecencyUpdatedAt: now,
        });
      }
      (await this.store.kvSet(this.itemsKey, JSON.stringify(items)));
    }
    const prefix = this.usagePrefix;
    const usage = this.store.kvEntries ? await this.store.kvEntries(prefix)
      : (await Promise.all(items.map(async (item) => ({ key: prefix + item.id, value: await this.store.kvGet(prefix + item.id) }))))
        .filter((row): row is { key: string; value: string } => row.value !== undefined);
    const byId = new Map(items.map((item) => [item.id, item]));
    for (const { key, value } of usage) {
      const item = byId.get(key.slice(prefix.length));
      if (item) Object.assign(item, JSON.parse(value) as ItemUsage);
    }
    if (this.person) for (const item of items) { item.ownerUserId = this.person; item.sharing = normalizeSharing(item.sharing); }
    return items;

    });
  }

  /** Presentation metadata kept separate from access statistics and secrets. */
  async listForSelection(): Promise<(VaultItem & VaultSelectionUsage)[]> {
    const items = await this.list();
    const now = Date.now();
    const usage = await this.store.vaultSelectionHistory?.(this.organizationId, now) ?? {};
    return items.map((item) => ({ ...item, ...(usage[item.id] ?? {
      selectionCount: 0, selectionFrecencyScore: 0, selectionUpdatedAt: now,
    }) }));
  }

  async get(id: string): Promise<VaultItem | undefined> {
    return (await this.list()).find((i) => i.id === id);
  }

  /** The one item an agent named by its label rather than its id ("R2"):
   * the label itself, else the only label containing it. */
  async findByName(name: string): Promise<VaultItem | undefined> {
    const wanted = name.trim().toLowerCase();
    if (!wanted) return undefined;
    const items = await this.list();
    const exact = items.filter((item) => item.label.trim().toLowerCase() === wanted);
    if (exact.length) return exact.length === 1 ? exact[0] : undefined;
    const partial = items.filter((item) => item.label.toLowerCase().includes(wanted));
    return partial.length === 1 ? partial[0] : undefined;
  }

  /** Items whose `domains` cover `host` (subdomains match). */
  async findByDomain(host: string): Promise<VaultItem[]> {
    return (await this.list()).filter((i) => (i.domains ?? []).some((d) => domainMatches(host, d)));
  }

  /** The item a connector previously mirrored for `externalId`, if any (§9). */
  async findByExternal(source: string, externalId: string): Promise<VaultItem | undefined> {
    return (await this.list()).find((i) => i.provenance.source === source && i.provenance.externalId === externalId);
  }

  /** Internal: read a stored secret WITHOUT the capability/policy gate — for
   *  trusted host-side machinery only (connector write-back, passkey load).
   *  Never expose the result to an agent; the gated path is `resolveField`. */
  async readSecret(item: VaultItem, field: ItemFieldKey): Promise<string | undefined> {
    if (!hasFieldKey(item, field)) return undefined;
    // Never past the gate: a reference is fetched only by resolveField, audited.
    if (item.reference) throw new ValidationError(`“${item.label}” is read live from its password manager and is never copied into another store`);
    return this.requireBroker().resolve(itemHandle(item.id, field), { taskId: item.provenance.taskId, caps: [`use-credential:item:${item.id}:${field}`, `use-credential:*`] });
  }

  /**
   * Create/update an item. Sparse-update semantics throughout: secret fields
   * are write-only (a provided non-empty string replaces the vault entry;
   * absent leaves it untouched — mirrors GitProfiles.save), and on update an
   * omitted metadata field keeps its stored value (clear with '' / []), and so
   * does an omitted `type`: an item's type is fixed at creation, since grants,
   * fields and write-back targets all follow from it.
   *
   * Everything refused here is the caller's to fix, so it is thrown typed
   * (400/404/409 through `errorStatus`), never as a bare Error the gateway
   * would answer as an unexpected 500.
   */
  async save(args: {
    id?: string;
    /** Required to create; on update omit it (or repeat the stored type). */
    type?: VaultItemType;
    label?: string;
    domains?: string[];
    username?: string;
    tags?: string[];
    envVar?: string;
    exclusive?: boolean;
    /** The owning project; `null` hands it to the organization; omitted keeps
     *  the stored owner (a new item: the organization). Who may set it is the
     *  gateway's to check (owner-authority.ts). */
    ownerProjectId?: string | null;
    /** A person's own item (`VaultItems.personal`): how it is shared, partial
     *  updates keeping the rest (wiki features/personal-items). */
    sharing?: unknown;
    /** A new item that is a live reference into a password manager of the
     * same owner (password-managers.ts): it holds no secret. Fixed once made. */
    reference?: VaultReference;
    /** A person's sign-in handed over from their browser (a new item only; fixed once made). */
    handover?: SignInHandover;
    policy?: Partial<VaultItemPolicy>;
    secrets?: Partial<Record<VaultFieldName, string>>;
    /** A login's named fields (`NamedField`): a value sets one (made secret unless `secret: false`), `secret` alone
     *  changes how it is typed, `remove` deletes it; any not named stay, except under `replaceSecrets`. */
    named?: Array<{ name: string; value?: string; secret?: boolean; remove?: boolean }>;
    /** The payment card a login signs in with (`VaultItem.card`); null unlinks it. Who may link one is the gateway's to check. */
    card?: string | null;
    /** Internal connector snapshot: remove fields absent from the source. */
    replaceSecrets?: boolean;
    provenance?: { source: string; taskId?: string; externalId?: string; passNotesVersion?: number; connectorFormatVersion?: number; syncedAt?: number; sourceRevision?: string };
  }): Promise<VaultItem> {
    // A person's item reached through an organization (a task rotating a secret
    // it uses): only its secrets change, in its owner's own vault.
    if (!this.person && args.id && !(await this.index()).some((item) => item.id === args.id)) {
      const owner = await this.store.kvGet(kvPersonalOwner(args.id));
      if (owner) return VaultItems.personal(this.store, this.broker, owner, this.home)
        .save({ id: args.id, ...(args.type ? { type: args.type } : {}), ...(args.secrets ? { secrets: args.secrets } : {}),
          ...(args.named ? { named: args.named.filter((field) => field.value !== undefined).map(({ name, value }) => ({ name, value })) } : {}) });
    }
    // A reference is checked against its manager before anything is written:
    // the manager must be the item's owner's and supply what the type needs.
    const described = args.reference && !args.id ? await this.describeReference(args.reference, args.type, args.ownerProjectId) : undefined;
    // Chosen once: a re-run transaction must write the same handles, not orphan the first attempt's.
    const freshId = newId('vi');
    const saved = await this.store.transaction(async () => {
    if (args.type !== undefined && !Object.hasOwn(ITEM_FIELDS, args.type))
      throw new ValidationError(`unknown vault item type "${args.type}" (one of ${Object.keys(ITEM_FIELDS).join(', ')})`);
    await this.lockVault();
    const prior = args.id ? (await this.get(args.id)) : undefined;
    if (args.id && !prior) throw new NotFoundError(`no vault item ${args.id}`);
    if (prior && args.type !== undefined && prior.type !== args.type)
      throw new ConflictError(`vault item ${prior.id} is a ${prior.type}, not a ${args.type}: an item's type cannot change. Omit type to update it, or save a new ${args.type} item`);
    if (prior && args.reference && (args.reference.managerId !== prior.reference?.managerId || args.reference.ref.trim() !== prior.reference?.ref))
      throw new ConflictError(`“${prior.label}”’s reference cannot change: delete it and add the new one`);
    const reference = prior ? prior.reference : described?.reference;
    if (reference && (Object.values(args.secrets ?? {}).some((value) => value?.trim()) || args.named?.some((field) => field.value?.trim())))
      throw new ValidationError(`“${args.label?.trim() || prior?.label || described?.title}” is read live from its password manager and holds no secret: change it there`);
    const type = args.type ?? prior?.type ?? described?.type;
    if (!type) throw new ValidationError(`a new vault item needs a type (one of ${Object.keys(ITEM_FIELDS).join(', ')})`);
    const label = args.label?.trim() || prior?.label || described?.title;
    if (!label) throw new ValidationError('a vault item needs a label');
    if (!prior && (await this.index()).length >= 1000) throw new ConflictError(`${this.person ? 'personal' : 'organization'} vault item quota reached (1000)`);
    if (this.person && args.ownerProjectId) throw new ValidationError('a personal item belongs to its person, not a project');
    if (Buffer.byteLength(JSON.stringify(args), 'utf8') > 65_536) throw new ValidationError('vault item exceeds size limit (64 KiB)');
    if (type === 'note' && !args.replaceSecrets && args.secrets?.note !== undefined && !args.secrets.note.trim())
      throw new ValidationError('a standalone note cannot be empty');
    const handover = prior ? prior.handover : args.handover;
    if (handover && (!this.person || type !== 'session')) throw new ValidationError('a handed-over sign-in is a person’s own saved session');
    if (type === 'session') {
      if (args.secrets?.session?.trim()) {
        // A sealed sign-in is ciphertext only its task's computer opens: tavya checks its shape, never its content.
        try { if (handover?.sealed) { if (!isEnvelope(JSON.parse(args.secrets.session))) throw new Error('not a sealed sign-in'); } else parseSavedSession(args.secrets.session); }
        catch (e) { throw new ValidationError(e instanceof Error ? e.message : String(e)); }
      }
      const domains = args.domains ?? prior?.domains ?? [];
      if (!domains.length) throw new ValidationError('a saved session needs the site\'s domain');
      for (const domain of domains) { const error = sessionDomainError(domain); if (error) throw new ValidationError(error); }
    }
    // A login is typed on its sites: never on one many people's sites share (github.io), wiki
    // features/browser-secret-redaction § Shared domains. Refused as typed; dropped from what another manager
    // supplies (its sync must go on: the item then has no site to be typed on); one stored before is kept unchanged
    // (a fill refuses it, saying how to fix it).
    let domains = args.domains !== undefined ? siteList(args.domains, prior?.domains, args.provenance?.externalId !== undefined)
      : prior?.domains ?? described?.websites?.filter((site) => !sharedDomainError(site));
    // An item a password manager keeps: a sync brings the store's sites, and those added in tavya stay beside them; an
    // edit here names all of them, and those the store does not list are the ones added here (wiki
    // features/login-sites § Synced items).
    const mirrored = (prior?.provenance.source ?? args.provenance?.source ?? '').startsWith('connector:');
    let addedDomains = prior?.addedDomains;
    if (mirrored && args.domains !== undefined) {
      const key = (domain: string) => domain.trim().toLowerCase();
      if (args.provenance?.syncedAt !== undefined) {
        const stored = new Set((domains ?? []).map(key));
        addedDomains = (prior?.addedDomains ?? []).filter((domain) => !stored.has(key(domain)));
        domains = [...(domains ?? []), ...addedDomains];
      } else {
        const added = new Set((prior?.addedDomains ?? []).map(key));
        const stored = new Set((prior?.domains ?? []).map(key).filter((domain) => !added.has(domain)));
        addedDomains = (domains ?? []).filter((domain) => !stored.has(key(domain)));
      }
    }
    // Every granted turn exports it, so a bad name would fail them all. A stored
    // legacy name may be re-sent unchanged (envFor skips it) so other edits work.
    const envVar = args.envVar !== undefined ? args.envVar.trim() : prior?.envVar ?? described?.envVar;
    if (envVar && envVar !== prior?.envVar && !isEnvName(envVar))
      throw new ValidationError('The env var name may contain only letters, digits and _, and cannot start with a digit (e.g. DEPLOY_KEY)');
    const id = prior?.id ?? freshId;
    const fields = new Set<VaultFieldName>(prior?.fields ?? described?.fields ?? []);
    if (args.replaceSecrets && !reference) for (const field of fields) {
      if (args.secrets?.[field] === undefined || (field !== 'note' && !args.secrets[field]?.trim())) {
        (await this.requireBroker().deleteHandle(itemHandle(id, field)));
        fields.delete(field);
      }
    }
    for (const field of reference ? [] : ITEM_FIELDS[type]) {
      const value = args.secrets?.[field];
      // Pass notes are a complete snapshot, including an empty replacement.
      if (field === 'note' && value !== undefined) {
        (await this.requireBroker().registerHandle(itemHandle(id, field), value, this.secretScope));
        fields.add(field);
        continue;
      }
      if (value?.trim()) {
        (await this.requireBroker().registerHandle(itemHandle(id, field), value, this.secretScope));
        fields.add(field);
      }
    }
    const named = this.saveNamed(id, type, prior, args.named, !!args.replaceSecrets && !reference);
    for (const write of named.writes) (await this.requireBroker().registerHandle(itemHandle(id, namedKey(write.name)), write.value, this.secretScope));
    for (const gone of named.removed) (await this.requireBroker().deleteHandle(itemHandle(id, namedKey(gone))));
    if (args.card !== undefined && args.card !== null && type !== 'login') throw new ValidationError('only a login signs in with a card');
    const card = args.card === null ? undefined : args.card?.trim() || prior?.card;
    const list = (v?: string[]) => v?.map((s) => s.trim()).filter(Boolean);
    const username = args.username !== undefined ? args.username.trim() : prior?.username ?? described?.username;
    const tags = args.tags !== undefined ? list(args.tags) : prior?.tags;
    const ownerProjectId = args.ownerProjectId === null ? undefined : args.ownerProjectId?.trim() || prior?.ownerProjectId;
    const sharing = this.person ? normalizeSharing(args.sharing, prior?.sharing ?? DEFAULT_SHARING) : undefined;
    const item: VaultItem = {
      id,
      type,
      label,
      ...(ownerProjectId && !this.person ? { ownerProjectId } : {}),
      ...(this.person ? { ownerUserId: this.person, sharing } : {}),
      ...(domains?.length ? { domains } : {}),
      ...(domains?.length && addedDomains?.length ? { addedDomains } : {}),
      ...(username ? { username } : {}),
      ...(tags?.length ? { tags } : {}),
      ...(envVar ? { envVar } : {}),
      ...(type === 'session' && (args.exclusive ?? prior?.exclusive) ? { exclusive: true } : {}),
      ...(reference ? { reference } : {}),
      ...(handover ? { handover } : {}),
      fields: [...fields],
      ...(named.fields.length ? { named: named.fields } : {}),
      ...(card ? { card } : {}),
      policy: {
        // A person's own tasks always use it (they put it there for agents); its reveal is theirs to set.
        use: this.person ? 'auto' : args.policy?.use ?? prior?.policy.use ?? 'auto',
        reveal: args.policy?.reveal ?? prior?.policy.reveal ?? 'ask',
      },
      // Preserve origin identity; only import format and mirror clock change on sync.
      provenance: prior
        ? { ...prior.provenance, ...(args.provenance?.syncedAt !== undefined ? { sourceRevision: args.provenance.sourceRevision } : {}), ...(args.provenance?.connectorFormatVersion ? {connectorFormatVersion:args.provenance.connectorFormatVersion} : {}), ...(args.provenance?.passNotesVersion ? { passNotesVersion: args.provenance.passNotesVersion } : {}), ...(args.provenance?.syncedAt ? { syncedAt: args.provenance.syncedAt } : {}) }
        : { source: reference ? 'password-manager' : args.provenance?.source ?? 'manual', ...(args.provenance?.sourceRevision !== undefined ? { sourceRevision: args.provenance.sourceRevision } : {}), ...(args.provenance?.taskId ? { taskId: args.provenance.taskId } : {}), ...(args.provenance?.externalId ? { externalId: args.provenance.externalId } : {}), ...(args.provenance?.connectorFormatVersion ? {connectorFormatVersion:args.provenance.connectorFormatVersion} : {}), ...(args.provenance?.passNotesVersion ? { passNotesVersion: args.provenance.passNotesVersion } : {}), ...(args.provenance?.syncedAt ? { syncedAt: args.provenance.syncedAt } : {}), at: Date.now() },
      useCount: prior?.useCount ?? 0,
      frecencyScore: prior?.frecencyScore ?? 0,
      frecencyUpdatedAt: prior?.frecencyUpdatedAt ?? Date.now(),
      ...(prior?.lastUsedAt !== undefined ? { lastUsedAt: prior.lastUsedAt } : {}),
      // Also serves as an optimistic revision for in-flight connector pulls.
      updatedAt: Math.max(Date.now(), (prior?.updatedAt ?? 0) + 1),
    };
    (await this.store.kvSet(this.itemsKey, JSON.stringify([...(await this.index()).filter((i) => i.id !== id), item])));
    if (this.person && !prior) (await this.store.kvSet(kvPersonalOwner(id), this.person));
    // Key material may have changed — drop any materialized copies.
    fs.rmSync(this.keyDir(id), { recursive: true, force: true });
    return item;

    });
    return saved;
  }

  /**
   * The named fields a save leaves (`save`'s `named`): which values to write and which to delete. A connector's
   * snapshot (`replace`) lists all of them, so any it does not give a value is deleted; a person's or an agent's
   * save changes only those it names.
   */
  private saveNamed(id: string, type: VaultItemType, prior: VaultItem | undefined,
    given: Array<{ name: string; value?: string; secret?: boolean; remove?: boolean }> | undefined, replace: boolean):
    { fields: NamedField[]; writes: Array<{ name: string; value: string }>; removed: string[] } {
    const fields = new Map((prior?.named ?? []).map((field) => [field.name.toLowerCase(), { ...field }]));
    const writes: Array<{ name: string; value: string }> = [];
    const removed: string[] = [];
    const list = Array.isArray(given) ? given : [];
    if (given !== undefined && !Array.isArray(given)) throw new ValidationError('named must be a list of {name, value?, secret?, remove?}');
    if (list.some((field) => !field.remove) && type !== 'login') throw new ValidationError('only a login holds named fields (a PIN, a memorable word…)');
    const seen = new Set<string>();
    for (const field of list) {
      if (!field || typeof field.name !== 'string') throw new ValidationError('each named field needs a name');
      const error = namedFieldError(field.name);
      if (error) throw new ValidationError(error);
      const key = field.name.trim().toLowerCase();
      if (seen.has(key)) throw new ValidationError(`the field "${field.name.trim()}" is named twice`);
      seen.add(key);
      if (field.value !== undefined && typeof field.value !== 'string') throw new ValidationError(`the value of "${field.name.trim()}" must be text`);
      if (field.secret !== undefined && typeof field.secret !== 'boolean') throw new ValidationError(`"secret" of "${field.name.trim()}" is true or false`);
    }
    const valued = (field: { value?: string }) => typeof field.value === 'string' && field.value.trim() !== '';
    if (replace) for (const key of fields.keys()) {
      if (list.some((field) => field.name.trim().toLowerCase() === key && valued(field) && !field.remove)) continue;
      removed.push(fields.get(key)!.name);
      fields.delete(key);
    }
    for (const field of list) {
      const key = field.name.trim().toLowerCase();
      const before = fields.get(key);
      if (field.remove) { if (before) { removed.push(before.name); fields.delete(key); } continue; }
      if (valued(field)) {
        writes.push({ name: field.name.trim(), value: field.value! });
        // A connector's snapshot says how its store types it; a person's edit keeps what they chose before unless they say.
        fields.set(key, { name: field.name.trim(), secret: field.secret ?? (replace ? true : before?.secret ?? true) });
      } else if (before && field.secret !== undefined) fields.set(key, { ...before, secret: field.secret });
    }
    if (fields.size > MAX_NAMED_FIELDS) throw new ValidationError(`an item holds at most ${MAX_NAMED_FIELDS} named fields`);
    void id;
    return { fields: [...fields.values()], writes, removed };
  }

  /** Bind an item to a connector's external id (write-back round-trips, §9).
   *  The two-argument form preserves legacy callers/data; new write-back code
   *  supplies `connector` so multiple enabled stores retain distinct bindings.
   *  Provenance is otherwise birth-data and never mutated by `save`. */
  setExternalId(id: string, externalId: string): Promise<VaultItem>;
  setExternalId(id: string, connector: string, externalId: string): Promise<VaultItem>;
  async setExternalId(id: string, connectorOrExternalId: string, boundExternalId?: string): Promise<VaultItem> {
    return this.store.transaction(async () => {
    await this.lockVault();
    const all = (await this.index());
    const item = all.find((i) => i.id === id);
    if (!item) throw new Error(`no vault item ${id}`);
    const connector = boundExternalId === undefined ? undefined : connectorOrExternalId;
    const externalId = boundExternalId ?? connectorOrExternalId;
    item.provenance = {
      ...item.provenance,
      // Keep the first legacy value stable for old readers. The connector map
      // is authoritative for agent-created items written to multiple stores.
      externalId: item.provenance.externalId ?? externalId,
      ...(connector
        ? { externalIds: { ...item.provenance.externalIds, [connector]: externalId } }
        : {}),
    };
    item.updatedAt = Math.max(Date.now(), item.updatedAt + 1);
    (await this.store.kvSet(this.itemsKey, JSON.stringify(all)));
    return item;

    });
  }

  /** Replace a person's item's sharing (their own vault, or a decision on it
   * from an organization's: "always for this person"). */
  async setSharing(id: string, sharing: PersonalSharing): Promise<VaultItem> {
    const owner = this.person ?? (await this.store.kvGet(kvPersonalOwner(id)));
    if (!owner) throw new NotFoundError(`no personal vault item ${id}`);
    const home = this.person ? this : VaultItems.personal(this.store, this.broker, owner, this.home);
    return this.store.transaction(async () => {
      await home.lockVault();
      const all = (await home.index());
      const item = all.find((i) => i.id === id);
      if (!item) throw new NotFoundError(`no personal vault item ${id}`);
      item.sharing = normalizeSharing(sharing);
      item.updatedAt = Math.max(Date.now(), item.updatedAt + 1);
      (await this.store.kvSet(home.itemsKey, JSON.stringify(all)));
      return item;
    });
  }

  /**
   * Add one site to an item's sites, for good (an approved site request: wiki features/login-sites § Synced items): in
   * its own vault (a person's item, in theirs), and, for an item a password manager keeps, among the sites added in
   * tavya, so its next sync keeps it. A site it covers already changes nothing.
   */
  async addSite(id: string, site: string, by: string): Promise<VaultItem> {
    const owner = this.person ? undefined : (await this.index()).some((item) => item.id === id) ? undefined : await this.store.kvGet(kvPersonalOwner(id));
    const home = owner ? VaultItems.personal(this.store, this.broker, owner, this.home) : this;
    const host = siteHost(site);
    const shared = sharedDomainError(host);
    if (!host || shared) throw new ValidationError(shared ?? `“${site}” is not a site`);
    const added = await this.store.transaction(async () => {
      await home.lockVault();
      const all = await home.index();
      const item = all.find((entry) => entry.id === id);
      if (!item) throw new NotFoundError(`no vault item ${id}`);
      if ((item.domains ?? []).some((domain) => siteMatches(host, domain))) return { item, changed: false };
      item.domains = [...(item.domains ?? []), host];
      if (item.provenance.source.startsWith('connector:')) item.addedDomains = [...(item.addedDomains ?? []), host];
      item.updatedAt = Math.max(Date.now(), item.updatedAt + 1);
      (await this.store.kvSet(home.itemsKey, JSON.stringify(all)));
      return { item, changed: true };
    });
    if (added.changed) (await this.store.appendAudit({ principalId: by, action: 'vault.site.added', detail: { itemId: id, site: host } }));
    return added.item;
  }

  async setPolicy(id: string, patch: Partial<VaultItemPolicy>): Promise<VaultItem> {
    return this.store.transaction(async () => {
    await this.lockVault();
    const all = (await this.index());
    const item = all.find((i) => i.id === id);
    if (!item) throw new Error(`no vault item ${id}`);
    item.policy = { ...item.policy, ...patch };
    item.updatedAt = Math.max(Date.now(), item.updatedAt + 1);
    (await this.store.kvSet(this.itemsKey, JSON.stringify(all)));
    return item;

    });
  }

  async delete(id: string) {
    return this.store.transaction(async () => {
    await this.lockVault();
    const item = (await this.get(id));
    if (this.person) (await this.store.kvDelete?.(kvPersonalOwner(id)));
    else (await deleteItemConnectorWrites(this.store, this.broker, this.organizationId, id));
    for (const field of item?.reference ? [] : item?.fields ?? []) (await this.broker?.deleteHandle(itemHandle(id, field)));
    for (const field of item?.reference ? [] : item?.named ?? []) (await this.broker?.deleteHandle(itemHandle(id, namedKey(field.name))));
    fs.rmSync(this.keyDir(id), { recursive: true, force: true });
    (await this.store.kvSet(this.itemsKey, JSON.stringify((await this.index()).filter((i) => i.id !== id))));
    (await this.store.kvDelete?.(this.usagePrefix + id));

    });
  }

  // ── grants: task extensions + one-shot passes (human-resolved escalations) ──

  /** Caps a human granted this task after creation (§7 approve-for-task),
   *  merged into the workflow grant at every subsequent token mint. */
  async extensions(taskId: string): Promise<{ cap: Capability; grantedBy: string; at: number }[]> {
    const raw = (await this.store.kvGet(kvGrant(taskId)));
    if (!raw) return [];
    try {
      return JSON.parse(raw);
    } catch {
      return [];
    }
  }

  /** The credentials approved for this task, as they hold now: each while whoever approved it could still approve
   * it (approvals.ts). Concurrent reads share one; a finished one is never kept (an approval ends at the next check). */
  async extensionCaps(taskId: string): Promise<Capability[]> {
    const pending = this.liveExtensions.get(taskId);
    if (pending) return pending;
    const reading = (async () => {
      const projectId = (await this.store.taskAttribution?.(taskId))?.projectId;
      const kept: Capability[] = [];
      for (const extension of await this.extensions(taskId))
        if (await this.approvalStands(extension.cap, extension.grantedBy, taskId, projectId)) kept.push(extension.cap);
      return kept;
    })().finally(() => { if (this.liveExtensions.get(taskId) === reading) this.liveExtensions.delete(taskId); });
    this.liveExtensions.set(taskId, reading);
    return reading;
  }
  private liveExtensions = new Map<string, Promise<Capability[]>>();

  private async extend(taskId: string, cap: Capability, grantedBy: string) {
    return this.store.transaction(async () => {
    await this.store.lock?.(`kv:${kvGrant(taskId)}`);
    const cur = (await this.extensions(taskId));
    if (!cur.some((e) => e.cap === cap)) {
      (await this.store.kvSet(kvGrant(taskId), JSON.stringify([...cur, { cap, grantedBy, at: Date.now() }])));
      this.liveExtensions.delete(taskId);
    }

    });
  }

  /** Take back an item a task was allowed to use "for this task" (an automatic
   *  approval revoked: wiki features/task-authorizer). Its next use asks again. */
  async revokeExtension(taskId: string, cap: Capability, by: string): Promise<boolean> {
    return this.store.transaction(async () => {
      await this.store.lock?.(`kv:${kvGrant(taskId)}`);
      const cur = (await this.extensions(taskId));
      const next = cur.filter((e) => e.cap !== cap);
      if (next.length === cur.length) return false;
      (await this.store.kvSet(kvGrant(taskId), JSON.stringify(next)));
      (await this.store.appendAudit({ principalId: by, action: 'vault.grant-revoked', detail: { taskId, cap } }));
      return true;
    });
  }

  private async passes(taskId: string): Promise<Pass[]> {
    const raw = (await this.store.kvGet(kvPasses(taskId)));
    if (!raw) return [];
    try {
      return JSON.parse(raw);
    } catch {
      return [];
    }
  }

  private async addPass(taskId: string, pass: Pass) {
    return this.store.transaction(async () => {
    await this.store.lock?.(`kv:${kvPasses(taskId)}`);
    (await this.store.kvSet(kvPasses(taskId), JSON.stringify([...(await this.passes(taskId)), pass])));

    });
  }

  private async takePass(taskId: string, itemId: string, mode: AccessMode, consume: boolean): Promise<boolean> {
    return this.store.transaction(async () => {
    // A one-shot pass is taken once.
    await this.store.lock?.(`kv:${kvPasses(taskId)}`);
    const all = (await this.passes(taskId));
    // A reveal pass also covers non-revealing use of the same item. A turn's
    // pass is not one use but one turn (`turnPass`).
    const idx = all.findIndex((p) => !p.turn && p.itemId === itemId && (p.mode === mode || p.mode === 'reveal'));
    if (idx < 0) return false;
    if (consume) {
      all.splice(idx, 1);
      (await this.store.kvSet(kvPasses(taskId), JSON.stringify(all)));
    }
    return true;

    });
  }

  /** Whether this agent's pass is its own: one recorded without an agent answers any. */
  private ownPass(pass: Pass): boolean {
    return !pass.participant || !this.participant || pass.participant === this.participant;
  }

  /**
   * A once-approval of an item delivered at turn start, as turn `turn` of this
   * agent sees it. Unbound, it is the next turn's; `claim` binds it to `turn`
   * (a turn starting, or a use in it). Bound to `turn`, it covers this turn,
   * also a retry of it. Bound to another turn, it is spent: dropped, and none.
   * Without a turn (a caller that is no turn) nothing is bound or dropped.
   */
  private async turnPass(taskId: string, itemId: string, turn: string | undefined, claim: boolean): Promise<TurnPassState | undefined> {
    return this.store.transaction(async () => {
      await this.store.lock?.(`kv:${kvPasses(taskId)}`);
      const all = await this.passes(taskId);
      const index = all.findIndex((p) => p.turn && p.itemId === itemId && this.ownPass(p));
      const pass = all[index];
      if (!pass) return undefined;
      if (pass.boundTo) {
        if (pass.boundTo === turn) return 'this_turn';
        if (!turn) return undefined;
        all.splice(index, 1);
        await this.store.kvSet(kvPasses(taskId), JSON.stringify(all));
        await this.store.appendAudit({ principalId: `task:${taskId}`, action: 'vault.pass.spent', detail: { itemId, turn: pass.boundTo } });
        return undefined;
      }
      if (!claim || !turn) return 'next_turn';
      pass.boundTo = turn;
      await this.store.kvSet(kvPasses(taskId), JSON.stringify(all));
      return 'this_turn';
    });
  }

  /**
   * This agent's approvals waiting to be used, as `list_credentials` shows them:
   * a one-use pass (`now`), and a one-turn pass for this turn or the next.
   */
  async pendingPasses(taskId: string, turn?: string): Promise<Array<{ itemId: string; mode: AccessMode; available: 'now' | TurnPassState }>> {
    const pending: Array<{ itemId: string; mode: AccessMode; available: 'now' | TurnPassState }> = [];
    for (const pass of await this.passes(taskId)) {
      if (!this.ownPass(pass)) continue;
      if (!pass.turn) { pending.push({ itemId: pass.itemId, mode: pass.mode, available: 'now' }); continue; }
      // Bound to a turn this caller is not: spent, or another caller's to say.
      if (pass.boundTo && pass.boundTo !== turn) continue;
      pending.push({ itemId: pass.itemId, mode: pass.mode, available: pass.boundTo ? 'this_turn' : 'next_turn' });
    }
    return pending;
  }

  /** Whether the turn `turn` of this agent was given `item` when it started. */
  private async deliveredIn(taskId: string, turn: string, itemId: string): Promise<boolean> {
    const delivered = (await this.delivered(taskId))[this.participant ?? MAIN_AGENT];
    return delivered?.turn === turn && delivered.items.includes(itemId);
  }

  private async delivered(taskId: string): Promise<Delivered> {
    const raw = await this.store.kvGet(kvDelivered(taskId));
    try { return raw ? JSON.parse(raw) as Delivered : {}; } catch { return {}; }
  }

  /** Sparse task-local policy overrides. Invalid persisted values are ignored so
   * a damaged/migrated KV entry cannot accidentally weaken a credential policy. */
  async taskPolicies(taskId: string): Promise<VaultTaskPolicyOverrides> {
    const raw = (await this.store.kvGet(kvTaskPolicies(taskId)));
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const out: VaultTaskPolicyOverrides = {};
      for (const [itemId, value] of Object.entries(parsed ?? {})) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        const policy = value as Partial<VaultItemPolicy>;
        const clean: Partial<VaultItemPolicy> = {};
        if (policy.use === 'auto' || policy.use === 'ask') clean.use = policy.use;
        if (policy.reveal === 'auto' || policy.reveal === 'ask' || policy.reveal === 'never') clean.reveal = policy.reveal;
        if (Object.keys(clean).length) out[itemId] = clean;
      }
      return out;
    } catch {
      return {};
    }
  }

  async setTaskPolicies(taskId: string, policies: VaultTaskPolicyOverrides): Promise<VaultTaskPolicyOverrides> {
    const clean: VaultTaskPolicyOverrides = {};
    for (const [itemId, policy] of Object.entries(policies ?? {})) {
      const next: Partial<VaultItemPolicy> = {};
      if (policy?.use === 'auto' || policy?.use === 'ask') next.use = policy.use;
      if (policy?.reveal === 'auto' || policy?.reveal === 'ask' || policy?.reveal === 'never') next.reveal = policy.reveal;
      if (Object.keys(next).length) clean[itemId] = next;
    }
    (await this.store.kvSet(kvTaskPolicies(taskId), JSON.stringify(clean)));
    return clean;
  }

  async effectivePolicy(taskId: string | undefined, item: VaultItem): Promise<VaultItemPolicy> {
    if (item.ownerUserId) return this.personalPolicy(taskId, item);
    // The full store also reads tasks: an agent's own overrides live in its
    // `params._agentAuthorization` entry.
    const tasks = this.store as { getTask?(id: string): Promise<{ params?: Record<string, unknown> } | undefined> };
    const agent = taskId && this.participant && tasks.getTask
      ? participantAuthorization((await tasks.getTask(taskId))?.params, this.participant) : undefined;
    const override = agent ? agent.credentialPolicies?.[item.id]
      : taskId ? (await this.taskPolicies(taskId))[item.id] : undefined;
    if (override || agent || !taskId || !tasks.getTask) return { ...item.policy, ...override };
    // A sub-task uses its parent's overrides (delegation.ts), the nearest one's first.
    for (const ancestor of await delegatingAncestors(tasks as { getTask(id: string): Promise<TaskRecord | undefined> }, taskId)) {
      const inherited = (await this.taskPolicies(ancestor.id))[item.id];
      if (inherited) return { ...item.policy, ...inherited };
    }
    return { ...item.policy };
  }

  // ── access decision (§5/§7): capability coverage, then item policy ──

  /** The grants for the items `taskId` created: it holds them (see covered), so
   * it may pass them on to a task it creates. A person's per-task approval
   * (an extension) is not included — it was given for that task alone. */
  async createdCaps(taskId: string): Promise<Capability[]> {
    return (await this.list()).filter((item) => item.provenance.taskId === taskId)
      .map((item) => `use-credential:item:${item.id}`);
  }

  /** A person's item as `taskId` meets it: the owner's own tasks use it as
   * `sharing.ownTasks` says and reveal it as its policy does; everyone else's
   * ask, unless "always for this person". A task's own overrides only tighten. */
  private async personalPolicy(taskId: string | undefined, item: VaultItem): Promise<VaultItemPolicy> {
    const sharing = normalizeSharing(item.sharing);
    const person = await this.taskPerson(taskId);
    const own = !!person && person === item.ownerUserId;
    const override = taskId ? (await this.taskPolicies(taskId))[item.id] : undefined;
    const use: VaultItemPolicy['use'] = sharingAllows(sharing, item.ownerUserId!, person, 'use') && override?.use !== 'ask' ? 'auto' : 'ask';
    const stored = item.policy.reveal;
    const tightened = override?.reveal && REVEAL_RANK[override.reveal] > REVEAL_RANK[stored] ? override.reveal : stored;
    const reveal: VaultItemPolicy['reveal'] = tightened === 'never' ? 'never'
      : (own && tightened === 'auto') || sharingAllows(sharing, item.ownerUserId!, person, 'reveal') ? 'auto' : 'ask';
    return { use, reveal };
  }

  /**
   * A person's item put into `taskId`'s environment: in its owner's "What agents did as you", once per task (every turn
   * of it gets the item; the first is what they need to see). Never fails the turn.
   */
  private async noteStandingUse(taskId: string, item: VaultItem): Promise<void> {
    const store = this.store as Partial<Store>;
    if (typeof store.appendAgentActions !== 'function') return;
    try {
      const { recordOnce } = await import('../platform/agent-actions.js');
      await recordOnce(this.store as unknown as Store, kvUsedLogged(taskId, item.id), { personId: item.ownerUserId!, taskId,
        organizationId: this.organizationId, surface: 'vault', place: item.id, what: `Used “${item.label}”`, via: 'lent' });
    } catch (error) {
      console.warn('[vault] logging an item put into a task’s environment failed:', error instanceof Error ? error.message : String(error));
    }
  }

  /** Decide one access to a person's item (wiki features/personal-items):
   * only tasks of organizations its owner is a member of, acting for the owner
   * or (when shown) anyone; organization grants never cover it — only the
   * owner's sharing, and their (or their Authorizer's) answers. */
  private async personalAccess(taskId: string | undefined, item: VaultItem, mode: AccessMode,
    opts: { consume?: boolean; ambient?: boolean; turn?: string }): Promise<{ status: AccessStatus; reason?: string }> {
    const owner = await this.personName(`user:${item.ownerUserId}`);
    if (!taskId || this.person) return { status: 'denied', reason: `"${item.label}" is ${owner}'s: only tasks use it` };
    if (!(await this.reaches(item, taskId))) return { status: 'denied', reason: `"${item.label}" is ${owner}'s personal item; this task cannot use it` };
    const policy = await this.personalPolicy(taskId, item);
    if (mode === 'reveal' && policy.reveal === 'never') return { status: 'denied', reason: `"${item.label}" is never revealed in plaintext (${owner}'s policy)` };
    if (!opts.ambient && (await this.takePass(taskId, item.id, mode, opts.consume ?? false))) return { status: 'granted' };
    if (!opts.ambient && (await this.turnPassUse(taskId, item.id, mode, opts))) return { status: 'granted' };
    if ((mode === 'reveal' ? policy.reveal : policy.use) === 'auto') return { status: 'granted' };
    if ((await this.taskApproval(taskId, item, mode)).holds) return { status: 'granted' };
    return { status: 'needs_approval', reason: `"${item.label}" is ${owner}'s: ${owner} decides whether this task may ${mode === 'reveal' ? 'see' : 'use'} it` };
  }

  /** A use within a turn (a fill) under a one-turn pass: the pass's turn, or —
   *  the actual use (`consume`) of an unbound one — the turn it then binds, so
   *  no later turn has it. A peek says whether a use would be granted and binds
   *  nothing. Reveal is never a turn's: it asks its own once. */
  private async turnPassUse(taskId: string, itemId: string, mode: AccessMode, opts: { consume?: boolean; turn?: string }): Promise<boolean> {
    if (mode !== 'use' || !opts.turn) return false;
    const state = await this.turnPass(taskId, itemId, opts.turn, opts.consume ?? false);
    return state === 'this_turn' || (state === 'next_turn' && !opts.consume);
  }

  async covered(caps: Capability[], taskId: string | undefined, item: VaultItem): Promise<boolean> {
    // A person's item: covered when it would be used without asking.
    if (item.ownerUserId) return (await this.personalAccess(taskId, item, 'use', { ambient: true })).status === 'granted';
    // A project's own item is its tasks' only, whatever a grant says.
    if (!(await this.reaches(item, taskId))) return false;
    // A task owns credentials it creates. This is deliberately only grant
    // coverage: the item's use/reveal policy still applies, so a same-task
    // credential with reveal=ask remains approval-gated for plaintext access.
    if (taskId && item.provenance.taskId === taskId) return true;
    const all = taskId ? [...caps, ...(await this.extensionCaps(taskId))] : caps;
    return itemCaps(item).some((c) => allows(all, c));
  }

  /**
   * Decide one access. A one-shot pass (a human approved exactly this) grants
   * regardless of coverage/policy and is consumed when `consume` is set — set
   * it on the actual use, not on peeks.
   *
   * `ambient` opts OUT of the pass entirely, for standing spawn-time injection
   * (`envFor`). A one-shot pass answers one request; it is not consumed by an
   * ambient injection and must not authorize one, or a `once` approval would
   * silently become permanent — `envFor` runs every turn, so the un-consumed pass
   * re-granted the secret into the agent's environment for the task's whole life.
   * `resolve`'s `task` action is the one that means "for the rest of this task",
   * and it grants a durable capability extension that `covered()` picks up here.
   */
  async access(
    caps: Capability[], taskId: string | undefined, item: VaultItem, mode: AccessMode,
    opts: { consume?: boolean; ambient?: boolean; turn?: string } = {},
  ): Promise<{ status: AccessStatus; reason?: string }> {
    // `never` is absolute: it is checked before a one-shot pass so an approval
    // that was parked for another reason (a reset report, a mode the human did
    // not look at) can never be spent on plaintext.
    if (item.ownerUserId) return this.personalAccess(taskId, item, mode, opts);
    if (!(await this.reaches(item, taskId))) return { status: 'denied', reason: `"${item.label}" belongs to another project; only its tasks use it` };
    const policyForTask = (await this.effectivePolicy(taskId, item));
    if (mode === 'reveal' && policyForTask.reveal === 'never') return { status: 'denied', reason: `"${item.label}" is never revealed in plaintext (${taskId ? 'task' : 'item'} policy)` };
    if (taskId && !opts.ambient && (await this.takePass(taskId, item.id, mode, opts.consume ?? false))) return { status: 'granted' };
    if (taskId && !opts.ambient && (await this.turnPassUse(taskId, item.id, mode, opts))) return { status: 'granted' };
    if (!(await this.covered(caps, taskId, item))) return { status: 'needs_approval', reason: `this task was not granted "${item.label}"` };
    const policy = mode === 'reveal' ? policyForTask.reveal : policyForTask.use;
    // "Allow for this task" answers this ask, whichever run, turn, agent or
    // machine makes it (indike-org #36: it once left only the one-shot pass).
    if (policy !== 'auto' && !(taskId && (await this.taskApproval(taskId, item, mode)).holds))
      return { status: 'needs_approval', reason: mode === 'reveal' && policyForTask.use === 'auto'
        // Granted, but only to use: say so, not "not granted" (#1194).
        ? `this task may use "${item.label}" without seeing it; seeing its value needs approval (its ${taskId ? 'task' : 'item'} policy: reveal ${policy})`
        : `"${item.label}" requires per-${mode} approval (${taskId ? 'task' : 'item'} policy)` };
    return { status: 'granted' };
  }

  /** The tasks whose approvals answer `taskId`'s asks: itself, then the tasks
   * a sub-task acts for (delegation.ts), nearest first. */
  private async approvingTasks(taskId: string): Promise<string[]> {
    const tasks = this.store as { getTask?(id: string): Promise<TaskRecord | undefined> };
    if (!tasks.getTask) return [taskId];
    return [taskId, ...(await delegatingAncestors(tasks as { getTask(id: string): Promise<TaskRecord | undefined> }, taskId)).map((task) => task.id)];
  }

  /**
   * A person's approval "for this task" (`resolve`'s `task` or `always`) that
   * answers this ask: given to this task or to one a sub-task acts for, for
   * this mode or a reveal. The decided request is its record, so it lasts as
   * long as the task does. It `holds` while the person who gave it could give
   * it again; one that no longer does is `lapsed`.
   */
  private async taskApproval(taskId: string, item: VaultItem, mode: AccessMode):
    Promise<{ holds?: CredentialAccessRequest; lapsed?: CredentialAccessRequest }> {
    const tasks = await this.approvingTasks(taskId);
    const approvals = (await this.requests()).filter((request) => tasks.includes(request.taskId)
      && request.itemId === item.id && forTheTask(request) && modeCovers(request.mode, mode)).reverse();
    for (const approval of approvals) if (await this.approverHolds(approval, item)) return { holds: approval };
    return approvals[0] ? { lapsed: approvals[0] } : {};
  }

  /** Whether the person who decided `request` may still approve `item` (`approvalStands`). */
  private async approverHolds(request: CredentialAccessRequest, item: VaultItem): Promise<boolean> {
    const projectId = (await this.store.taskAttribution?.(request.taskId))?.projectId ?? request.projectId;
    return this.approvalStands(`use-credential:item:${item.id}`, request.resolution?.by ?? '', request.taskId, projectId, item);
  }

  /**
   * Whether a credential approved for a task by `by` still stands: one rule for the vault's "for this task"
   * coverage, `extensionCaps` and (through `approverHoldsNow`) a running turn's token. A person's own item: while
   * its owner, or the Authorizer they chose, could still decide it (`ownerDecided`). Any other: while its approver
   * could still decide it (approvals.ts, connected in production; a closed account never).
   */
  private async approvalStands(capability: Capability, by: string, taskId: string, projectId: string | undefined, known?: VaultItem): Promise<boolean> {
    const itemId = capability.startsWith('use-credential:item:') ? capability.slice('use-credential:item:'.length) : undefined;
    const owner = known?.ownerUserId ?? (itemId ? await this.personalOwner(itemId) : undefined);
    if (owner) return this.ownerDecided(by, owner);
    if (by.startsWith('user:') && await this.store.kvGet(`account-closed:${by.slice('user:'.length)}`)) return false;
    return approvalHolds(this.store, { capability, by, kind: 'credential' },
      { taskId, organizationId: this.organizationId, ...(projectId ? { projectId } : {}) });
  }

  /** Whether `by` may still answer for `owner`'s item here: the owner while a
   * member (and their account open), or the Authorizer they chose for this
   * organization while it is still theirs (wiki features/personal-items). */
  async ownerDecided(by: string, owner: string): Promise<boolean> {
    if (by === `user:${owner}`)
      return !(await this.store.kvGet(`account-closed:${owner}`)) && (await this.member(owner));
    if (by.startsWith('avatar:')) {
      // Judged now, as when it decided: still chosen, still the owner's, still
      // able to decide (no duties, the Reviewer role), Authorizers still enabled,
      // the owner still a member. A store that cannot tell fails closed.
      const store = this.store as unknown as Parameters<typeof personalAvatar>[0];
      if (!store.getAvatar || !store.avatarAvailability || !store.hasOrganizationMembershipAsync) return false;
      return (await personalAvatar(store, owner, this.organizationId))?.id === by.slice('avatar:'.length);
    }
    return false;
  }

  /** Why this task is asked again for `item` although a person decided an
   * earlier request of it: said on the new request. */
  private async whyAskedAgain(taskId: string, item: VaultItem, mode: AccessMode): Promise<string | undefined> {
    const approval = await this.taskApproval(taskId, item, mode);
    if (approval.lapsed && !approval.holds)
      return `${await this.personName(approval.lapsed.resolution!.by)} allowed it for this task, but can no longer approve it.`;
    const tasks = await this.approvingTasks(taskId);
    const last = (await this.requests()).filter((request) => tasks.includes(request.taskId)
      && request.itemId === item.id && request.status === 'granted' && (request.kind ?? 'access') === 'access').at(-1);
    if (!last?.resolution) return undefined;
    if (forTheTask(last) && !modeCovers(last.mode, mode))
      return 'The earlier approval let the agent use it without seeing it; this asks to show it the value.';
    if (last.resolution.action === 'once') return `${await this.personName(last.resolution.by)} allowed it once, and that use is spent.`;
    return undefined;
  }

  private async personName(by: string): Promise<string> {
    if (by.startsWith('user:')) return (await this.store.userDisplayName?.(by.slice('user:'.length))) ?? 'Someone';
    if (by.startsWith('avatar:')) return 'An Authorizer';
    if (by.startsWith('task-agent:') || by.startsWith('task:')) return 'A task’s agent';
    return 'Someone';
  }

  // ── references: values read live from a linked password manager ──

  /** What a new reference supplies, checked with its manager, which must be
   * this item's owner's (a person's, the organization's, or that project's). */
  private async describeReference(reference: VaultReference, type: VaultItemType | undefined, ownerProjectId: string | null | undefined) {
    const managers = await import('./password-managers.js');
    if (!reference || typeof reference.managerId !== 'string' || typeof reference.ref !== 'string')
      throw new ValidationError('reference is {managerId, ref}');
    const link = await managers.getManager(this.store, reference.managerId);
    const owner = this.person ? { ownerUserId: this.person } : { ownerProjectId: ownerProjectId?.trim() || undefined };
    if (!link || !managers.managerServes(link, owner, this.organizationId))
      throw new NotFoundError(`no password manager ${reference.managerId} ${this.person ? 'of yours' : owner.ownerProjectId ? 'of this project' : 'of this organization'}`);
    const described = await managers.describeReference(this.requireBroker(), link, reference.ref, type);
    return { ...described, reference: { managerId: link.id, ref: described.ref } };
  }

  /** A reference's value, fetched now, in memory only. Its manager must still
   * be linked and be the item's owner's. */
  private async fetchReference(item: VaultItem, field: VaultFieldName): Promise<string> {
    const managers = await import('./password-managers.js');
    const link = await managers.getManager(this.store, item.reference!.managerId);
    if (!link || !managers.managerServes(link, item, this.organizationId))
      throw new managers.PasswordManagerError(`“${item.label}”’s password manager is no longer linked; its owner can link it again and add the item anew.`, 'missing', 409);
    return managers.readReference(this.requireBroker(), link, item.reference!, field, item.type);
  }

  /** Keep a value a task read from a password manager, encrypted under its
   * item owner's key, until the task ends (`releaseReferenceCopies`), so it is
   * hidden from what the task shows whether or not the manager answers again.
   * A value the manager changed meanwhile gets a copy of its own. */
  private async keepForTask(item: VaultItem, field: VaultFieldName, secret: string, taskId: string): Promise<string> {
    const broker = this.requireBroker();
    const base = referenceCopy(await intentOf(this.store as Parameters<typeof intentOf>[0], taskId), item.id, field);
    const kept = await broker.resolve(base, { caps: [`use-credential:${base}`] }).catch(() => undefined);
    if (kept === secret) return base;
    const handle = kept === undefined ? base : `${base}:${newId('rv')}`;
    // Recorded first: a copy is never left that its task's end would not find.
    await recordSecretRefs(this.store, taskId, [handleRef(handle)]);
    await broker.registerHandle(handle, secret, item.ownerUserId ? userScope(item.ownerUserId) : organizationScope(this.organizationId));
    return handle;
  }

  /** Delete the references into a manager being unlinked: they cannot work without it. */
  async deleteReferencesTo(managerId: string): Promise<number> {
    const items = (await this.index()).filter((item) => item.reference?.managerId === managerId);
    for (const item of items) await this.delete(item.id);
    return items.length;
  }

  /** Resolve a secret field AFTER an access decision granted it. Audited. A
   * reference's is fetched from its password manager now and kept nowhere. */
  async resolveField(item: VaultItem, field: ItemFieldKey, ctx: { taskId?: string; principal?: string; mode: AccessMode }): Promise<string> {
    if (!hasFieldKey(item, field)) throw new Error(`item "${item.label}" has no ${isNamedKey(field) ? `field "${field.slice('named:'.length)}"` : field}`);
    const handle = itemHandle(item.id, field);
    // Resolved (and audited by the broker) once, outside the re-runnable transaction.
    if (item.reference && isNamedKey(field)) throw new Error(`“${item.label}” is read live from its password manager, which supplies no named fields`);
    const secret = item.reference ? await this.fetchReference(item, field as VaultFieldName)
      : await this.requireBroker().resolve(handle, { taskId: ctx.taskId, caps: [`use-credential:${handle}`] });
    // What scrubbing reads back: the item's handle, or the task's own copy of a
    // value fetched from a password manager (which may not answer again).
    const secretRef = item.reference ? (ctx.taskId ? handleRef(await this.keepForTask(item, field as VaultFieldName, secret, ctx.taskId)) : undefined) : handleRef(handle);
    return this.store.transaction(async () => {
    // Read fresh usage: callers may reuse an item across several fields. An item
    // without its own usage key yet reads the index, which also migrates legacy
    // history before this access is audited, so it is counted only once.
    const usageKey = (item.ownerUserId && !this.person ? `vault:personal-usage:${item.ownerUserId}:` : this.usagePrefix) + item.id;
    await this.store.lock?.(`kv:${usageKey}`);
    const stored = (await this.store.kvGet(usageKey));
    const current: ItemUsage | undefined = stored ? JSON.parse(stored) : (await this.list()).find((candidate) => candidate.id === item.id);
    // Whatever the task does with the value from here on is scrubbed from what
    // tavya archives and serves about it (SS-3).
    (await recordSecretRefs(this.store, ctx.taskId, [secretRef]));
    (await this.store.appendAudit({
      principalId: ctx.principal ?? (ctx.taskId ? `task:${ctx.taskId}` : 'system'),
      action: ctx.mode === 'reveal' ? 'vault.revealed' : 'vault.used',
      detail: { itemId: item.id, label: item.label, field, ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
        ...(item.reference ? { managerId: item.reference.managerId } : {}) },
    }));
    // Usage must not move updatedAt, which connector sync uses for edits.
    if (current) {
      const now = Date.now();
      const usage: ItemUsage = {
        useCount: (current.useCount ?? 0) + 1,
        frecencyScore: decayVaultUsage(current.frecencyScore ?? 0, current.frecencyUpdatedAt ?? now, now) + 1,
        frecencyUpdatedAt: now,
        lastUsedAt: now,
      };
      (await this.store.kvSet(usageKey, JSON.stringify(usage)));
    }
    return secret;

    });
  }

  /** The current TOTP code for a login item (never the seed). */
  async totp(item: VaultItem, ctx: { taskId?: string; principal?: string }): Promise<string> {
    return totpCode((await this.resolveField(item, 'totp', { ...ctx, mode: 'use' })));
  }

  // ── spawn-time materialization (§5A) ──

  /**
   * Whether every turn of `taskId` is given `item` when it starts (no "once"
   * needed). Another task's item comes only by a grant naming it, never by
   * broad authority (`use-credential:*`): its envVar and contents are that
   * agent's choice (AU-13). Such an item may be reveal `never`, its file the
   * only way in (#1274), so every grant naming it counts, the task's own and
   * those approved for it.
   */
  private async standingUse(caps: Capability[], taskId: string, item: VaultItem,
    extensions: () => Promise<Capability[]> = () => this.extensionCaps(taskId)): Promise<AccessStatus> {
    const decision = (await this.access(caps, taskId, item, 'use', { ambient: true })).status;
    if (decision !== 'granted' || !item.provenance.taskId || item.provenance.taskId === taskId) return decision;
    const named = `use-credential:item:${item.id}`;
    return caps.includes(named) || (await extensions()).includes(named) ? 'granted' : 'needs_approval';
  }

  /**
   * What `request_credential` says of an item given at turn start (an env bag,
   * an API key under its envVar, an SSH key's file): whether turn `turn` has it
   * in its environment, or only the next turn will. A credential the agent's
   * environment lacks is never just "granted" (#1316). Undefined: no standing
   * grant nor once-approval covers a turn; ask as for any other access.
   */
  private async turnDelivery(caps: Capability[], taskId: string, item: VaultItem, turn: string | undefined):
    Promise<{ available: TurnPassState | 'turn_start'; next: string } | undefined> {
    const where = deliveredWhere(item);
    const once = await this.turnPass(taskId, item.id, turn, false);
    if (once === 'this_turn') return { available: 'this_turn', next: `Allowed once, for this turn only: ${where} is set now; it is gone when this turn ends.` };
    if (once === 'next_turn') return { available: 'next_turn',
      next: `Allowed once, for one turn. It is not in this turn's environment: end this turn now with pause(1); your next turn has ${where}, for that turn only.` };
    if ((await this.standingUse(caps, taskId, item)) !== 'granted') return undefined;
    if (!turn) return { available: 'turn_start', next: `Every turn that starts from now on has ${where}.` };
    if (await this.deliveredIn(taskId, turn, item.id)) return { available: 'this_turn', next: `${where[0]!.toUpperCase()}${where.slice(1)} is set in this turn's environment.` };
    return { available: 'next_turn', next: `Granted after this turn started, so it is not in this turn's environment: end this turn with pause(1); every turn from your next one has ${where}.` };
  }
  /**
   * Env for a task's agent subprocess from its granted `auto` items: `env`
   * items contribute their KEY=VALUE lines, `api-key` items their secret under
   * `envVar`, `ssh-key` items a 0600 key file path under `envVar`. `ask` items
   * and unattached items never inject ambiently. Key files are written to
   * `keys` — the receiving world, or a host directory — for one turn, and
   * `removeTurnKeys` deletes them when it ends (AU-33).
   *
   * `turn` is the starting turn's stable id (the same on a retry of it). With
   * it, an item a person allowed "once" is given to this turn — the first of
   * the asking agent's to start after the approval — and to no later one
   * (`turnPass`); those are listed in `once`. What the turn got is recorded,
   * so `request` can tell an agent whether its environment has an item.
   */
  async envFor(taskId: string, caps: Capability[], keys?: World | string, skipped?: SkippedEnv[],
    opts: { turn?: string; once?: Array<{ label: string; where: string }> } = {}): Promise<Record<string, string>> {
    const env: Record<string, string> = {};
    const delivered: string[] = [];
    // Only items a turn pass names need its locked check.
    const onceItems = new Set((await this.passes(taskId)).filter((pass) => pass.turn).map((pass) => pass.itemId));
    const items = this.reach ? await this.list() : [...(await this.list()), ...(await this.personalReach(taskId))];
    // Grants a person made for this one task ("Approve for this task"): as deliberate as one made with it.
    let extended: Capability[] | undefined;
    for (const item of items) {
      if (!['env', 'api-key', 'ssh-key'].includes(item.type)) continue;
      const standing = await this.standingUse(caps, taskId, item, async () => (extended ??= await this.extensionCaps(taskId)));
      // A person's "once" for this item (it names it too) covers this one turn.
      let once = false;
      if (standing !== 'granted') {
        if (standing === 'denied' || !deliveredAtTurnStart(item) || !onceItems.has(item.id)
          || (await this.turnPass(taskId, item.id, opts.turn, true)) !== 'this_turn') continue;
        once = true;
      }
      // One unusable entry must not block every turn granted to it: it is left
      // out, audited, and reported by the item's label (never its name or value).
      const skip = async (reason: string) => {
        skipped?.push({ source: `vault item "${item.label}"`, reason });
        (await this.store.appendAudit({ principalId: `task:${taskId}`, action: 'vault.inject.failed', detail: { itemId: item.id, error: reason } }));
      };
      try {
        if (item.type !== 'env' && item.envVar && !isEnvName(item.envVar)) { await skip('its env var name is not a valid variable name'); continue; }
        if (item.type === 'env' && item.fields.includes('env')) {
          const lines = (await this.resolveField(item, 'env', { taskId, mode: 'use' })).split('\n');
          for (const [index, line] of lines.entries()) {
            if (!line.trim() || line.trim().startsWith('#')) continue;
            const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
            if (!m) { await skip(`line ${index + 1} is not NAME=value`); continue; }
            const value = m[2]!.replace(/^(["'])(.*)\1$/, '$2');
            if (value.includes('\0')) { await skip(`${m[1]}'s value contains a NUL byte`); continue; }
            env[m[1]!] = value;
          }
        } else if (item.type === 'api-key' && item.envVar && item.fields.includes('secret')) {
          const secret = (await this.resolveField(item, 'secret', { taskId, mode: 'use' }));
          const problem = envEntryProblem(item.envVar, secret);
          if (problem) await skip(problem);
          else env[item.envVar] = secret;
        } else if (item.type === 'ssh-key' && item.envVar && item.fields.includes('privateKey')) {
          env[item.envVar] = (await this.materializeKey(item, { taskId }, keys));
        }
        if (deliveredAtTurnStart(item)) delivered.push(item.id);
        if (once) opts.once?.push({ label: item.label, where: deliveredWhere(item) });
        else if (item.ownerUserId) await this.noteStandingUse(taskId, item);
      } catch (e) {
        // A password manager's failure says what happened (revoked, unreachable); nothing else is told.
        skipped?.push({ source: `vault item "${item.label}"`, reason: (e as { code?: string }).code === 'password_manager' ? (e as Error).message : 'it could not be read' });
        (await this.store.appendAudit({ principalId: `task:${taskId}`, action: 'vault.inject.failed', detail: { itemId: item.id, error: e instanceof Error ? e.message : String(e) } }));
      }
    }
    if (opts.turn) {
      const turn = opts.turn;
      await this.store.transaction(async () => {
        await this.store.lock?.(`kv:${kvDelivered(taskId)}`);
        await this.store.kvSet(kvDelivered(taskId), JSON.stringify({ ...(await this.delivered(taskId)),
          [this.participant ?? MAIN_AGENT]: { turn, items: delivered } }));
      });
    }
    return env;
  }

  // ── access requests (§7 — the request_spend-shaped escalation) ──

  async requests(filter: { taskId?: string; status?: CredentialAccessRequest['status'] } = {}): Promise<CredentialAccessRequest[]> {
    const raw = (await this.store.kvGet(kvRequests(this.organizationId)));
    const all: CredentialAccessRequest[] = raw ? parseIndex(raw, 'The credential request list') : [];
    return all.filter((r) => (!filter.taskId || r.taskId === filter.taskId) && (!filter.status || r.status === filter.status));
  }

  private async saveRequests(all: CredentialAccessRequest[]) {
    (await this.store.kvSet(kvRequests(this.organizationId), JSON.stringify(all)));
  }

  /**
   * An agent asks for access (§7). Outcomes mirror request_spend:
   * granted | needs_approval (request parked for a human) | not_in_vault
   * (no matching item; parked with the domain so the human can add one or say
   * "create it yourself") | denied (hard policy no).
   */
  /** `via`: a sub-task's parent at work, which a new request comes through.
   * `raised`: this call raised the request (an identical pending one is joined). */
  /** `turn`: the asking turn's stable id (its token's `executionId`), so an item
   * given at turn start is said to be in this turn's environment or the next's. */
  async request(args: { taskId: string; projectId?: string; caps: Capability[]; itemId?: string; domain?: string; field?: VaultFieldName; mode?: AccessMode; kind?: 'access' | 'reset' | 'site';
    /** kind `site`: the site to add to the item (`siteToAdd`, src/domain/site-domains.ts). */
    addSite?: string; why?: string; urgency?: Urgency; via?: Via; turn?: string;
    /** What to ask a person for when no item matches (request_credential's `item`). */
    wants?: CredentialWants;
    /** Whom the task's Authorizer field asks for an organization's or project's item
     *  (wiki features/task-authorizer): its audience, how it was routed, and `quiet`
     *  when a person's "Approve all I hold" approves it at once (nobody is told). */
    route?: (item: VaultItem) => Promise<{ audience?: string[]; authorizerRoute?: import('../domain/task-authorizer.js').AuthorizerRoute; quiet?: boolean } | undefined> }): Promise<{ status: AccessStatus | 'not_in_vault'; reason?: string; requestId?: string; itemId?: string; available?: TurnPassState | 'turn_start'; next?: string; raised?: CredentialAccessRequest;
    /** Raised without telling anyone, for a person's "Approve all I hold" to decide now (else `announceRequest`). */
    quiet?: boolean }> {
    const mode: AccessMode = args.mode === 'reveal' ? 'reveal' : 'use';
    const kind = args.kind === 'reset' ? 'reset' : args.kind === 'site' ? 'site' : 'access';
    if (kind === 'site') return this.requestSiteAddition({ ...args, mode });
    const item = args.itemId
      ? (await this.get(args.itemId)) ?? (await this.findByName(args.itemId))
      : args.domain
        ? (await this.inOrderFor((await this.findByDomain(args.domain)).filter((i) => i.type !== 'session'), args.taskId, args.caps))[0]
          ?? (await this.findByDomain(args.domain))[0]
        : undefined;
    if (!item) {
      if (!args.itemId && !args.domain) throw new ValidationError('itemId or domain required');
      const parked = (await this.park({ ...args, mode, kind, itemId: undefined, ...(args.itemId ? { name: args.itemId } : {}),
        ...(args.wants && kind === 'access' ? { wants: args.wants } : {}) }));
      (await this.store.appendAudit({ principalId: `task:${args.taskId}`, action: 'vault.requested', detail: { domain: args.domain, itemId: args.itemId, mode, kind, status: 'not_in_vault' } }));
      return { status: 'not_in_vault', reason: args.itemId ? `no vault item ${args.itemId}` : `no vault item matches ${args.domain}`, requestId: parked.id,
        ...(this.raised.has(parked) ? { raised: parked } : {}) };
    }
    // A reset report ALWAYS parks for the human — the whole point is that the
    // stored secret failed, so "granted" access to a wrong password is useless.
    if (kind !== 'reset') {
      // An item given at turn start is granted only with where and when it is.
      const delivery = mode === 'use' && deliveredAtTurnStart(item) ? await this.turnDelivery(args.caps, args.taskId, item, args.turn) : undefined;
      if (delivery) return { status: 'granted', itemId: item.id, ...delivery };
      const decision = (await this.access(args.caps, args.taskId, item, mode, { turn: args.turn }));
      if (decision.status === 'granted') return { status: 'granted', itemId: item.id,
        // Granted for a use such as a fill, but no turn's environment has it.
        ...(mode === 'use' && deliveredAtTurnStart(item) ? { next: `Use it with fill_credential; it is not given in your environment.` } : {}) };
      if (decision.status === 'denied') {
        (await this.store.appendAudit({ principalId: `task:${args.taskId}`, action: 'vault.requested', detail: { itemId: item.id, mode, status: 'denied' } }));
        return { status: 'denied', reason: decision.reason, itemId: item.id };
      }
    }
    const asksAgain = kind === 'reset' ? undefined : (await this.whyAskedAgain(args.taskId, item, mode));
    // A person's item is theirs alone; a reset report is for people to fix: neither is the Authorizer's.
    const routed = !item.ownerUserId && kind === 'access' && args.route ? await args.route(item).catch(() => undefined) : undefined;
    const parked = (await this.park({ ...args, wants: undefined, mode, kind, itemId: item.id, ...(asksAgain ? { asksAgain } : {}),
      ...(item.ownerUserId ? { ownerUserId: item.ownerUserId } : {}),
      ...(routed?.audience?.length ? { audience: routed.audience } : {}),
      ...(routed?.authorizerRoute ? { authorizerRoute: routed.authorizerRoute } : {}), ...(routed?.quiet ? { quiet: true } : {}) }));
    (await this.store.appendAudit({ principalId: `task:${args.taskId}`, action: 'vault.requested', detail: { itemId: item.id, mode, kind, status: 'needs_approval' } }));
    return { status: 'needs_approval', reason: kind === 'reset' ? `reported invalid: "${item.label}" — the human will update it (or send a reset code)`
      : parked.asksAgain ? `asked again: ${parked.asksAgain}` : undefined, requestId: parked.id, itemId: item.id,
      ...(this.raised.has(parked) ? { raised: parked, ...(routed?.quiet ? { quiet: true } : {}) } : {}) };
  }

  /**
   * A refused fill asks to add the page's site to the item (wiki features/login-sites § Adding a site): one
   * request, routed as a use of it is (the task's Authorizer field; a person's item, its owner) and decided as a reveal
   * of it is (the engine's credential rule). Granted at once when the item covers the site already; denied when a person
   * said no to this very site for it in this task (a new task asks anew).
   */
  private async requestSiteAddition(args: Parameters<VaultItems['request']>[0] & { mode: AccessMode }):
    ReturnType<VaultItems['request']> {
    const item = args.itemId ? await this.get(args.itemId) : undefined;
    const site = siteHost(args.addSite ?? '');
    if (!item || !site) throw new ValidationError('a site request names an item and a site');
    if ((item.domains ?? []).some((domain) => siteMatches(site, domain))) return { status: 'granted', itemId: item.id };
    if ((await this.requests()).some((r) => r.taskId === args.taskId && r.status === 'denied' && r.kind === 'site' && r.itemId === item.id && r.addSite === site))
      return { status: 'denied', itemId: item.id, reason: `a person said no to using “${item.label}” on ${site} in this task` };
    const routed = !item.ownerUserId && args.route ? await args.route(item).catch(() => undefined) : undefined;
    const parked = await this.park({ taskId: args.taskId, ...(args.projectId ? { projectId: args.projectId } : {}), itemId: item.id, mode: 'use', kind: 'site',
      addSite: site, ...(args.why ? { why: args.why } : {}), ...(args.urgency ? { urgency: args.urgency } : {}), ...(args.via ? { via: args.via } : {}),
      ...(item.ownerUserId ? { ownerUserId: item.ownerUserId } : {}),
      ...(routed?.audience?.length ? { audience: routed.audience } : {}),
      ...(routed?.authorizerRoute ? { authorizerRoute: routed.authorizerRoute } : {}), ...(routed?.quiet ? { quiet: true } : {}) });
    (await this.store.appendAudit({ principalId: `task:${args.taskId}`, action: 'vault.requested', detail: { itemId: item.id, kind: 'site', site, status: 'needs_approval' } }));
    return { status: 'needs_approval', requestId: parked.id, itemId: item.id,
      ...(this.raised.has(parked) ? { raised: parked, ...(routed?.quiet ? { quiet: true } : {}) } : {}) };
  }

  /**
   * A task asks to act as `owner` on a site in their own Chrome (wiki features/simple-permissions): granted at once when
   * it is lent already, else one request their Authorizer (then they) decides. Only for a task acting for `owner`.
   */
  async requestSite(args: { taskId: string; projectId?: string; owner: string; site: NonNullable<CredentialAccessRequest['site']>; why?: string; urgency?: Urgency }):
    Promise<{ status: 'granted' } | { status: 'denied' } | { status: 'needs_approval'; requestId: string; raised?: CredentialAccessRequest }> {
    if (await siteLent(this.store as unknown as Store, args.owner, args.site.site)) return { status: 'granted' };
    // Said no to in this task already: not asked again (the agent is told; a new task asks anew).
    if ((await this.requests()).some((r) => r.taskId === args.taskId && r.status === 'denied' && r.site?.site === args.site.site && r.ownerUserId === args.owner))
      return { status: 'denied' };
    const parked = await this.park({ taskId: args.taskId, ...(args.projectId ? { projectId: args.projectId } : {}), site: args.site, mode: 'use',
      ownerUserId: args.owner, ...(args.why ? { why: args.why } : {}), ...(args.urgency ? { urgency: args.urgency } : {}) });
    return { status: 'needs_approval', requestId: parked.id, ...(this.raised.has(parked) ? { raised: parked } : {}) };
  }

  /** Every other task's pending request for a site `owner` just lent: granted with it (each task is told by the caller). */
  async settleLentSite(owner: string, site: string, by: string): Promise<CredentialAccessRequest[]> {
    return this.store.transaction(async () => {
      await this.lockVault();
      const all = await this.requests();
      const settled = all.filter((r) => r.status === 'pending' && r.ownerUserId === owner && r.site?.site === site);
      for (const r of settled) { r.status = 'granted'; r.resolution = { action: 'always', by, at: Date.now() }; }
      if (settled.length) await this.saveRequests(all);
      return settled;
    });
  }

  /** Park a request, or join the identical one still pending. A new one is
   * announced on its task in the same transaction, whichever route raised it
   * (request_credential, a blocked reveal, fill or session restore): the
   * conversation, the inbox and notifications all learn of it from that event,
   * and a route that forgot to emit it left the ask invisible until a reload. */
  private async park(args: { taskId: string; projectId?: string; itemId?: string; site?: CredentialAccessRequest['site']; domain?: string; name?: string; field?: VaultFieldName; wants?: CredentialWants; mode: AccessMode; kind?: 'access' | 'reset' | 'site'; addSite?: string; why?: string; urgency?: Urgency; via?: Via; asksAgain?: string; ownerUserId?: string;
    audience?: string[]; authorizerRoute?: import('../domain/task-authorizer.js').AuthorizerRoute; quiet?: boolean }): Promise<CredentialAccessRequest> {
    return this.store.transaction(async () => {
    await this.lockVault();
    const all = (await this.requests());
    // A pending reveal answers a use too: allowing it covers both.
    const existing = all.find((r) => r.status === 'pending' && r.taskId === args.taskId && modeCovers(r.mode, args.mode)
      && (r.kind ?? 'access') === (args.kind ?? 'access') && r.addSite === args.addSite
      && (args.site ? r.site?.site === args.site.site : args.itemId ? r.itemId === args.itemId : !r.itemId && !r.site && r.domain === args.domain && r.name === args.name));
    if (existing) {
      let changed = false;
      // Two agents asking share one request: its "once" covers whichever turns first.
      if (existing.participant && existing.participant !== this.participant) {
        delete existing.participant;
        changed = true;
      }
      // Asked again saying what it needs: the card asks for that now.
      if (args.wants && JSON.stringify(args.wants) !== JSON.stringify(existing.wants)) {
        existing.wants = args.wants;
        changed = true;
      }
      if (changed) (await this.saveRequests(all));
      return existing;
    }
    const req: CredentialAccessRequest = {
      id: newId('vreq'),
      taskId: args.taskId,
      ...(args.projectId ? { projectId: args.projectId } : {}),
      ...(args.itemId ? { itemId: args.itemId } : {}),
      ...(args.site ? { site: args.site } : {}),
      ...(args.domain ? { domain: args.domain } : {}),
      ...(args.name ? { name: args.name } : {}),
      ...(args.field ? { field: args.field } : {}),
      ...(args.wants ? { wants: args.wants } : {}),
      mode: args.mode,
      ...(args.kind === 'reset' || args.kind === 'site' ? { kind: args.kind } : {}),
      ...(args.addSite ? { addSite: args.addSite } : {}),
      ...(args.why ? { why: args.why } : {}),
      ...(args.via ? { via: args.via } : {}),
      ...(args.asksAgain ? { asksAgain: args.asksAgain } : {}),
      ...(this.participant ? { participant: this.participant } : {}),
      // A person's item is theirs alone to decide: it asks them (wiki features/personal-items).
      ...(args.ownerUserId ? { ownerUserId: args.ownerUserId, audience: [`user:${args.ownerUserId}`] }
        : args.audience?.length ? { audience: args.audience } : {}),
      ...(args.authorizerRoute ? { authorizerRoute: args.authorizerRoute } : {}),
      status: 'pending',
      createdAt: Date.now(),
    };
    (await this.saveRequests([...all, req]));
    // Approved at once under a person's "Approve all I hold": nobody is asked, so nobody is told.
    if (!args.quiet) (await this.announce(req, req.createdAt, args.urgency));
    this.raised.add(req);
    return req;

    });
  }

  /** Announce a request raised quietly (an automatic approval that could not be
   *  made): the conversation, the inbox and notifications learn of it now. */
  async announceRequest(requestId: string): Promise<void> {
    const req = (await this.requests()).find((r) => r.id === requestId);
    if (req?.status === 'pending') (await this.announce(req, Date.now()));
  }

  /** Record that a request was approved at once under a person's "Approve all I hold". */
  async markAuto(requestId: string, auto: NonNullable<import('../domain/task-authorizer.js').AuthorizerRoute['auto']>): Promise<void> {
    return this.store.transaction(async () => {
      await this.lockVault();
      const all = (await this.requests());
      const req = all.find((r) => r.id === requestId);
      if (!req) return;
      req.authorizerRoute = { ...(req.authorizerRoute ?? { field: [], asked: [`user:${auto.userId}`] }), auto };
      (await this.saveRequests(all));
    });
  }

  /** The requests this instance raised (not joined), for `request`'s `raised`. */
  private raised = new WeakSet<CredentialAccessRequest>();

  /** Tell the request's task of it: the conversation, the inbox and
   * notifications all follow this event. */
  private async announce(req: CredentialAccessRequest, ts: number, urgency?: Urgency): Promise<void> {
    // A task of another tenant never hears of this organization's requests.
    if (this.store.appendEvent && (await this.store.taskAttribution?.(req.taskId))?.organizationId === this.organizationId) {
      // A project's own item is also its maintainers' to decide: they are asked too.
      const item = req.itemId ? (await this.index()).find((entry) => entry.id === req.itemId) : undefined;
      const ownerProjectId = item?.ownerProjectId;
      (await this.store.appendEvent({ taskId: req.taskId, type: 'credential.approval-requested', ts, payload: {
        ...(ownerProjectId ? { ownerProjectId } : {}),
        ...(req.ownerUserId ? { ownerUserId: req.ownerUserId } : {}),
        requestId: req.id, status: 'approval-needed', mode: req.mode, kind: req.kind ?? 'access',
        ...(req.itemId ? { itemId: req.itemId } : {}), ...(item?.type ? { itemType: item.type } : {}), ...(req.domain ? { domain: req.domain } : {}),
        ...(req.name ? { name: req.name } : {}), ...(req.site ? { site: req.site.site } : {}), ...(req.addSite ? { addSite: req.addSite } : {}),
        // Where its page came from (a site, wording only): the ask's notification says so, and the asks can be counted by it.
        ...(req.site?.came ? { from: req.site.came.from, ...(req.site.came.signIn ? { signIn: true } : {}) } : {}),
        ...(req.why ? { why: req.why } : {}), ...(req.asksAgain ? { asksAgain: req.asksAgain } : {}), ...(urgency ? { urgency } : {}),
        ...(req.audience ? { audience: req.audience } : {}), ...(req.via ? { via: req.via } : {}),
      } }));
    }
  }

  /** Address a sub-task's pending request to the people its parent named, with
   * its note (sub-task-asks.ts): announced again, now to them. */
  async passOn(requestId: string, audience: string[], via: Via): Promise<CredentialAccessRequest> {
    return this.store.transaction(async () => {
      await this.lockVault();
      const all = (await this.requests());
      const req = all.find((r) => r.id === requestId);
      if (!req) throw new NotFoundError(`no credential request ${requestId}`);
      if (req.status !== 'pending') throw new ConflictError(`request ${requestId} is already ${req.status}`);
      // A person's item stays its owner's to decide: those named are told too.
      req.audience = req.ownerUserId ? [...new Set([`user:${req.ownerUserId}`, ...audience])] : audience;
      req.via = via;
      delete req.dismissed;
      (await this.saveRequests(all));
      (await this.announce(req, via.at));
      return req;
    });
  }

  /**
   * A human resolves a parked request (§7): `once` (one-shot pass; for an
   * item given at turn start, a pass for the asking agent's next turn), `task`
   * (pass + a durable `use-credential:item:` extension of the task grant,
   * grantor recorded), `always` (extension + the item's policy flips to auto
   * for that mode), or `deny`. A not-in-vault request must be bound to an item
   * (created meanwhile) via `itemId` before a grant action.
   */
  async resolve(requestId: string, args: { action: 'once' | 'task' | 'always' | 'deny'; by: string; itemId?: string }): Promise<CredentialAccessRequest> {
    return this.store.transaction(async () => {
    // Resolved once: a concurrent resolution waits, then sees it decided.
    await this.lockVault();
    const all = (await this.requests());
    const req = all.find((r) => r.id === requestId);
    if (!req) throw new NotFoundError(`no credential request ${requestId}`);
    if (req.status !== 'pending') throw new ConflictError(`request ${requestId} is already ${req.status}`);
    // A site in its owner's own Chrome: a yes lends it to every task acting for them, until they revoke it.
    if (req.site && args.action !== 'deny') {
      // Only its owner, or the Authorizer they chose, lends their identity (the routes check it too).
      if (!(await this.ownerDecided(args.by, req.ownerUserId!))) throw new CapabilityError(`only the owner of this browser, or the Authorizer they chose, can lend it`);
      const person = req.site.site === '*' ? await this.taskPerson(req.taskId) : undefined;
      if (person) await lendBrowser(this.store as unknown as Store, req.ownerUserId!, person);
      else await lendSite(this.store as unknown as Store, req.ownerUserId!, req.site.site, args.by, 'approval', req.site.reason === 'app' ? req.site.from : undefined);
    } else if (req.kind === 'site' && args.action !== 'deny') {
      // A site added to the item for good, whatever the answer's scope: every later task fills it there. A person's
      // item, only as they (or the Authorizer they chose) decide (the routes check it too).
      const item = req.itemId ? await this.decisionItem(req.itemId) : undefined;
      if (!item || !req.addSite) throw new NotFoundError(`the item of request ${requestId} is gone`);
      if (item.ownerUserId && !(await this.ownerDecided(args.by, item.ownerUserId)))
        throw new CapabilityError(`only the owner of “${item.label}”, or the Authorizer they chose, can add a site to it`);
      await this.addSite(item.id, req.addSite, args.by);
    } else if (args.action !== 'deny') {
      const itemId = req.itemId ?? args.itemId;
      const item = itemId ? (await this.decisionItem(itemId)) : undefined;
      if (!item || (!item.ownerUserId && !this.visibleIn(item, this.projectId))) throw new ValidationError('bind this request to a vault item first (add the item, then resolve with its itemId)');
      // A project's own item is never handed to another project's task, nor a
      // person's to a task it is hidden from.
      if (!(await this.reaches(item, req.taskId)))
        throw new ValidationError(item.ownerUserId ? `"${item.label}" is a personal item this task cannot use`
          : `"${item.label}" belongs to another project: only that project's tasks may use it`);
      // A person's item binds only when the request asked for it by name or
      // site: a request for something else is not answered with it silently.
      if (item.ownerUserId && !req.itemId) throw new ValidationError(`"${item.label}" is a personal item: the task must ask for it itself`);
      req.itemId = item.id;
      // "Once" for a credential a task gets only in a turn's environment is one
      // turn: the asking agent's next (#1316). Anything else, one use.
      (await this.addPass(req.taskId, args.action === 'once' && req.mode === 'use' && deliveredAtTurnStart(item)
        ? { itemId: item.id, mode: 'use', turn: true, ...(req.participant ? { participant: req.participant } : {}) }
        : { itemId: item.id, mode: req.mode }));
      if (item.ownerUserId) {
        // A yes to use lends it to every task of that person until revoked (wiki features/simple-permissions); a reveal is
        // per request unless "always". Plaintext for another person for good is the owner's own call: their Authorizer's covers use only.
        const person = req.mode === 'use' || args.action === 'always' ? await this.taskPerson(req.taskId) : undefined;
        const mode = req.mode === 'reveal' && args.by?.startsWith('avatar:') ? 'use' : req.mode;
        if (person && person !== item.ownerUserId && await this.ownerDecided(args.by, item.ownerUserId)) (await this.setSharing(item.id, sharingAlwaysFor(normalizeSharing(item.sharing), item.ownerUserId, person, mode)));
      } else {
        if (args.action === 'task' || args.action === 'always') (await this.extend(req.taskId, `use-credential:item:${item.id}`, args.by));
        if (args.action === 'always') {
          (await this.setPolicy(item.id, req.mode === 'reveal' ? { reveal: 'auto' } : { use: 'auto' }));
        }
      }
    }
    req.status = args.action === 'deny' ? 'denied' : 'granted';
    req.resolution = { action: args.action, by: args.by, at: Date.now() };
    (await this.saveRequests(all));
    (await this.store.appendAudit({ principalId: args.by, action: 'vault.request.resolved', detail: { requestId, taskId: req.taskId, itemId: req.itemId, action: args.action } }));
    return req;

    });
  }

  /** Silence a parked request without deciding it: the agent keeps waiting. */
  async dismiss(requestId: string, by: string): Promise<CredentialAccessRequest> {
    return this.store.transaction(async () => {
    await this.lockVault();
    const all = (await this.requests());
    const req = all.find((r) => r.id === requestId);
    if (!req) throw new NotFoundError(`no credential request ${requestId}`);
    if (req.status !== 'pending') throw new ConflictError(`request ${requestId} is already ${req.status}`);
    req.dismissed ??= { by, at: Date.now() };
    (await this.saveRequests(all));
    (await this.store.appendAudit({ principalId: by, action: 'vault.request.dismissed', detail: { requestId, taskId: req.taskId } }));
    return req;

    });
  }

  /** Ignore every request of a task still asking, as `dismiss` does one: the
   *  task settled, so no decision can reach it. Returns those it ignored. */
  async ignoreTaskRequests(taskId: string, by: string): Promise<CredentialAccessRequest[]> {
    return this.store.transaction(async () => {
      await this.lockVault();
      const all = (await this.requests());
      const ignored = all.filter((r) => r.taskId === taskId && r.status === 'pending' && !r.dismissed);
      if (!ignored.length) return [];
      for (const req of ignored) req.dismissed = { by, at: Date.now() };
      (await this.saveRequests(all));
      for (const req of ignored)
        (await this.store.appendAudit({ principalId: by, action: 'vault.request.dismissed', detail: { requestId: req.id, taskId } }));
      return ignored;
    });
  }

  /** The task that asked takes a pending request back: it asks nobody any more and can no longer be granted. */
  async withdraw(requestId: string, by: string, reason: string): Promise<CredentialAccessRequest | undefined> {
    return this.store.transaction(async () => {
      await this.lockVault();
      const all = (await this.requests());
      const request = all.find((r) => r.id === requestId);
      if (!request || request.status !== 'pending') return request;
      request.status = 'withdrawn';
      request.withdrawn = { by, at: Date.now(), reason };
      (await this.saveRequests(all));
      (await this.store.appendAudit({ principalId: by, action: 'vault.request.withdrawn', detail: { requestId, taskId: request.taskId, reason } }));
      return request;
    });
  }

  /** Forget every request of these tasks (their project is being deleted). */
  async dropTaskRequests(taskIds: string[]): Promise<void> {
    const gone = new Set(taskIds);
    return this.store.transaction(async () => {
      await this.lockVault();
      const all = (await this.requests());
      const kept = all.filter((request) => !gone.has(request.taskId));
      if (kept.length !== all.length) (await this.saveRequests(kept));
    });
  }

  /** Write a key to a 0600 file for this turn and return its path. */
  private async materializeKey(item: VaultItem, ctx: { taskId?: string }, keys?: World | string): Promise<string> {
    if (!keys) throw new Error('no turn directory for key files');
    const secret = await this.resolveField(item, 'privateKey', { ...ctx, mode: 'use' });
    const content = secret.endsWith('\n') ? secret : `${secret}\n`;
    const name = `${crypto.createHash('sha256').update(item.id).digest('hex')}.key`;
    if (typeof keys === 'string') {
      fs.mkdirSync(keys, { recursive: true, mode: 0o700 });
      const file = path.join(keys, name);
      fs.writeFileSync(file, content, { mode: 0o600 });
      return file;
    }
    const relative = `${TURN_KEYS}/${name}`;
    await keys.writeFile(relative, content);
    const file = path.posix.join(keys.handle.root, relative);
    const mode = await keys.exec('chmod', ['600', file]);
    if (mode.code !== 0) throw new Error('could not restrict remote key file permissions');
    return file;
  }

  /** Copies of keys that versions before AU-33 kept on the host until the item
   *  was deleted; nothing reads them any more. */
  private keyDir(id: string): string {
    return path.join(this.home, 'vault-items', id);
  }

  private requireBroker(): CredentialBroker {
    if (!this.broker) throw new Error('vault items: no credential broker configured');
    return this.broker;
  }
}
