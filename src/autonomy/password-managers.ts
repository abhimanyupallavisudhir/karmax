import crypto from 'node:crypto';
import type { CredentialBroker } from './broker.js';
import { organizationScope, userScope, type VaultScope } from './vault-keys.js';
import type { VaultFieldName, VaultItem, VaultItemType } from './vault-items.js';
import { ValidationError } from '../platform/errors.js';
import { newId } from '../util/id.js';
import { isEnvName } from '../util/shell.js';
import { hostOf } from './pass-path.js';
import { BRAND } from '../domain/brand.js';

/**
 * Password managers linked live (wiki features/vault-connectors § References,
 * features/personal-items § Password managers): a person, a project or the
 * organization links 1Password or Bitwarden, and a vault item may then be a
 * *reference* into it that holds no secret. tavya keeps only the link and its
 * access credential (in the vault, under the owner's data key); a referenced
 * value is fetched from the manager at the moment of use, through the same
 * gate as any item's (VaultItems.access → resolveField), and is never written
 * to the store, events, workflow history or logs. The one copy kept is the
 * task's own: a value a task used stays encrypted in the vault until that task
 * ends, so it can be hidden from the conversation (VaultItems.keepForTask).
 *
 *  - 1Password: a **service account token**, through the official SDK
 *    (`@1password/sdk`). The service account sees exactly the vaults it was
 *    given, so the person scopes what tavya can reach when they create it.
 *  - Bitwarden: **Secrets Manager** with a **machine account access token**,
 *    through the official SDK (`@bitwarden/sdk-napi`). Secrets Manager is
 *    Bitwarden's product for machine access; its Password Manager has no public
 *    SDK and its CLI needs the master password (wiki
 *    planned/hosted-bitwarden-connector). The SDK lists secrets only by
 *    organization, which the token does not reveal, so the link records the
 *    Bitwarden organization's id.
 */

export type PasswordManagerKind = '1password' | 'bitwarden';
export const PASSWORD_MANAGER_KINDS: PasswordManagerKind[] = ['1password', 'bitwarden'];
export const MANAGER_NAMES: Record<PasswordManagerKind, string> = { '1password': '1Password', bitwarden: 'Bitwarden' };

/** Bitwarden's cloud regions (self-hosted servers are not reached from tavya.io). */
export type BitwardenRegion = 'us' | 'eu';
const BITWARDEN_URLS: Record<BitwardenRegion, { apiUrl: string; identityUrl: string }> = {
  us: { apiUrl: 'https://api.bitwarden.com', identityUrl: 'https://identity.bitwarden.com' },
  eu: { apiUrl: 'https://api.bitwarden.eu', identityUrl: 'https://identity.bitwarden.eu' },
};

export interface PasswordManagerLink {
  id: string;
  kind: PasswordManagerKind;
  label: string;
  /** Exactly one owner: a person, or an organization (and then, optionally, one of its projects). */
  ownerUserId?: string;
  organizationId?: string;
  ownerProjectId?: string;
  bitwarden?: { organizationId: string; region: BitwardenRegion };
  createdAt: number;
}

export type ManagerOwner = { kind: 'person'; userId: string }
  | { kind: 'project'; projectId: string; organizationId: string }
  | { kind: 'organization'; organizationId: string };

/** What the API returns of a link: never its token. */
export interface PasswordManagerView {
  id: string; kind: PasswordManagerKind; label: string; owner: ManagerOwner; createdAt: number;
  bitwarden?: { organizationId: string; region: BitwardenRegion };
}

export function managerOwner(link: PasswordManagerLink): ManagerOwner {
  if (link.ownerUserId) return { kind: 'person', userId: link.ownerUserId };
  if (link.ownerProjectId) return { kind: 'project', projectId: link.ownerProjectId, organizationId: link.organizationId! };
  return { kind: 'organization', organizationId: link.organizationId! };
}

export function managerView(link: PasswordManagerLink): PasswordManagerView {
  return { id: link.id, kind: link.kind, label: link.label, owner: managerOwner(link), createdAt: link.createdAt,
    ...(link.bitwarden ? { bitwarden: link.bitwarden } : {}) };
}

/** A vault item's pointer into a linked manager (`VaultItem.reference`). */
export interface VaultReference {
  managerId: string;
  /** 1Password: a secret reference, `op://<vault>/<item>` (the item's fields
   * by its category) or `op://<vault>/<item>/<field>` (one value). Bitwarden:
   * a Secrets Manager secret's id. */
  ref: string;
}

