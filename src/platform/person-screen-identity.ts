/**
 * How the person-screen service lends an app that holds a person's identity (wiki features/simple-permissions,
 * features/person-computer-use): #1796's one identity request, site `app:<key>` with reason `app`. One yes (their
 * Authorizer's first, else theirs) lends the app to every task acting for them, on every computer, until they revoke
 * it in Profile → Agents (Lent to agents). An app only they may lend (the Terminal) asks them alone, saying why.
 */
import type { CredentialAccessRequest } from '../autonomy/vault-items.js';
import { VaultItems } from '../autonomy/vault-items.js';
import { appSite } from '../domain/person-screen.js';
import type { Store } from '../store/db.js';
import { lentSites } from './lent.js';
import type { ScreenIdentity } from './person-screen.js';

const APP = 'app:';

export interface ScreenIdentityDeps {
  store: Store;
  /** Send a new request to whoever decides it (KarmaxApi.routeCredentialRequest: the person's Authorizer, if they chose one). */
  route?(token: string, raised: CredentialAccessRequest): Promise<void>;
}

export function screenIdentity(deps: ScreenIdentityDeps): ScreenIdentity {
  return {
    // The apps this person lent, as the tavya app's policy names them (`app:thunderbird`).
    lent: async (owner) => (await lentSites(deps.store, owner)).map((s) => s.site).filter((site) => site.startsWith(APP)),
    borrow: async ({ token, taskId, projectId, organizationId, owner, app, why, personOnly, note }) => {
      const vault = new VaultItems(deps.store, undefined, undefined, organizationId, undefined, projectId);
      const out = await vault.requestSite({ taskId, projectId, owner, ...(why ? { why } : {}),
        site: { site: appSite(app.key), reason: 'app', from: app.name, ...(personOnly ? { personOnly: true as const } : {}), ...(note ? { note } : {}) } });
      if (out.status !== 'needs_approval') return out;
      if (out.raised && deps.route)
        await deps.route(token ?? '', out.raised).catch((error: unknown) =>
          console.warn(`[screen] could not route app request ${out.requestId} to the Authorizer:`, error instanceof Error ? error.message : error));
      return { status: 'needs_approval', requestId: out.requestId };
    },
  };
}
