/**
 * Whose turns a subscription login may run (wiki features/personal-logins).
 *
 * A plan sold to one person is **personal**: it runs only turns that act for
 * the person who signed in (`acting-person.ts`), wherever their task is. One
 * its person says is the organization's is a **team plan**: it runs that
 * organization's turns, and no other's. Only they say so: the vendors sell
 * even a team plan as seats for one named person each, so a login is never
 * shared because its plan's name says team. API keys are not logins: they are
 * shared as their organization's credential policy says.
 *
 * What a login is, is kept here in the database, not in its config home,
 * which the provider's CLI (and an agent in a local world) can write. A login
 * without a record is personal, its organization's owner's. A record is never
 * enough to share a plan its own credential says is one person's (`loginPlan`).
 * Ownership never moves: only the person who signed in may sign in again, so a
 * login is never left holding one person's plan and another's name.
 */
import type { CredentialBroker } from '../autonomy/broker.js';
import type { ConfigHomeManager } from '../autonomy/config-homes.js';
import { loginPlan, type LoginPlan } from '../autonomy/login-plan.js';
import type { Store } from '../store/db.js';
import { kvJson, kvUpdate } from '../scheduling/state.js';
import { enumerateCredentials, loginKey, resolveCredentials, type Credential, type CredPolicy } from './credentials.js';
import { gatherCredentialSources, readPolicyLayers } from './credential-sources.js';

export type LoginUseKind = 'personal' | 'team';

/** A login's stored record. */
export interface LoginUseRecord {
  kind: LoginUseKind;
  /** Who signed in. */
  userId?: string;
  at: number;
  /** `migration`: made personal when logins became so (2026-11-30). */
  source: 'sign-in' | 'set' | 'migration';
  /** A first sign-in under way, and what the person said the plan is (a plan
   * for one person overrules "team": `settleLoginUse`). */
  signingIn?: { choice?: LoginUseKind };
}

/** What a login is now. */
export interface LoginUse {
  kind: LoginUseKind;
  /** Whose it is (who signed in, or the organization's owner). */
  userId?: string;
  /** Nobody was recorded as signing in: `userId` is only the owner it falls to. */
  unrecorded?: true;
  /** The plan, when the login says. */
  plan?: LoginPlan;
}

export const LOGIN_USE_PREFIX = 'login-use:';
export const loginUseKey = (credentialKey: string) => `${LOGIN_USE_PREFIX}${credentialKey}`;

type UseStore = Pick<Store, 'kvGet' | 'kvSet' | 'kvDelete' | 'kvCompareAndSet' | 'listOrganizationMemberships' | 'organizationMembership'
  | 'userDisplayName'>;

/** The organization's owner: the first, but an account before the local user
 * (`me`) an installation had before it had accounts. */
export async function organizationOwnerId(store: Pick<Store, 'listOrganizationMemberships' | 'userDisplayName'>, organizationId: string): Promise<string | undefined> {
  const owners = (await store.listOrganizationMemberships(organizationId)).filter((member) => member.role === 'owner');
  if (owners.length > 1) for (const owner of owners) if (await store.userDisplayName(owner.userId)) return owner.userId;
  return owners[0]?.userId;
}

/** What a login (or this machine's own sign-in) is now; undefined for an API key. */
export async function loginUse(store: UseStore, credential: Pick<Credential, 'key' | 'kind' | 'provider' | 'configHome' | 'modelProvider'>,
  organizationId: string): Promise<LoginUse | undefined> {
  if (credential.kind === 'key') return undefined;
  const record = await kvJson<LoginUseRecord>(store, loginUseKey(credential.key));
  const plan = loginPlan({ provider: credential.provider, home: credential.configHome,
    ...(credential.modelProvider ? { modelProvider: credential.modelProvider } : {}) });
  const userId = record?.userId ?? await organizationOwnerId(store, organizationId);
  return { kind: record?.kind === 'team' && !(plan && !plan.shared) ? 'team' : 'personal',
    ...(userId ? { userId } : {}), ...(record?.userId ? {} : { unrecorded: true as const }), ...(plan ? { plan } : {}) };
}