/** What browsing a manager shows of one of its items: never a value. */
export interface RemoteItem {
  ref: string;
  title: string;
  type: VaultItemType;
  /** The vault (1Password) or Secrets Manager project it is in. */
  vault?: string;
  websites?: string[];
  /** describe only: the vault fields it supplies, a login's username, a
   * Bitwarden secret's key as a variable name. */
  fields?: VaultFieldName[];
  username?: string;
  envVar?: string;
}

/** The types a reference may be, and the field each supplies first. */
export const REFERENCE_PRIMARY: Partial<Record<VaultItemType, VaultFieldName>> = {
  login: 'password', 'api-key': 'secret', 'ssh-key': 'privateKey', env: 'env', note: 'note',
};

/**
 * A manager could not answer, said so the agent and the person both
 * understand what happened and who can fix it. Never carries a value.
 */
export class PasswordManagerError extends Error {
  code = 'password_manager';
  constructor(message: string, readonly reason: 'revoked' | 'unreachable' | 'missing' | 'unavailable', public status: number) {
    super(message);
  }
}

// ── the store ──

export interface ManagerStore {
  kvGet(k: string): (string | undefined) | Promise<string | undefined>;
  kvSet(k: string, v: string): void | Promise<void>;
  kvDelete?(k: string): void | Promise<void>;
  transaction?<T>(operation: () => Promise<T>): Promise<T>;
  lock?(...keys: string[]): Promise<void>;
  appendAudit?(entry: { principalId: string; action: string; scopeKey?: string; detail?: Record<string, unknown> }): number | Promise<number>;
}

/** A person's links, or an organization's (its projects' included). */
export const kvPersonManagers = (userId: string) => `password-managers:user:${userId}`;
export const kvOrganizationManagers = (organizationId: string) => `password-managers:organization:${organizationId}`;
/** Which index holds a link (references and the scrubber find it by id). */
export const kvManagerIndex = (id: string) => `password-manager:${id}`;
export const managerTokenHandle = (id: string) => `password-manager:${id}:token`;

const indexKey = (link: Pick<PasswordManagerLink, 'ownerUserId' | 'organizationId'>) =>
  link.ownerUserId ? kvPersonManagers(link.ownerUserId) : kvOrganizationManagers(link.organizationId!);
const scopeOf = (link: PasswordManagerLink): VaultScope =>
  link.ownerUserId ? userScope(link.ownerUserId) : organizationScope(link.organizationId!);

async function readIndex(store: Pick<ManagerStore, 'kvGet'>, key: string): Promise<PasswordManagerLink[]> {
  const raw = await store.kvGet(key);
  if (!raw) return [];
  try { return JSON.parse(raw) as PasswordManagerLink[]; }
  catch { throw new Error('The password manager list is unreadable, so it was left untouched; restore it from a backup'); }
}

const inTransaction = <T>(store: ManagerStore, operation: () => Promise<T>) => store.transaction ? store.transaction(operation) : operation();

/** A person's links, or an organization's (with `projectId`: the
 * organization's own and that project's; without: all of them). */
export async function listManagers(store: Pick<ManagerStore, 'kvGet'>, owner: { userId: string } | { organizationId: string; projectId?: string }): Promise<PasswordManagerLink[]> {
  if ('userId' in owner) return readIndex(store, kvPersonManagers(owner.userId));
  const all = await readIndex(store, kvOrganizationManagers(owner.organizationId));
  return owner.projectId ? all.filter((link) => !link.ownerProjectId || link.ownerProjectId === owner.projectId) : all;
}

export async function getManager(store: Pick<ManagerStore, 'kvGet'>, id: string): Promise<PasswordManagerLink | undefined> {
  const key = await store.kvGet(kvManagerIndex(id));
  return key ? (await readIndex(store, key)).find((link) => link.id === id) : undefined;
}

/** Whether `item` may point at `link`: only a manager of the item's own owner
 * (a person's at a person's, the organization's at the organization's, a
 * project's at that project's), so a reference never reaches past whoever
 * controls the item. */
