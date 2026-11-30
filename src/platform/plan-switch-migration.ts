import { planFlag } from '../agent/provider-registry.js';
import type { CredentialBroker } from '../autonomy/broker.js';
import type { ConfigHomeManager } from '../autonomy/config-homes.js';
import type { Store } from '../store/db.js';
import { enumerateCredentials } from './credentials.js';
import { gatherCredentialSources } from './credential-sources.js';
import { setRolloutStage } from './early-access.js';

/**
 * Kimi Code plan keys ran in OpenCode with no switch until task #1098 put them
 * behind `kimi-code-login`, which ships off. So that the deploy does not stop
 * work people already run, this runs once, at the first boot with the switch:
 * if the installation holds any credential that switch governs (a Kimi Code
 * key or login, in any organization), the switch is turned on, and the audit
 * log says why. Otherwise it stays off. Either way it never runs again, so the
 * operator's later choice stands.
 */
const MARKER = 'migration:kimi-code-login-kept';
const FLAG = 'kimi-code-login';
export const KIMI_CODE_MIGRATION_PRINCIPAL = 'system:plan-switch-migration';

export interface KimiCodeMigration {
  /** False when it had already run. */
  ran: boolean;
  turnedOn: boolean;
  /** The credentials found, by organization (credential keys, never values). */
  credentials: { organizationId: string; key: string }[];
}

export async function keepKimiCodeRunning(deps: {
  store: Store; broker?: CredentialBroker; configHomes?: ConfigHomeManager;
}): Promise<KimiCodeMigration> {
  const { store } = deps;
  if (await store.kvGet(MARKER)) return { ran: false, turnedOn: false, credentials: [] };
  const credentials: KimiCodeMigration['credentials'] = [];
  for (const organization of await store.listOrganizations()) {
    const sources = await gatherCredentialSources({ ...deps, organizationId: organization.id });
    for (const credential of enumerateCredentials(sources))
      if (planFlag(credential) === FLAG) credentials.push({ organizationId: organization.id, key: credential.key });
  }
  const turnedOn = credentials.length > 0;
  if (turnedOn) {
    await setRolloutStage(store, FLAG, 'on');
    await store.appendAudit({ principalId: KIMI_CODE_MIGRATION_PRINCIPAL, action: 'feature-flag.stage', detail: {
      flag: FLAG, stage: 'on',
      reason: `Kimi Code ran without a switch before ${FLAG} existed, and this installation holds `
        + `${credentials.length} Kimi Code credential${credentials.length === 1 ? '' : 's'}: turned on so the deploy stops nothing. `
        + 'The operator may turn it off in Installation → Early access.',
      organizations: [...new Set(credentials.map((credential) => credential.organizationId))],
      credentials: credentials.map((credential) => credential.key),
    } });
  }
  await store.kvSet(MARKER, JSON.stringify({ at: Date.now(), turnedOn, credentials: credentials.length }));
  return { ran: true, turnedOn, credentials };
}
