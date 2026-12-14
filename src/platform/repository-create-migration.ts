/**
 * `repository:create` (wiki features/github-tool § Creating a repository)
 * joined the Developer workspace defaults, so Developer and Maintainer hold it.
 * Untouched built-in profiles upgrade at boot (`SHIPPED_BUILTIN_PROFILES`); this
 * gives it, once, to what that cannot reach:
 * - a customized Developer or Maintainer level, at any scope (installation,
 *   organization, project): it predates the capability, so nobody chose to
 *   leave it out;
 * - each unfinished task's stored Developer or Maintainer grant
 *   (`_authorization`, `_agentAuthorization`), which is the level as it was
 *   granted: without it an Authorizer granted before could no longer grant a
 *   Developer task (as after the github tool, github-capability-migration.ts).
 *   A grant narrowed when it was made (`profileAttenuated`) is left as it is.
 * Custom roles (`role_…`) were composed capability by capability; they are left
 * as their admin made them. Once it has run (the marker), it never runs again,
 * so an admin who then removes `repository:create` from a level keeps it
 * removed. It is idempotent until then: a failure leaves the marker unset and
 * the next boot adds only what is still missing.
 */
import { allows, type Capability } from './capabilities.js';
import type { Store } from '../store/db.js';

export const REPOSITORY_CREATE_MIGRATION_KEY = 'migration:repository-create:v1';
const CREATE: Capability = 'repository:create';
const LEVELS = ['developer', 'maintainer'];

interface StoredGrant {
  level?: string;
  capabilities?: unknown;
  profileAttenuated?: boolean;
}

export interface RepositoryCreateMigrationReport {
  at: number;
  /** Customized levels it gave the capability: their scope and id. */
  profiles: Array<{ scopeKey: string; id: string }>;
  /** Task grants it gave the capability: the task and which agent (`main` for the task's own). */
  grants: Array<{ taskId: string; agent: string }>;
  failures: string[];
}

/** A stored grant with `repository:create`, or undefined when it needs none (or must keep none). Pure. */
export function grantWithRepositoryCreate<T extends StoredGrant>(grant: T | undefined): T | undefined {
  if (!grant || typeof grant !== 'object' || !Array.isArray(grant.capabilities) || grant.profileAttenuated) return undefined;
  if (!LEVELS.includes(String(grant.level ?? ''))) return undefined;
  const capabilities = grant.capabilities.map(String);
  if (allows(capabilities, CREATE)) return undefined;
  return { ...grant, capabilities: [...capabilities, CREATE] };
}

/** Run it once; later boots return undefined. */
export async function addRepositoryCreate(store: Store): Promise<RepositoryCreateMigrationReport | undefined> {
  if (await store.kvGet(REPOSITORY_CREATE_MIGRATION_KEY)) return undefined;
  const report: RepositoryCreateMigrationReport = { at: Date.now(), profiles: [], grants: [], failures: [] };
  for (const profile of await store.listAuthorizationProfiles() as Array<{ scopeKey: string; id: string; capabilities?: unknown }>) {
    if (!LEVELS.includes(profile.id) || !Array.isArray(profile.capabilities) || allows(profile.capabilities.map(String), CREATE)) continue;
    try {
      const { scopeKey, ...stored } = profile;
      await store.setAuthorizationProfile(scopeKey, { ...stored, capabilities: [...(profile.capabilities as Capability[]), CREATE] });
      report.profiles.push({ scopeKey, id: profile.id });
    } catch (error) { report.failures.push(`${profile.scopeKey}/${profile.id}: ${(error as Error).message}`); }
  }
  const seen = new Set<string>();
  for (const level of LEVELS) for (const task of await store.tasksWhoseParamsMention(`"level":"${level}"`)) {
    if (seen.has(task.id) || ['done', 'cancelled', 'failed'].includes(task.lastView?.status ?? '')) continue;
    seen.add(task.id);
    try {
      const patch: Record<string, unknown> = {};
      const own = grantWithRepositoryCreate(task.params?._authorization as StoredGrant | undefined);
      if (own) {
        patch._authorization = own;
        report.grants.push({ taskId: task.id, agent: 'main' });
      }
      const agents = task.params?._agentAuthorization;
      if (agents && typeof agents === 'object' && !Array.isArray(agents)) {
        const next = { ...(agents as Record<string, StoredGrant>) };
        let changed = false;
        for (const [agent, grant] of Object.entries(next)) {
          const upgraded = grantWithRepositoryCreate(grant);
          if (!upgraded) continue;
          next[agent] = upgraded;
          changed = true;
          report.grants.push({ taskId: task.id, agent });
        }
        if (changed) patch._agentAuthorization = next;
      }
      if (Object.keys(patch).length) await store.patchTaskParams(task.id, patch);
    } catch (error) {
      report.failures.push(`${task.id}: ${(error as Error).message}`);
    }
  }
  if (!report.failures.length) await store.kvSet(REPOSITORY_CREATE_MIGRATION_KEY, JSON.stringify(report));
  return report;
}