export function managerServes(link: PasswordManagerLink, item: Pick<VaultItem, 'ownerUserId' | 'ownerProjectId'>, organizationId?: string): boolean {
  if (item.ownerUserId || link.ownerUserId) return !!item.ownerUserId && item.ownerUserId === link.ownerUserId;
  return link.organizationId === organizationId && (link.ownerProjectId ?? undefined) === (item.ownerProjectId ?? undefined);
}

export async function linkManager(store: ManagerStore, broker: CredentialBroker, args: {
  kind: unknown; label?: unknown; token: unknown; principal: string;
  owner: { userId: string } | { organizationId: string; projectId?: string };
  bitwarden?: { organizationId?: unknown; region?: unknown };
}): Promise<PasswordManagerLink> {
  if (!PASSWORD_MANAGER_KINDS.includes(args.kind as PasswordManagerKind)) throw new ValidationError('kind is 1password or bitwarden');
  const kind = args.kind as PasswordManagerKind;
  const token = typeof args.token === 'string' ? args.token.trim() : '';
  if (!token) throw new ValidationError(kind === '1password' ? 'a 1Password service account token is required' : 'a Bitwarden machine account access token is required');
  if (token.length > 4096) throw new ValidationError('that token is too long');
  let bitwarden: PasswordManagerLink['bitwarden'];
  if (kind === 'bitwarden') {
    const organizationId = String(args.bitwarden?.organizationId ?? '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(organizationId))
      throw new ValidationError('the Bitwarden organization ID is required (in the Secrets Manager address: …/sm/<organization ID>)');
    const region = args.bitwarden?.region ?? 'us';
    if (region !== 'us' && region !== 'eu') throw new ValidationError('the Bitwarden region is us or eu');
    bitwarden = { organizationId: organizationId.toLowerCase(), region };
  }
  const label = (typeof args.label === 'string' && args.label.trim()) || MANAGER_NAMES[kind];
  if (label.length > 120) throw new ValidationError('a label has at most 120 characters');
  const link: PasswordManagerLink = {
    id: newId('pm'), kind, label,
    ...('userId' in args.owner ? { ownerUserId: args.owner.userId } : { organizationId: args.owner.organizationId,
      ...(args.owner.projectId ? { ownerProjectId: args.owner.projectId } : {}) }),
    ...(bitwarden ? { bitwarden } : {}),
    createdAt: Date.now(),
  };
  // A token that does not work is refused now, not at a task's first use.
  try { await (await clientFor(link, token)).verify(); }
  catch (error) {
    const plain = plainError(link, undefined, error);
    forgetClients(link.id);
    // Nothing is referenced yet, so "missing" here is the organization: Bitwarden
    // answers 404 when a working token is used with another organization's ID.
    if (kind === 'bitwarden' && plain.reason === 'missing')
      throw new PasswordManagerError('That access token is not for a Bitwarden organization with that ID: copy the ID from the Secrets Manager address (…/sm/<organization ID>).', 'missing', 400);
    throw plain.reason !== 'revoked' ? plain : new PasswordManagerError(kind === '1password'
      ? '1Password did not accept that token: use a service account token that is still active (1Password → Developer → Service accounts).'
      : 'Bitwarden did not accept that access token: use an active machine account access token (Secrets Manager → Machine accounts → Access tokens), in the region its organization is in (US or EU).', 'revoked', 400);
  }
  await broker.registerHandle(managerTokenHandle(link.id), token, scopeOf(link));
  await inTransaction(store, async () => {
    await store.lock?.(`kv:${indexKey(link)}`);
    const all = await readIndex(store, indexKey(link));
    if (all.length >= 50) throw new ValidationError('at most 50 password managers per owner');
    await store.kvSet(indexKey(link), JSON.stringify([...all, link]));
    await store.kvSet(kvManagerIndex(link.id), indexKey(link));
  });
  await store.appendAudit?.({ principalId: args.principal, action: 'password-manager.linked',
    detail: { managerId: link.id, kind, label, owner: managerOwner(link) } });
  return link;
}

/** Remove a link and its token. Its reference items are the caller's to
 * remove (VaultItems.deleteReferencesTo): they cannot work without it. */
export async function unlinkManager(store: ManagerStore, broker: CredentialBroker, link: PasswordManagerLink, principal: string): Promise<void> {
  await inTransaction(store, async () => {
    await store.lock?.(`kv:${indexKey(link)}`);
    await store.kvSet(indexKey(link), JSON.stringify((await readIndex(store, indexKey(link))).filter((other) => other.id !== link.id)));
    await store.kvDelete?.(kvManagerIndex(link.id));
  });
  await broker.deleteHandle(managerTokenHandle(link.id));
  forgetClients(link.id);
  await store.appendAudit?.({ principalId: principal, action: 'password-manager.unlinked', detail: { managerId: link.id, kind: link.kind, label: link.label } });
}

/** Remove every link an owner has (account closure, organization or project
 * deletion); their tokens are deleted (and crypto-shredded with the owner's key). */
export async function deleteOwnerManagers(store: ManagerStore, broker: CredentialBroker | undefined,
  owner: { userId: string } | { organizationId: string; projectId?: string }): Promise<void> {
  const links = (await listManagers(store, owner)).filter((link) => 'userId' in owner || !owner.projectId || link.ownerProjectId === owner.projectId);
  for (const link of links) {
    await store.kvDelete?.(kvManagerIndex(link.id));
    await broker?.deleteHandle(managerTokenHandle(link.id));
    forgetClients(link.id);
  }
  const key = 'userId' in owner ? kvPersonManagers(owner.userId) : kvOrganizationManagers(owner.organizationId);
  if ('userId' in owner || !owner.projectId) await store.kvDelete?.(key);
  else await store.kvSet(key, JSON.stringify((await readIndex(store, key)).filter((link) => link.ownerProjectId !== owner.projectId)));
}

// ── reading a manager ──

/** Metadata of the manager's items a person may pick from: titles, sites, vault names. */
export async function browseManager(broker: CredentialBroker, link: PasswordManagerLink, query = '', limit = 50): Promise<RemoteItem[]> {
  return withPlainErrors(link, undefined, async (client) => (await client.browse(query.trim().toLowerCase(), Math.max(1, Math.min(limit, 200))))
    // What browsing says is metadata only, whatever a client returns.
    .map(({ ref, title, type, vault, websites }) => ({ ref, title, type, ...(vault ? { vault } : {}), ...(websites?.length ? { websites } : {}) })), broker);
}

/** What a reference supplies (its fields, title, sites, a login's username),
 * checked against the manager as it is created. Values read to tell are dropped. */
export async function describeReference(broker: CredentialBroker, link: PasswordManagerLink, ref: string, type?: VaultItemType): Promise<RemoteItem & { fields: VaultFieldName[] }> {
  const canonical = checkRef(link, ref);
  if (type !== undefined && !REFERENCE_PRIMARY[type])
    throw new ValidationError(`a reference is a ${Object.keys(REFERENCE_PRIMARY).join(', ')} item`);
  const described = await withPlainErrors(link, canonical, (client) => client.describe(canonical, type), broker);
  if (!described.fields?.length) throw new PasswordManagerError(`“${described.title}” in ${MANAGER_NAMES[link.kind]} holds nothing tavya can use as a ${type ?? described.type}.`, 'missing', 409);
  return described as RemoteItem & { fields: VaultFieldName[] };
}

/** One value, fetched now. The caller has decided the access (VaultItems). */
export async function readReference(broker: CredentialBroker, link: PasswordManagerLink, reference: VaultReference,
  field: VaultFieldName, type: VaultItemType): Promise<string> {
  return withPlainErrors(link, reference.ref, (client) => client.read(reference.ref, field, type), broker);
}

function checkRef(link: PasswordManagerLink, ref: string): string {
  const value = ref.trim();
  if (link.kind === '1password') {
    if (!parseOpRef(value)) throw new ValidationError('a 1Password reference looks like op://<vault>/<item> or op://<vault>/<item>/<field>');
    return value;
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new ValidationError('a Bitwarden reference is a Secrets Manager secret ID');
  return value.toLowerCase();
}

/** `op://vault/item[/section/]field[?attribute=…]`: the vault, the item and, when it names one, the field part. */
export function parseOpRef(ref: string): { vault: string; item: string; field?: string } | undefined {
  const match = /^op:\/\/([^/?]+)\/([^/?]+)(?:\/([^?]+))?(?:\?[^#]*)?$/.exec(ref);
  if (!match) return undefined;
  return { vault: decodeURIComponent(match[1]!), item: decodeURIComponent(match[2]!), ...(match[3] ? { field: match[3] } : {}) };
}

// ── clients ──

/** What tavya asks of a manager. Implementations never return a value from
 * `browse`/`verify`, and `describe` returns metadata only. */
interface ManagerClient {
  verify(): Promise<void>;
  browse(query: string, limit: number): Promise<RemoteItem[]>;
  describe(ref: string, type?: VaultItemType): Promise<RemoteItem>;
  read(ref: string, field: VaultFieldName, type: VaultItemType): Promise<string>;
}

/** The part of the official 1Password SDK client a reference uses. */
export interface OnePasswordReferenceSdk {
  vaults: { list(params?: { decryptDetails?: boolean }): Promise<Array<{ id: string; title: string }>> };
  items: { list(vaultId: string): Promise<any[]>; get(vaultId: string, itemId: string): Promise<any> };
  secrets: { resolve(reference: string): Promise<string> };
}

/** The part of the official Bitwarden Secrets Manager SDK client a reference uses (after login). */
export interface BitwardenSecretsSdk {
  secrets: {
    get(id: string): Promise<{ id: string; key: string; value: string; note?: string; organizationId: string; projectId?: string | null }>;
    list(organizationId: string): Promise<{ data: Array<{ id: string; key: string; organizationId: string }> }>;
  };
  projects?: { list(organizationId: string): Promise<{ data: Array<{ id: string; name: string }> }> };
}

export interface ManagerSdks {
  onePassword(token: string): Promise<OnePasswordReferenceSdk>;
  bitwarden(token: string, region: BitwardenRegion): Promise<BitwardenSecretsSdk>;
}

const officialSdks: ManagerSdks = {
  async onePassword(token) {
    const sdk = await import('@1password/sdk');
    return sdk.createClient({ auth: token, integrationName: BRAND, integrationVersion: '1.0.0' }) as unknown as OnePasswordReferenceSdk;
  },
  async bitwarden(token, region) {
    let sdk: typeof import('@bitwarden/sdk-napi');
    try { sdk = await import('@bitwarden/sdk-napi'); }
    catch { throw new PasswordManagerError('Bitwarden Secrets Manager is not available on this server (its SDK does not run on this platform).', 'unavailable', 501); }
    // LogLevel.Error (4): the SDK logs nothing but its own failures.
    const client = new sdk.BitwardenClient({ ...BITWARDEN_URLS[region], userAgent: BRAND, deviceType: sdk.DeviceType.SDK }, 4);
    await client.auth().loginAccessToken(token);
    return { secrets: client.secrets(), projects: client.projects() };
  },
};
let sdks: ManagerSdks = officialSdks;

/** Tests: stand-in SDK clients (undefined: the official SDKs again). */
export function setManagerSdks(next: Partial<ManagerSdks> | undefined): void {
  sdks = next ? { ...officialSdks, ...next } : officialSdks;
  clients.clear();
}

const TIMEOUTS = { callMs: 20_000, clientMs: 10 * 60_000 };
let timeouts = { ...TIMEOUTS };
/** Tests: how long one call may take, and how long a signed-in client is kept (undefined: the defaults). */
export function setManagerTimeouts(next: Partial<typeof TIMEOUTS> | undefined): void {
  timeouts = { ...TIMEOUTS, ...next };
}

/** Signed-in clients, in this process's memory only, for a few minutes. Only
 * a client whose sign-in succeeded is kept: a hung or failed sign-in is tried
 * afresh by the next call. */
const clients = new Map<string, { at: number; client: ManagerClient }>();
/** Tests: how many signed-in clients are kept. */
export const cachedManagerClients = () => clients.size;

function forgetClients(managerId: string): void {
  for (const key of clients.keys()) if (key.startsWith(`${managerId}:`)) clients.delete(key);
}

async function clientFor(link: PasswordManagerLink, token: string): Promise<ManagerClient> {
  const now = Date.now();
  for (const [key, entry] of clients) if (now - entry.at >= timeouts.clientMs) clients.delete(key);
  const key = `${link.id}:${crypto.createHash('sha256').update(token).digest('hex').slice(0, 24)}`;
  const cached = clients.get(key);
  if (cached) return cached.client;
  const client = link.kind === '1password'
    ? onePasswordClient(await sdks.onePassword(token))
    : bitwardenClient(await sdks.bitwarden(token, link.bitwarden?.region ?? 'us'), link.bitwarden!.organizationId);
  clients.set(key, { at: Date.now(), client });
  return client;
}

async function withPlainErrors<T>(link: PasswordManagerLink, ref: string | undefined, operation: (client: ManagerClient) => Promise<T>,
  broker: CredentialBroker): Promise<T> {
  let token: string;
  try { token = await broker.resolve(managerTokenHandle(link.id), { caps: [`use-credential:${managerTokenHandle(link.id)}`] }); }
  catch { throw new PasswordManagerError(`“${link.label}” has lost its ${MANAGER_NAMES[link.kind]} token; link ${MANAGER_NAMES[link.kind]} again.`, 'revoked', 409); }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      clientFor(link, token).then(operation),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), timeouts.callMs); }),
    ]);
  } catch (error) {
    // The caller's own mistake (an ambiguous name, the wrong type) is theirs to fix: a 400.
    if (error instanceof ValidationError) throw error;
    const plain = plainError(link, ref, error);
    if (plain.reason === 'revoked') forgetClients(link.id);
    throw plain;
  } finally { clearTimeout(timer); }
}

