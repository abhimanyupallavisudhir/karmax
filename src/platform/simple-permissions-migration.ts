/**
 * The move off Autonomy (wiki features/simple-permissions § Migration): once, at boot, idempotent until its marker is
 * written (a failure leaves it unset and the next boot retries; every step only adds what is missing or deletes).
 *
 * - Own-Chrome sites: every site a person's table allowed to open, every live "Allow once" of a site
 *   (`person-browser:site-ok:*`) and every site agents used in their browser in the last 30 days → lent to their tasks.
 * - "Approve all I hold": a person's Lending row Do → on in each of their organizations, else off; an organization's
 *   Lending Ask → its switch off, else on.
 * - A person's items their table let their own tasks reveal (Security Do at the item, or on the row) → reveal: auto.
 * - Budgets (one per task): an agent's own `budget`/`currency` inside a task (`_agentAuthorization`, an agent field's
 *   `authority`) dropped, its cards kept; people's approval budgets and their trail (`approval_budgets`,
 *   `approval_budget_ledger` rows) deleted.
 * - Then every table, card model, brake, pause, intent and site marker goes (`autonomy-table:*`, `autonomy:brake|breaches|money-used|paused:*`,
 *   `autonomy-card:*`, `autonomy-shortcut:*`, `person-browser:site-ok|lent|intent|spend-used:*`), with the tables' change history
 *   (`autonomy_changes` rows; the table itself stays: the schema only grows within a data epoch).
 *
 * Pending cards that only asked about an action are answered by `settleActionCards` (they need the gateway's cards).
 */
import { getDomain } from 'tldts';
import type { Store } from '../store/db.js';
import { lendSite } from './lent.js';
import { kvPersonalItems } from '../autonomy/vault-items.js';
import { autoApproveKey, autoApproveOrganizationKey } from '../domain/task-authorizer.js';
import type { McpElicitation, McpElicitations } from './mcp-elicitations.js';

export const SIMPLE_PERMISSIONS_MIGRATION_KEY = 'migration:simple-permissions:v1';
export const ACTION_CARDS_MIGRATION_KEY = 'migration:simple-permissions:cards:v1';
const USED_LATELY_MS = 30 * 24 * 3600_000;
/** Autonomy's own keys only: `autonomy:project:*` is an autonomous project's record (a different feature), and stays. */
const OLD_PREFIXES = ['autonomy-table:', 'autonomy:brake:', 'autonomy:breaches', 'autonomy:money-used:', 'autonomy:paused:', 'autonomy-card:',
  'autonomy-shortcut:', 'person-browser:site-ok:', 'person-browser:lent:',
  'person-browser:intent:', 'person-browser:spend-used:', 'person-browser:grant:', 'person-browser:asked:', 'person-browser:authorizer:'];

export interface SimplePermissionsReport {
  at: number;
  /** Sites lent, by where they came from (a site counted once, at its first source). */
  sites: { allowed: number; allowOnce: number; usedLately: number };
  people: number;
  approveAllOn: number;
  organizationsSwitchedOff: number;
  revealAuto: number;
  /** Agents' own budgets dropped (task id, agent, the budget it had). */
  agentBudgets: Array<{ taskId: string; agent: string; budget: number | null }>;
  /** Approval-budget rows deleted (agents' rows held only a colour's reference; people's a budget). */
  approvalBudgets: { budgets: number; ledger: number };
  deleted: number;
}

type Exception = { place?: { kind?: string; key?: string }; rows?: string[] | '*'; kinds?: string[]; cell?: string; by?: string };
type Table = { preset?: string; cells?: Record<string, string>; exceptions?: Exception[] };
const LENDING_DO = new Set(['full']);
const SECURITY_DO = new Set(['full']);
const ORG_LENDING_ASK = new Set(['careful', 'balanced']);

const siteOf = (key: string) => { const host = key.replace(/:\d+$/, '').toLowerCase(); return getDomain(host, { allowPrivateDomains: true }) ?? host; };
const parse = <T>(raw: string | undefined): T | undefined => { try { return raw ? JSON.parse(raw) as T : undefined; } catch { return undefined; } };
const covers = (exception: Exception, row: string) => exception.rows === '*' || (exception.rows ?? []).includes(row);

