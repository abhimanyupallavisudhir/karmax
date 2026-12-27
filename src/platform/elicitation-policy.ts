/**
 * Who answers an app's questions (MCP elicitation) for one app account — its
 * answer policy, set by whoever owns the account (wiki features/mcp-elicitation
 * § Answer policy):
 * - `ask`: the person (or, for a project's account, its maintainers) answers
 *   on the card. The default — but for an autonomous project's own account
 *   (or one of a project of an autonomous organization), `avatar`: nobody is
 *   there to answer (wiki features/autonomous-projects).
 * - `avatar`: the project's Authorizer decides, when it approves requests
 *   (src/platform/judge.ts); people may still answer first. Without one, it asks.
 * - `auto`: tavya accepts at once with the server's defaults (and a required
 *   choice's narrowest approval: `automaticAnswer`).
 * Whatever the policy, a question only the person may answer (a page to visit,
 * a secret, personal data: `personOnly`) asks them.
 *
 * Kept at `mcp-answer-policy:<connectionId>` as `{policy, by, at}`; unset
 * reads as `ask` with `set: false`, which is what lets a card offer
 * "Always allow" until someone has chosen.
 */
import type { Store } from '../store/db.js';
import { CONNECTION_PREFIX } from '../integrations/connection-requests.js';
import { AUTONOMY_KEY } from '../domain/autonomous-projects.js';

export const ELICITATION_POLICIES = ['ask', 'avatar', 'auto'] as const;
export type ElicitationPolicy = typeof ELICITATION_POLICIES[number];

export interface ElicitationPolicyRecord {
  policy: ElicitationPolicy;
  /** Never chosen: the default, and a card may offer "Always allow". */
  set: boolean;
  /** Who chose it (`user:<id>`, or an agent's principal for a tightening). */
  by?: string;
  at?: number;
}

const key = (connectionId: string) => `mcp-answer-policy:${connectionId}`;

/** How strict each is: a change towards a looser one needs a person. */
const STRICTNESS: Record<ElicitationPolicy, number> = { ask: 2, avatar: 1, auto: 0 };
export function loosens(from: ElicitationPolicy, to: ElicitationPolicy): boolean {
  return STRICTNESS[to] < STRICTNESS[from];
}

export function isElicitationPolicy(value: unknown): value is ElicitationPolicy {
  return typeof value === 'string' && (ELICITATION_POLICIES as readonly string[]).includes(value);
}

/** Whether an account is a project's own, in a project that runs itself
 * (it, or its organization, is autonomous). */
async function autonomousAccount(store: Pick<Store, 'kvGet'> & Partial<Pick<Store, 'getProject' | 'organizationCoordinatorProject'>>,
  connectionId: string): Promise<boolean> {
  let projectId: string | undefined;
  try { projectId = (JSON.parse((await store.kvGet(CONNECTION_PREFIX + connectionId)) ?? '{}') as { ownerProjectId?: string }).ownerProjectId; }
  catch { return false; }
  if (!projectId) return false;
  return await runsItself(store, projectId) || await organizationRunsItself(store, projectId);
}

/** Whether `projectId`'s organization runs itself (its CEO project's autonomy, organization-wide): its projects' unset answer policies are already its judge's. */
export async function organizationRunsItself(store: Pick<Store, 'kvGet'> & Partial<Pick<Store, 'getProject' | 'organizationCoordinatorProject'>>,
  projectId: string): Promise<boolean> {
  const organizationId = (await store.getProject?.(projectId))?.organizationId;
  const ceo = organizationId ? await store.organizationCoordinatorProject?.(organizationId) : undefined;
  const raw = ceo && await runsItself(store, ceo.id) ? await store.kvGet(AUTONOMY_KEY(ceo.id)) : undefined;
  try { return !!raw && (JSON.parse(raw) as { scope?: string }).scope === 'organization'; } catch { return false; }
}

/**
 * Whether a project runs itself: its Autonomy table is Full (phase 4: an autonomous project is its table's Full preset,
 * wiki features/autonomous-projects). Before the migration stores its table, its record (kv autonomy:project:<id>) says.
 */
export async function runsItself(store: Pick<Store, 'kvGet'>, projectId: string): Promise<boolean> {
  const table = await store.kvGet(`autonomy-table:project:${projectId}`);
  if (table !== undefined) { try { const value = JSON.parse(table) as { preset?: string; inherit?: boolean }; return value.preset === 'full' && !value.inherit; } catch { return false; } }
  return !!(await store.kvGet(AUTONOMY_KEY(projectId)));
}

export async function elicitationPolicy(store: Pick<Store, 'kvGet'> & Partial<Pick<Store, 'getProject' | 'organizationCoordinatorProject'>>,
  connectionId: string): Promise<ElicitationPolicyRecord> {
  const raw = await store.kvGet(key(connectionId));
  if (!raw) return { policy: (await autonomousAccount(store, connectionId)) ? 'avatar' : 'ask', set: false };
  try {
    const record = JSON.parse(raw) as Partial<ElicitationPolicyRecord>;
    if (isElicitationPolicy(record.policy)) return { policy: record.policy, set: true, ...(record.by ? { by: record.by } : {}), ...(record.at ? { at: record.at } : {}) };
  } catch { /* unreadable: the default */ }
  return { policy: 'ask', set: false };
}

export async function setElicitationPolicy(store: Pick<Store, 'kvSet' | 'appendAudit'>, input: {
  connectionId: string; organizationId: string; policy: ElicitationPolicy; by: string; from: ElicitationPolicy;
}): Promise<ElicitationPolicyRecord> {
  const record = { policy: input.policy, by: input.by, at: Date.now() };
  await store.kvSet(key(input.connectionId), JSON.stringify(record));
  await store.appendAudit({ principalId: input.by, action: 'mcp.elicitation.policy', scopeKey: input.organizationId,
    detail: { connectionId: input.connectionId, from: input.from, to: input.policy } });
  return { ...record, set: true };
}

/** In words, for a card, a tooltip or a refusal. */
export const ELICITATION_POLICY_LABELS: Record<ElicitationPolicy, string> = {
  ask: 'Ask me', avatar: 'Let the Authorizer decide', auto: 'Approve automatically',
};