/** A manager's failure in words the agent and the person understand. An SDK's
 * own message is read to tell what happened but never repeated, nor logged
 * (Bitwarden's `invalidValue` quotes the value it refused): a failure of no
 * known kind is told, and logged, by its error class alone. */
export function plainError(link: Pick<PasswordManagerLink, 'kind' | 'label'>, ref: string | undefined, error: unknown): PasswordManagerError {
  if (error instanceof PasswordManagerError) return error;
  const name = MANAGER_NAMES[link.kind];
  const message = error instanceof Error ? error.message : String(error);
  if (/unauthori[sz]|forbidden|\b40[13]\b|invalid[_ ]client|invalid[_ ]grant|revoked|expired|signin credentials|not authenticated|authenticat(e|ion) failed|(service account|access) token|invalid token/i.test(message))
    return new PasswordManagerError(`${name} refused tavya’s access to “${link.label}”: its token was revoked or has expired. Its owner can link ${name} again.`, 'revoked', 409);
  if (/rate.?limit|too many requests|\b429\b/i.test(message))
    return new PasswordManagerError(`${name} is limiting how often “${link.label}” is read; try again in a few minutes.`, 'unreachable', 503);
  if (/not found|no (such )?(item|vault|secret|field)|could not find|couldn't find|does ?n[o']t exist|\b404\b|no access/i.test(message))
    return new PasswordManagerError(`${ref ? `“${ref}”` : 'That item'} is no longer in ${name}, or “${link.label}” can no longer see it.`, 'missing', 404);
  if (/timed? ?out|ENOTFOUND|ECONN|EAI_AGAIN|ETIMEDOUT|network|fetch failed|socket|dns|unreachable|\b50[234]\b|connect/i.test(message))
    return new PasswordManagerError(`${name} could not be reached just now; try again in a moment.`, 'unreachable', 503);
  const kind = error instanceof Error ? error.constructor.name : typeof error;
  console.warn(`password manager ${link.kind}: unexpected ${kind}`);
  return new PasswordManagerError(`${name} could not read ${ref ? `“${ref}”` : `“${link.label}”`} (${kind}).`, 'unreachable', 502);
}