export async function migrateSimplePermissions(store: Store, now = Date.now()): Promise<SimplePermissionsReport | undefined> {
  if (await store.kvGet(SIMPLE_PERMISSIONS_MIGRATION_KEY)) return undefined;
  const report: SimplePermissionsReport = { at: now, sites: { allowed: 0, allowOnce: 0, usedLately: 0 }, people: 0, approveAllOn: 0,
    organizationsSwitchedOff: 0, revealAuto: 0, agentBudgets: [], approvalBudgets: { budgets: 0, ledger: 0 }, deleted: 0 };
  const lend = async (owner: string, key: string | undefined, by: string, kind: keyof SimplePermissionsReport['sites']) => {
    if (!key || key === '*' || !key.includes('.')) return;
    if (await lendSite(store, owner, siteOf(key), by, 'migration')) report.sites[kind]++;
  };

  // People's tables: allowed sites, Lending, reveals.
  for (const { key, value } of await store.kvEntries('autonomy-table:user:')) {
    const owner = key.slice('autonomy-table:user:'.length);
    const table = parse<Table>(value);
    if (!owner || !table) continue;
    report.people++;
    for (const exception of table.exceptions ?? []) {
      if (exception.place?.kind !== 'site' || exception.cell !== 'do') continue;
      if ((covers(exception, 'read') || covers(exception, 'sensitive')) && (!exception.kinds || exception.kinds.includes('open')))
        await lend(owner, exception.place.key, exception.by ?? `user:${owner}`, 'allowed');
    }
    const lendingDo = (table.cells?.lending ?? (LENDING_DO.has(table.preset ?? '') ? 'do' : 'ask')) === 'do';
    for (const organization of await store.listOrganizations(owner)) {
      if (lendingDo) { await store.kvSet(autoApproveKey(owner, organization.id), 'on'); report.approveAllOn++; }
      else await store.kvDelete(autoApproveKey(owner, organization.id));
    }
    const securityDo = (table.cells?.security ?? (SECURITY_DO.has(table.preset ?? '') ? 'do' : 'ask')) === 'do';
    const revealed = new Set((table.exceptions ?? []).filter((e) => e.place?.kind === 'item' && e.cell === 'do' && covers(e, 'security')).map((e) => e.place!.key!));
    if (securityDo || revealed.size) report.revealAuto += await revealAuto(store, owner, (id) => securityDo || revealed.has(id));
  }
  // An organization's Lending Ask: its members' "Approve all I hold" does not apply there.
  for (const { key, value } of await store.kvEntries('autonomy-table:organization:')) {
    const organizationId = key.slice('autonomy-table:organization:'.length);
    const table = parse<Table>(value);
    if (!organizationId || !table) continue;
    const ask = (table.cells?.lending ?? (ORG_LENDING_ASK.has(table.preset ?? '') ? 'ask' : 'authorizer')) === 'ask';
    if (ask) { await store.kvSet(autoApproveOrganizationKey(organizationId), 'disabled'); report.organizationsSwitchedOff++; }
    else await store.kvDelete(autoApproveOrganizationKey(organizationId));
  }
  // A browser's own site rules from before Autonomy (an installation that never moved to it): its allowed sites are lent.
  for (const { key, value } of await store.kvEntries('person-browser:settings:')) {
    const owner = key.slice('person-browser:settings:'.length);
    const sites = parse<{ sites?: Record<string, { access?: string; by?: string }> }>(value)?.sites ?? {};
    for (const [site, rule] of Object.entries(sites)) if (rule?.access === 'allowed') await lend(owner, site, rule.by ?? `user:${owner}`, 'allowed');
    // Only who sees the browser stays in its record.
    const sharing = parse<{ sharing?: unknown }>(value)?.sharing;
    await store.kvSet(key, JSON.stringify(sharing ? { sharing } : {}));
  }
  // "Allow once" of a site, live for a task: the site is lent.
  for (const { key } of await store.kvEntries('person-browser:site-ok:')) {
    const [owner, , ...site] = key.slice('person-browser:site-ok:'.length).split(':');
    if (owner) await lend(owner, site.join(':'), `user:${owner}`, 'allowOnce');
  }
  // Sites agents used in a person's own browser lately, for their own tasks.
  for (const { key, value } of await store.kvEntries('person-browser:log:')) {
    const owner = key.slice('person-browser:log:'.length).split(':')[0];
    const entry = parse<{ ts?: number; site?: string; outcome?: string; personUserId?: string }>(value);
    if (!owner || !entry?.site || entry.personUserId || (entry.ts ?? 0) < now - USED_LATELY_MS) continue;
    if (entry.outcome === 'done' || entry.outcome === 'approved') await lend(owner, entry.site, `user:${owner}`, 'usedLately');
  }
  // One budget per task.
  const seen = new Set<string>();
  for (const task of [...await store.tasksWhoseParamsMention('"_agentAuthorization"'), ...await store.tasksWhoseParamsMention('"authority"')]) {
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    const params = structuredClone(task.params) as Record<string, unknown>;
    const dropped = dropAgentBudgets(params);
    if (!dropped.length) continue;
    await store.updateTaskParams(task.id, params as never);
    report.agentBudgets.push(...dropped.map((entry) => ({ taskId: task.id, ...entry })));
  }
  report.approvalBudgets = await store.clearApprovalBudgets();
  for (const prefix of OLD_PREFIXES) for (const { key } of await store.kvEntries(prefix)) {
    if (key === SIMPLE_PERMISSIONS_MIGRATION_KEY || key === ACTION_CARDS_MIGRATION_KEY) continue;
    await store.kvDelete(key); report.deleted++;
  }
  await store.deleteAutonomyChanges();
  await store.kvSet(SIMPLE_PERMISSIONS_MIGRATION_KEY, JSON.stringify(report));
  return report;
}