/** Whose personal login a credential key is, by its record alone (the quota scheduler). */
export async function personalLoginOwner(store: Pick<Store, 'kvGet'>, credentialKey: string): Promise<string | undefined> {
  const record = await kvJson<LoginUseRecord>(store, loginUseKey(credentialKey));
  return record?.kind === 'personal' ? record.userId : undefined;
}

/** Whether a turn acting for `person` (nobody: an Avatār's) may run on a login
 * of `organizationId`, in that organization. */
async function mayUse(store: Store, use: LoginUse | undefined, organizationId: string, person: string | undefined): Promise<boolean> {
  if (!use || use.kind === 'team') return true;
  // A self-hosted installation nobody has signed in to has one user: its operator.
  if (!use.userId) return !store.hosted && !(await store.listOrganizationMemberships(organizationId)).length;
  // Someone who lost access here acts for nobody here: minting the turn's
  // token refuses (TokenAuthority), so whose it is decides. An operator who
  // signed one in for themselves need not be a member.
  return person === use.userId;
}

/** What one person's turns (nobody's: an Avatār's) may run on in one organization. */
export interface PersonCredentials {
  person?: string;
  /** Every credential the organization holds, whoever may use it: what decides
   * which are on by default and which model vendors it knows. */
  all: Credential[];
  /** Those this person's turns may use, whatever the policy says. */
  usable: Credential[];
  /** Logins of this person's own in their other organizations, switched on there. */
  elsewhere: Credential[];
  /** Other people's personal logins here. */
  others: Array<{ credential: Credential; userId?: string }>;
}

export interface LoginUseDeps { store: Store; configHomes?: ConfigHomeManager; broker?: CredentialBroker }

export async function personCredentials(deps: LoginUseDeps, organizationId: string, person: string | undefined): Promise<PersonCredentials> {
  const { store } = deps;
  const all = enumerateCredentials(await gatherCredentialSources({ ...deps, organizationId }));
  const usable: Credential[] = [];
  const others: PersonCredentials['others'] = [];
  for (const credential of all) {
    const use = await loginUse(store, credential, organizationId);
    if (await mayUse(store, use, organizationId, person)) usable.push(credential);
    else others.push({ credential, ...(use?.userId ? { userId: use.userId } : {}) });
  }
  return { ...(person ? { person } : {}), all, usable, others,
    elsewhere: person ? await loginsElsewhere(deps, organizationId, person) : [] };
}

/** A person's personal logins in the other organizations they belong to now. */
async function loginsElsewhere(deps: LoginUseDeps, organizationId: string, person: string): Promise<Credential[]> {
  const { store, configHomes } = deps;
  if (!configHomes || !(await store.organizationMembership(organizationId, person))) return [];
  const out: Credential[] = [];
  for (const other of await store.listOrganizations(person)) {
    if (other.id === organizationId) continue;
    // Only its stored logins: no API key, and nothing of this machine's own, goes with a person.
    const logins = enumerateCredentials({ organizationId: other.id, logins: configHomes.list(other.id), ambient: {}, envKeys: {}, handles: [] });
    const own: Credential[] = [];
    for (const login of logins) {
      const use = await loginUse(store, login, other.id);
      if (use?.kind === 'personal' && use.userId === person && await mayUse(store, use, other.id, person)) own.push(login);
    }
    // One switched off where it lives is off everywhere.
    if (own.length) out.push(...resolveCredentials(own, { global: (await readPolicyLayers((key) => store.kvGet(key), { organizationId: other.id })).global })
      .map((credential) => ({ ...credential, elsewhere: other.id })));
  }
  return out;
}

/**
 * The credentials a turn may run on, best first: the organization's own that
 * `serves` accepts and this person may use; only when there are none, their
 * own logins elsewhere. So an organization that brought its own accounts keeps
 * its work on them, and a person's plan is never spent beside them.
 */