function matches(query: string, ...texts: Array<string | undefined>): boolean {
  if (!query) return true;
  const haystack = texts.filter(Boolean).join(' ').toLowerCase();
  return query.split(/\s+/).every((term) => haystack.includes(term));
}

function onePasswordClient(sdk: OnePasswordReferenceSdk): ManagerClient {
  const helpers = import('./connectors.js');
  /** The vault and item ids a ref names (by id, or by title as `op` accepts). */
  const locate = async (vault: string, item: string): Promise<{ vaultId: string; itemId: string; vaultTitle?: string }> => {
    const vaults = await sdk.vaults.list({ decryptDetails: true });
    const v = vaults.find((candidate) => candidate.id === vault) ?? onlyOne(vaults.filter((candidate) => candidate.title === vault), `vault "${vault}"`);
    if (!v) throw new Error(`vault "${vault}" not found`);
    const items = await sdk.items.list(v.id);
    const i = items.find((candidate) => candidate.id === item) ?? onlyOne(items.filter((candidate) => candidate.title === item), `item "${item}"`);
    if (!i) throw new Error(`item "${item}" not found`);
    return { vaultId: v.id, itemId: i.id, vaultTitle: v.title };
  };
  return {
    async verify() { await sdk.vaults.list({ decryptDetails: true }); },
    async browse(query, limit) {
      const out: RemoteItem[] = [];
      const { categoryType } = await helpers;
      for (const vault of await sdk.vaults.list({ decryptDetails: true })) {
        for (const item of await sdk.items.list(vault.id)) {
          if (item.state && item.state !== 'active') continue;
          const websites = (item.websites ?? []).map((website: any) => hostOf(website?.url)).filter(Boolean) as string[];
          if (!matches(query, item.title, vault.title, ...websites)) continue;
          out.push({ ref: `op://${vault.id}/${item.id}`, title: String(item.title ?? 'item'), type: categoryType(item.category), vault: vault.title, websites });
          if (out.length >= limit) return out;
        }
      }
      return out;
    },
    async describe(ref, type) {
      const parsed = parseOpRef(ref)!;
      if (parsed.field) {
        // One value: its type is the person's choice (an API key unless said).
        await sdk.secrets.resolve(ref);
        const as = type ?? 'api-key';
        return { ref, title: parsed.item, type: as, vault: parsed.vault, fields: [REFERENCE_PRIMARY[as]!] };
      }
      const { onePasswordSdkSecret } = await helpers;
      const at = await locate(parsed.vault, parsed.item);
      const item = await sdk.items.get(at.vaultId, at.itemId);
      const remote = onePasswordSdkSecret(item, at.itemId);
      if (type && type !== remote.type) throw new ValidationError(`“${remote.label}” is a ${remote.type} in 1Password, not a ${type}`);
      return { ref: `op://${at.vaultId}/${at.itemId}`, title: remote.label, type: remote.type, ...(at.vaultTitle ? { vault: at.vaultTitle } : {}),
        ...(remote.domains?.length ? { websites: remote.domains } : {}), fields: remote.fields,
        ...(remote.type === 'login' && remote.username ? { username: remote.username } : {}) };
    },
    async read(ref, field, type) {
      const parsed = parseOpRef(ref)!;
      if (parsed.field) {
        if (field !== REFERENCE_PRIMARY[type]) throw new Error(`field ${field} not found`);
        return sdk.secrets.resolve(ref);
      }
      const { onePasswordSdkSecret } = await helpers;
      const value = onePasswordSdkSecret(await sdk.items.get(parsed.vault, parsed.item), parsed.item).secrets[field];
      if (value === undefined) throw new Error(`field ${field} not found`);
      return value;
    },
  };
}