/** Drop an agent's own budget wherever a task's params keep one: its granted authority (and what was asked for), and an
 *  agent field's `authority`. Its cards stay; an emptied policy goes. What it dropped, per agent. */
export function dropAgentBudgets(params: Record<string, unknown>): Array<{ agent: string; budget: number | null }> {
  const dropped: Array<{ agent: string; budget: number | null }> = [];
  // Reported once per agent: where it was granted, else where an agent field asked for it.
  const strip = (holder: unknown, agent: string) => {
    const box = holder as { paymentPolicy?: { cardIds?: string[]; budget?: number | null; currency?: string } } | undefined;
    const policy = box?.paymentPolicy;
    if (!policy || typeof policy !== 'object' || (!('budget' in policy) && !('currency' in policy))) return;
    if ('budget' in policy && !dropped.some((entry) => entry.agent === agent)) dropped.push({ agent, budget: policy.budget ?? null });
    if (policy.cardIds) box!.paymentPolicy = { cardIds: policy.cardIds }; else delete box!.paymentPolicy;
  };
  const granted = params._agentAuthorization;
  if (granted && typeof granted === 'object') for (const [agent, entry] of Object.entries(granted as Record<string, any>)) {
    strip(entry, agent);
    strip(entry?.requested, agent);
  }
  const walk = (value: unknown, name: string) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach((item, index) => walk(item, `${name}[${index}]`)); return; }
    const record = value as Record<string, unknown>;
    if (record.authority && typeof record.authority === 'object') strip(record.authority, name);
    for (const [key, child] of Object.entries(record)) if (key !== '_agentAuthorization' && key !== 'authority') walk(child, key);
  };
  walk(params, 'task');
  return dropped;
}

/** Let a person's own tasks reveal the items `which` names (never one set to `never`). */
async function revealAuto(store: Store, owner: string, which: (itemId: string) => boolean): Promise<number> {
  const key = kvPersonalItems(owner);
  return store.transaction(async () => {
    await store.lock?.(`vault:user:${owner}`);
    const items = parse<Array<{ id: string; policy?: { use?: string; reveal?: string } }>>(await store.kvGet(key));
    if (!items) return 0;
    let changed = 0;
    for (const item of items) if (which(item.id) && item.policy && item.policy.reveal === 'ask') { item.policy.reveal = 'auto'; changed++; }
    if (changed) await store.kvSet(key, JSON.stringify(items));
    return changed;
  });
}

/** An open card that only asked about an action (a browser action or site, a burst brake, a resume, an app call's "Let task…?"). */
export function actionCard(record: McpElicitation): boolean {
  if (record.status !== 'open') return false;
  const kind = record.source.kind as string;
  if (kind === 'autonomy') return true;
  if (kind === 'browser') return /^browser-(site|action|resume):/.test(record.source.connectionId);
  return kind === 'account' && !!(record as { autonomy?: unknown }).autonomy && record.request.message.startsWith('Let ');
}

/**
 * Pending cards that only asked about an action: answered Allow (the action is free now), so each waiting agent is told
 * to make its call again. Once (marker), after the gateway's cards exist.
 */
export async function settleActionCards(store: Store, elicitations: McpElicitations): Promise<number> {
  if (await store.kvGet(ACTION_CARDS_MIGRATION_KEY)) return 0;
  let settled = 0;
  for (const { value } of await store.kvEntries('mcp-elicitation:')) {
    const record = parse<McpElicitation>(value);
    if (!record?.taskId || !record.source || !actionCard(record)) continue;
    try { await elicitations.answer(record.taskId, record.id, { auto: true }, 'accept'); settled++; }
    catch (error) { console.warn(`[simple-permissions] card ${record.id}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  await store.kvSet(ACTION_CARDS_MIGRATION_KEY, JSON.stringify({ at: Date.now(), settled }));
  return settled;
}
