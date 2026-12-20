import type { Client } from '@temporalio/client';
import type { Store } from '../store/db.js';
import { claudeSignIn, type ConfigHomeManager } from '../autonomy/config-homes.js';
import type { CredentialNotice } from '../domain/types.js';
import type { ModelLoginAccount } from '../store/db.js';
import type { ProjectEventInput } from '../domain/project-events.js';
import { modelLoginHandle } from '../autonomy/model-logins.js';
import { MODEL_LOGIN_EXPIRING, MODEL_LOGIN_SIGNED_OUT, modelLoginEventKey, nextSignInChange, signInPhase, signInWarningAt } from '../domain/model-login-sign-in.js';
import type { CredentialBroker } from '../autonomy/broker.js';
import { makeCoordinatorActivities } from '../activities/coordinator.js';
import { enumerateCredentials, resolveCredentials } from '../platform/credentials.js';
import { gatherCredentialSources, readPolicyLayers } from '../platform/credential-sources.js';
import { credentialAliases } from './provider-registry.js';
import {
  cacheUsageReading,
  isUsagePollable,
  probeClaudeUsage,
  probeCodexUsage,
  usageProvesAvailable,
  type UsageResult,
} from './usage.js';

export interface CredentialHealthDeps {
  store: Store;
  client: Client;
  taskQueue: string;
  configHomes?: ConfigHomeManager;
  broker?: CredentialBroker;
}

const usageProbes = new Map<string, Promise<UsageResult>>();

/** Explicit Retry grants another attempt to automatically quarantined credentials.
 * A usage probe cannot be the gate: setup tokens and API keys have no usage API,
 * and an expired access-only probe cannot refresh the login it is checking.
 * Only enabled credentials in this task's policy are eligible. The coordinator's
 * atomic guard preserves manual disables and, unless the person retrying a
 * quota wait asks for it (`includeExhausted`), known quota-reset waits.
 */
export async function retryCredentials(
  deps: CredentialHealthDeps,
  task: { id: string; projectId: string },
  provider: string,
  options: { includeExhausted?: boolean } = {},
): Promise<void> {
  const organizationId = (await deps.store.getProject(task.projectId))?.organizationId ?? 'org_personal';
  const all = enumerateCredentials(await gatherCredentialSources({ ...deps, organizationId }));
  const layers = (await readPolicyLayers(async (key) => (await deps.store.kvGet(key)), {
    organizationId, projectId: task.projectId, taskId: task.id,
  }));
  const aliases = credentialAliases(provider);
  const eligible = resolveCredentials(all, layers).filter((credential) =>
    aliases.includes(credential.provider)
    || (credential.provider === 'opencode' && !!credential.modelProvider && aliases.includes(credential.modelProvider)));
  const coordinator = makeCoordinatorActivities(deps);
  const statuses = options.includeExhausted ? ['needs-attention', 'exhausted'] as const : ['needs-attention'] as const;
  for (const credential of eligible) {
    for (const onlyIfStatus of statuses) await coordinator.setAccountAvailability({
      accountId: credential.key, status: 'available', onlyIfStatus,
    });
  }
  // A turn parked because its policy could not be read waits on an allow-list
  // no credential matches: only reading the policy again frees it (WF-35).
  await coordinator.relistAccountLeases();
}

/**
 * Refresh native subscription health and reconcile stale automatic quarantines.
 * The module-level in-flight map coalesces concurrent Dashboard refreshes into
 * one provider process. Explicit task Retry uses retryCredentials instead.
 */
export async function refreshCredentialHealth(
  deps: CredentialHealthDeps,
  options: { organizationId?: string; only?: string; provider?: string } = {},
): Promise<Record<string, UsageResult>> {
  const organizationId = options.organizationId ?? 'org_personal';
  const credentials = enumerateCredentials(await gatherCredentialSources({
    configHomes: deps.configHomes,
    broker: deps.broker,
    organizationId,
  })).filter((credential) =>
    isUsagePollable(credential)
    && (!options.only || credential.key === options.only)
    && (!options.provider || credential.provider === options.provider));
  const out: Record<string, UsageResult> = {};

  await Promise.all(credentials.map(async (credential) => {
    const probeKey = `${organizationId}:${credential.key}`;
    let probe = usageProbes.get(probeKey);
    if (!probe) {
      const configHome = credential.kind === 'ambient' ? undefined : credential.configHome;
      probe = (credential.provider === 'codex'
        ? probeCodexUsage({ configHome })
        : probeClaudeUsage({ configHome }))
        .then(async (snapshot) => {
          // A check that fails keeps the numbers the last one read.
          await cacheUsageReading(deps.store, credential.key, snapshot);
          // The quota scheduler reads windows from readings it can line up with spend.
          if (snapshot.ok && 'kvCompareAndSet' in deps.store) {
            const { recordQuotaReading } = await import('../scheduling/state.js');
            for (const window of ['session', 'week'] as const) {
              const w = snapshot[window];
              if (w) await recordQuotaReading(deps.store as Parameters<typeof recordQuotaReading>[0], credential.key, window,
                { utilization: w.pct / 100, ...(w.resetAt ? { resetsAt: w.resetAt } : {}), at: snapshot.at }).catch(() => undefined);
            }
          }
          if (usageProvesAvailable(snapshot)) {
            // Clear only an automatic quarantine. The compare guard runs inside
            // the coordinator, so a racing user disable cannot be overwritten.
            await makeCoordinatorActivities({ client: deps.client, taskQueue: deps.taskQueue })
              .setAccountAvailability({
                accountId: credential.key,
                status: 'available',
                onlyIfStatus: 'needs-attention',
              })
              .catch(() => undefined);
          }
          return snapshot;
        })
        .finally(() => usageProbes.delete(probeKey));
      usageProbes.set(probeKey, probe);
    }
    out[credential.key] = await probe;
  }));
  return out;
}

