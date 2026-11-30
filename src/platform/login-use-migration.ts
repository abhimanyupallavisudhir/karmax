import fs from 'node:fs';
import type { ConfigHomeManager } from '../autonomy/config-homes.js';
import type { Store } from '../store/db.js';
import { kvJson } from '../scheduling/state.js';
import { taskPerson } from './acting-person.js';
import { enumerateCredentials, type Credential } from './credentials.js';
import { gatherCredentialSources } from './credential-sources.js';
import { loginUseKey, organizationOwnerId, storedLogins, type LoginUseRecord } from './login-use.js';

/** The kv record of the migration. */
export const LOGIN_USE_MIGRATION_KEY = 'migration:login-use:v1';
/** A login's home is made by the request that starts its sign-in. */
const SAME_REQUEST_MS = 60_000;
/** "Using a login today". */
const USING_MS = 30 * 86_400_000;

export interface LoginUseMigration {
  logins: number;
  /** By how each login's person was found: the audit log's sign-in request,
   * the organization's owner, or nobody (an organization without one). */
  by: { signIn: number; owner: number; nobody: number };
  /** Organizations where, in the last 30 days, turns ran on a login that was
   * not their person's: whom this changes things for. */
  shared: SharedLogins[];
}

/** An organization's use of logins: whose turns ran on any (`people`), whose
 * on someone else's (`onOthers`), and whether any for nobody did (an Avatār's
 * or the platform's: `nobody`). */
export interface SharedLogins { organizationId: string; people: string[]; onOthers: string[]; nobody: boolean }

/**
 * Once, at boot: every login there is becomes personal (wiki
 * features/personal-logins), its person whoever added it. Nobody was recorded,
 * but every request to sign in is in the audit log with its person, and it
 * made the login's home: the request made as that home was. Else, the one
 * person who ever signed a login in there; else the organization's owner. A
 * team plan is made personal too: its person makes it the organization's
 * again with one control.
 */
export async function migrateLoginUse(deps: { store: Store; configHomes: ConfigHomeManager; log?: (line: string) => void }): Promise<LoginUseMigration | undefined> {
  const { store, configHomes } = deps;
  if (await store.kvGet(LOGIN_USE_MIGRATION_KEY)) return undefined;
  const result: LoginUseMigration = { logins: 0, by: { signIn: 0, owner: 0, nobody: 0 }, shared: [] };
  for (const { id: organizationId } of await store.listOrganizations()) {
    const ambient = enumerateCredentials(await gatherCredentialSources({ organizationId })).filter((credential) => credential.kind === 'ambient');
    const logins: Credential[] = [...storedLogins(configHomes, organizationId), ...ambient];
    if (!logins.length) continue;
    const requests = await store.loginSignInRequests(organizationId);
    const people = [...new Set(requests.map((request) => request.userId))];
    const owner = await organizationOwnerId(store, organizationId);
    for (const login of logins) {
      if (await kvJson<LoginUseRecord>(store, loginUseKey(login.key))) continue;
      const added = login.kind !== 'login' ? undefined : addedBy(login.configHome, requests) ?? (people.length === 1 ? people[0] : undefined);
      const userId = added ?? owner;
      await store.kvClaim(loginUseKey(login.key), JSON.stringify({ kind: 'personal', ...(userId ? { userId } : {}),
        at: Date.now(), source: 'migration' } satisfies LoginUseRecord));
      result.logins++;
      result.by[added ? 'signIn' : owner ? 'owner' : 'nobody']++;
    }
  }
  result.shared = await sharedLogins(store);
  await store.appendAudit({ principalId: 'system:logins', action: 'logins.made-personal', detail: { ...result } });
  await store.kvSet(LOGIN_USE_MIGRATION_KEY, JSON.stringify({ at: new Date().toISOString(), ...result }));
  if (result.logins) deps.log?.(`Logins: ${result.logins} made personal (${result.by.signIn} by who signed in, ${result.by.owner} by the organization's owner); `
    + `${result.shared.length} organization(s) had turns on someone else's`);
  return result;
}

/** Who made the sign-in request that made this home. */
function addedBy(home: string | undefined, requests: Array<{ userId: string; at: number }>): string | undefined {
  let made = 0;
  try { made = home ? fs.statSync(home).birthtimeMs : 0; } catch { /* unknown */ }
  if (!made) return undefined;
  const nearest = requests.map((request) => ({ ...request, apart: Math.abs(request.at - made) })).sort((a, b) => a.apart - b.apart)[0];
  return nearest && nearest.apart <= SAME_REQUEST_MS ? nearest.userId : undefined;
}

/** Organizations where turns ran on a login that was not their person's
 * since `since`. A login removed since counts as somebody else's only when
 * several people used it. */
export async function sharedLogins(store: Store, since = Date.now() - USING_MS): Promise<SharedLogins[]> {
  const out: SharedLogins[] = [];
  for (const { id: organizationId } of await store.listOrganizations()) {
    const people = new Set<string>(), onOthers = new Set<string>();
    const removed = new Map<string, Set<string>>();
    let nobody = false;
    for (const { taskId, account } of await store.tasksOnLogins(organizationId, since)) {
      const person = await taskPerson(store, taskId);
      if (!person) { nobody = true; continue; }
      people.add(person);
      const record = await kvJson<LoginUseRecord>(store, loginUseKey(account));
      if (!record) removed.set(account, (removed.get(account) ?? new Set()).add(person));
      else if (record.userId !== person) onOthers.add(person);
    }
    for (const users of removed.values()) if (users.size > 1) for (const person of users) onOthers.add(person);
    if (onOthers.size || nobody) out.push({ organizationId, people: [...people].sort(), onOthers: [...onOthers].sort(), nobody });
  }
  return out;
}
