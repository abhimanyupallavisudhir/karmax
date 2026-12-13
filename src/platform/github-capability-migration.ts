/**
 * The github tool (wiki features/github-tool) added GitHub capabilities to the
 * built-in levels: `github:issues:write`, `github:pulls:write` and
 * `github:releases:write` to Developer and Maintainer, and the whole `github:*`
 * family (it was `github:actions:*`) to Administrator and Super-administrator.
 * People's untouched built-in profiles upgrade at boot (`SHIPPED_BUILTIN_PROFILES`),
 * but a task's grant is stored as the capabilities its level had when it was
 * granted (`_authorization`, `_agentAuthorization`). So every Authorizer and task
 * granted before lacked what its level holds now, and could no longer grant that
 * level: an Authorizer was found unable to approve a held Maintainer task, and the
 * request fell back to people (canary, Deploy run 49095669411, 2026-12-13).
 *
 * This gives each stored level grant from before what its level gained, once:
 * - Developer and Maintainer grants holding `github:actions:read`: the three.
 * - Administrator, Super-administrator and God grants holding all of
 *   `github:actions:*`: `github:*`, except `github:admin` (irreversible) for a
 *   grant that holds irreversible capabilities back (a task without a computer),
 *   which holds it back too.
 * A grant whose level was narrowed when it was made (`profileAttenuated`) is left
 * as it is: its grantor chose less than the level. What each task gains is still
 * bounded at every turn by its grantor now (personGrantNow, avatarAuthorizationCapabilities).
 * Finished tasks are left alone. What it changed is kept at the marker key.
 */
import { allows, type Capability } from './capabilities.js';
import type { Store } from '../store/db.js';

export const GITHUB_CAPABILITY_MIGRATION_KEY = 'migration:github-tool-capabilities:v1';

/** What the github tool added to the Developer workspace defaults (and so to Developer and Maintainer). */
export const GITHUB_TOOL_DEFAULTS: Capability[] = ['github:issues:write', 'github:pulls:write', 'github:releases:write'];
const PROJECT_LEVELS = new Set(['developer', 'maintainer']);
const ORGANIZATION_LEVELS = new Set(['administrator', 'superadmin', 'god']);
const IRREVERSIBLE_GITHUB: Capability = 'github:admin';

interface StoredGrant {
  level?: string;
  capabilities?: unknown;
  profileAttenuated?: boolean;
  heldBack?: unknown;
}

export interface GithubCapabilityMigrationReport {
  at: number;
  /** Each grant it upgraded: the task, which of its agents (`main` for the task's own grant), and what it added. */
  upgraded: Array<{ taskId: string; agent: string; added: Capability[] }>;
  failures: string[];
}

/** A stored grant with what its level gained since, or undefined when it needs nothing. Pure. */
export function upgradedGrant<T extends StoredGrant>(grant: T | undefined): { grant: T; added: Capability[] } | undefined {
  if (!grant || typeof grant !== 'object' || !Array.isArray(grant.capabilities) || grant.profileAttenuated) return undefined;
  const caps = grant.capabilities.map(String);
  const level = String(grant.level ?? '');
  let wanted: Capability[] = [];
  let heldBack: Capability[] | undefined;
  if (PROJECT_LEVELS.has(level) && allows(caps, 'github:actions:read')) wanted = GITHUB_TOOL_DEFAULTS;
  else if (ORGANIZATION_LEVELS.has(level) && allows(caps, 'github:actions:read') && allows(caps, 'github:actions:write')) {
    const held = Array.isArray(grant.heldBack) ? grant.heldBack.map(String) : undefined;
    if (held) {
      // It holds irreversible capabilities back: the new irreversible one too.
      wanted = [...GITHUB_TOOL_DEFAULTS, 'github:settings:write'];
      if (!held.includes(IRREVERSIBLE_GITHUB)) heldBack = [...held, IRREVERSIBLE_GITHUB];
    } else wanted = ['github:*'];
  }
  const added = wanted.filter((capability) => !allows(caps, capability));
  if (!added.length && !heldBack) return undefined;
  return { grant: { ...grant, capabilities: [...caps, ...added], ...(heldBack ? { heldBack } : {}) }, added };
}

/** Run it once; later boots return undefined. A failure leaves it unmarked, so the next boot finishes it (it is idempotent). */
export async function upgradeStoredGithubGrants(store: Store): Promise<GithubCapabilityMigrationReport | undefined> {
  if (await store.kvGet(GITHUB_CAPABILITY_MIGRATION_KEY)) return undefined;
  const report: GithubCapabilityMigrationReport = { at: Date.now(), upgraded: [], failures: [] };
  for (const task of await store.tasksWhoseParamsMention('github:actions:')) {
    if (['done', 'cancelled', 'failed'].includes(task.lastView?.status ?? '')) continue;
    try {
      const patch: Record<string, unknown> = {};
      const own = upgradedGrant(task.params?._authorization as StoredGrant | undefined);
      if (own) {
        patch._authorization = own.grant;
        report.upgraded.push({ taskId: task.id, agent: 'main', added: own.added });
      }
      const agents = task.params?._agentAuthorization;
      if (agents && typeof agents === 'object' && !Array.isArray(agents)) {
        const next = { ...(agents as Record<string, StoredGrant>) };
        for (const [agent, grant] of Object.entries(next)) {
          const upgraded = upgradedGrant(grant);
          if (!upgraded) continue;
          next[agent] = upgraded.grant;
          report.upgraded.push({ taskId: task.id, agent, added: upgraded.added });
        }
        if (report.upgraded.some((entry) => entry.taskId === task.id && entry.agent !== 'main')) patch._agentAuthorization = next;
      }
      if (Object.keys(patch).length) await store.patchTaskParams(task.id, patch);
    } catch (error) {
      report.failures.push(`${task.id}: ${(error as Error).message}`);
    }
  }
  if (!report.failures.length) await store.kvSet(GITHUB_CAPABILITY_MIGRATION_KEY, JSON.stringify(report));
  return report;
}