/** How early a person is warned that a Claude sign-in will lapse (one rule: src/domain/model-login-sign-in.ts). */
export { SIGN_IN_WARNING_MS } from '../domain/model-login-sign-in.js';

const loginKey = (organizationId: string, provider: string, account: string) => organizationId === 'org_personal'
  ? `login:${provider}:${account}` : `login:${organizationId}:${provider}:${account}`;

/** Logins in an organization that only a person can restore. A Claude sign-in
 * lapses at a fixed moment set when it was made (its `refreshTokenExpiresAt`
 * never moves); past it the login is signed out, whether or not Claude Code
 * blanked its tokens (src/domain/model-login-sign-in.ts). */
export function credentialNotices(configHomes: ConfigHomeManager, organizationId: string, now = Date.now()): CredentialNotice[] {
  return configHomes.list(organizationId).flatMap((login): CredentialNotice[] => {
    if (login.provider !== 'claude' || !login.account) return [];
    const state = claudeSignIn(login.path);
    if (!state) return [];
    const reason = signInPhase(state, now);
    if (reason === 'ok') return [];
    return [{ kind: 'credential', credentialKey: loginKey(organizationId, login.provider, login.account), provider: login.provider,
      account: login.account, reason, expiresAt: state.expiresAt, handle: modelLoginHandle(organizationId, login.provider, login.account) }];
  });
}

/** When any of an organization's logins next changes phase (a warning starts, a sign-in ends). */
export function nextCredentialChange(configHomes: ConfigHomeManager, organizationId: string, now = Date.now()): number | undefined {
  let next: number | undefined;
  for (const login of configHomes.list(organizationId)) {
    if (login.provider !== 'claude' || !login.account) continue;
    const state = claudeSignIn(login.path);
    const at = state ? nextSignInChange(state, now) : undefined;
    if (at !== undefined && (next === undefined || at < next)) next = at;
  }
  return next;
}

/** The project event a notice is: one per login, phase and sign-in (its key),
 * at the moment the phase began, naming the login and what is known of its
 * account and signer. Nothing in it is secret. */
export function modelLoginEvent(organizationId: string, notice: CredentialNotice, record?: ModelLoginAccount,
  signerName?: string): ProjectEventInput {
  const handle = notice.handle ?? modelLoginHandle(organizationId, notice.provider, notice.account);
  const phase = notice.reason;
  return {
    type: phase === 'expiring' ? MODEL_LOGIN_EXPIRING : MODEL_LOGIN_SIGNED_OUT,
    key: modelLoginEventKey(handle, phase, notice.expiresAt),
    subject: handle,
    occurredAt: phase === 'expiring' ? signInWarningAt(notice.expiresAt) : notice.expiresAt,
    payload: {
      provider: notice.provider, account: notice.account, login: notice.credentialKey, phase,
      expiresAt: new Date(notice.expiresAt).toISOString(),
      ...(record?.accountEmail ? { accountEmail: record.accountEmail } : {}),
      ...(record?.accountOrganizationName ? { accountOrganization: record.accountOrganizationName } : {}),
      accountKnown: !!(record?.accountId && record.accountOrganizationId),
      ...(record?.signedInBy ? { signedInBy: record.signedInBy } : {}),
      ...(signerName ? { signedInByName: signerName } : {}),
    },
  };
}

/** Where a login's events go: its organization's CEO project, once per key (wiki features/events-and-automations § Model logins). */
export interface ModelLoginEvents {
  emit(organizationId: string, events: ProjectEventInput[]): Promise<unknown>;
}

/** Tell every organization's owners, critically, about logins they must sign in
 * to again; withdraw notices that no longer apply; send each phase's project
 * event (once: its key is unique in the database). Runs hourly, after logins,
 * and at the next moment a phase begins. Answers that moment. */
export async function notifyCredentialAttention(
  deps: { store: Store; configHomes?: ConfigHomeManager; events?: ModelLoginEvents },
  now = Date.now(),
  organizationIds?: string[],
): Promise<{ next?: number }> {
  if (!deps.configHomes) return {};
  const ids = organizationIds ?? (await deps.store.listOrganizations()).map((organization) => organization.id);
  let next: number | undefined;
  for (const organizationId of ids) {
    const owners = (await deps.store.listOrganizationMemberships(organizationId))
      .filter((membership) => membership.role === 'owner').map((membership) => membership.userId);
    const notices = credentialNotices(deps.configHomes, organizationId, now);
    await deps.store.syncCredentialInbox(organizationId, owners, notices, now);
    if (deps.events && notices.length) {
      const records = new Map((await deps.store.modelLoginAccounts(organizationId)).map((record) => [record.handle, record]));
      const events = await Promise.all(notices.map(async (notice) => {
        const record = records.get(notice.handle ?? '');
        const signer = record?.signedInBy ? await deps.store.userDisplayName(record.signedInBy).catch(() => undefined) : undefined;
        return modelLoginEvent(organizationId, notice, record, signer ?? undefined);
      }));
      await deps.events.emit(organizationId, events).catch((error) => console.error(`[credentials] model-login events for ${organizationId}:`, error));
    }
    const at = nextCredentialChange(deps.configHomes, organizationId, now);
    if (at !== undefined && (next === undefined || at < next)) next = at;
  }
  return next === undefined ? {} : { next };
}