function onlyOne<T>(candidates: T[], what: string): T | undefined {
  if (candidates.length > 1) throw new ValidationError(`${what} is ambiguous in 1Password; pick it from the list instead`);
  return candidates[0];
}

function bitwardenClient(sdk: BitwardenSecretsSdk, organizationId: string): ManagerClient {
  const projectNames = async () => {
    try { return new Map(((await sdk.projects?.list(organizationId))?.data ?? []).map((project) => [project.id, project.name])); }
    catch { return new Map<string, string>(); }
  };
  return {
    async verify() { await sdk.secrets.list(organizationId); },
    async browse(query, limit) {
      // Identifiers only: the list names secrets by key and never decrypts a value.
      return (await sdk.secrets.list(organizationId)).data.filter((secret) => matches(query, secret.key)).slice(0, limit)
        .map((secret) => ({ ref: secret.id, title: secret.key, type: 'api-key' as const, vault: 'Secrets Manager' }));
    },
    async describe(ref, type) {
      const secret = await sdk.secrets.get(ref);
      const as = type ?? 'api-key';
      const vault = secret.projectId ? (await projectNames()).get(secret.projectId) : undefined;
      return { ref, title: secret.key, type: as, vault: vault ?? 'Secrets Manager',
        fields: [REFERENCE_PRIMARY[as]!, ...(secret.note && as !== 'note' && (as === 'login') ? ['note' as const] : [])],
        ...(as === 'api-key' && isEnvName(secret.key) ? { envVar: secret.key } : {}) };
    },
    async read(ref, field, type) {
      const secret = await sdk.secrets.get(ref);
      if (field === REFERENCE_PRIMARY[type]) return secret.value;
      if (field === 'note' && secret.note) return secret.note;
      throw new Error(`field ${field} not found`);
    },
  };
}