export function turnCredentials(credentials: PersonCredentials, layers: { global?: CredPolicy; project?: CredPolicy; task?: CredPolicy },
  serves: (credential: Credential) => boolean): Credential[] {
  const usable = new Set(credentials.usable.map((credential) => credential.key));
  // Defaults come from everything the organization holds: someone else's
  // personal login must not switch on an API key nobody switched on.
  const own = resolveCredentials(credentials.all, layers).filter((credential) => usable.has(credential.key) && serves(credential));
  return own.length ? own : resolveCredentials(credentials.elsewhere, layers).filter(serves);
}

/** Whose personal logins would serve the turn if they were this person's (and
 * none of their own would): at most three. */
export function personalOwners(credentials: PersonCredentials, serves: (credential: Credential) => boolean): string[] {
  return [...new Set(credentials.others.filter(({ credential }) => serves(credential)).map(({ userId }) => userId ?? ''))].slice(0, 3);
}

/** May a turn acting for `person` run on this leased home or key, here? The
 * check made again just before a turn spends it. */
export function allowedHere(credentials: PersonCredentials, matches: (credential: Credential) => boolean): Credential | undefined {
  return [...credentials.usable, ...credentials.elsewhere].find(matches);
}

// ── Records ─────────────────────────────────────────────────────────────────

/** How long a record without a login is someone's sign-in about to start,
 * rather than what a removed login left. */
const CLAIM_MS = 60_000;

/** A new login's sign-in starts: it is at once its person's, so it is never
 * anyone else's between the sign-in and `settleLoginUse`. One already there
 * keeps its record. False: someone else is just starting one of this name. */
export async function claimLogin(store: UseStore, key: string, userId: string | undefined, login: { exists: boolean; choice?: LoginUseKind }): Promise<boolean> {
  let claimed = true;
  await kvUpdate<LoginUseRecord>(store, loginUseKey(key), (prev) => {
    claimed = true;
    if (login.exists && !(prev?.signingIn && prev.userId === userId)) return prev;
    if (!login.exists && prev && prev.userId !== userId && Date.now() - prev.at < CLAIM_MS) { claimed = false; return prev; }
    return { kind: 'personal', ...(userId ? { userId } : {}), at: Date.now(), source: 'sign-in',
      signingIn: login.choice ? { choice: login.choice } : {} };
  });
  return claimed;
}

/** A first sign-in finished: personal, unless its person said it is the
 * organization's team plan and its plan does not say it is for one person. */
export async function settleLoginUse(store: UseStore, key: string, plan: LoginPlan | undefined): Promise<void> {
  if (!(await kvJson<LoginUseRecord>(store, loginUseKey(key)))?.signingIn) return;
  await kvUpdate<LoginUseRecord>(store, loginUseKey(key), (prev) => {
    if (!prev?.signingIn) return prev;
    const { signingIn, ...rest } = prev;
    const kind = signingIn.choice === 'team' && !(plan && !plan.shared) ? 'team' : 'personal';
    return { ...rest, kind, at: Date.now() };
  });
}

export async function setLoginUse(store: UseStore, key: string, kind: LoginUseKind, userId: string | undefined): Promise<void> {
  await kvUpdate<LoginUseRecord>(store, loginUseKey(key), () => ({ kind, ...(userId ? { userId } : {}), at: Date.now(), source: 'set' }));
}

export async function moveLoginUse(store: UseStore, from: string, to: string): Promise<void> {
  const raw = await store.kvGet(loginUseKey(from));
  if (raw === undefined || from === to) return;
  await store.kvSet(loginUseKey(to), raw);
  await store.kvDelete(loginUseKey(from));
}

export async function forgetLoginUse(store: UseStore, key: string): Promise<void> {
  await store.kvDelete(loginUseKey(key));
}

/** Every stored login of an organization, signed in or not, with its key. */
export function storedLogins(configHomes: ConfigHomeManager | undefined, organizationId: string): Credential[] {
  return (configHomes?.list(organizationId) ?? []).filter((login) => login.provider && login.account).map((login) => ({
    key: loginKey(organizationId, login.provider, login.account), provider: login.provider, kind: 'login' as const,
    label: `${login.provider}:${login.account}`, account: login.account, configHome: login.path,
    ...(login.modelProvider ? { modelProvider: login.modelProvider } : {}),
  }));
}
