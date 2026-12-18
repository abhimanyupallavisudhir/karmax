/**
 * Approval budgets' migration (wiki features/approval-budgets § Migration), once
 * at boot, keeping today's use working:
 * - people stay unlimited until someone sets them a budget (no rows), and
 *   Owners are exempt anyway: nobody who approves today is stopped;
 * - an agent's pool is its task budget, so CEOs keep theirs ($50 by default);
 * - Authorizers whose budget is $0 start at $10 in its currency, the largest
 *   single approval anyone made on tavya.io in the 30 days before (2026-12-15,
 *   the owner's choice; agents had approved $0). Their forks spend from the same
 *   pool. One already given a budget keeps it.
 * Each change is on the pool's trail (`migration`) and sets what its colour is
 * measured against. Idempotent: a task already migrated, or with a budget, is
 * left alone, so a failure retries at the next boot without giving twice.
 */
import { BudgetService, PaymentRegistry, resolvePaymentPolicy, type PaymentPolicy } from '../autonomy/payments.js';
import type { Store } from '../store/db.js';

export const APPROVAL_BUDGET_MIGRATION_KEY = 'migration:approval-budgets:v1';
/** What an Authorizer with no budget starts with, in its currency's minor units. */
export const AUTHORIZER_START_BUDGET = 1000;

export interface ApprovalBudgetMigrationReport {
  at: number;
  /** Authorizers raised from $0 to the start budget. */
  raised: Array<{ taskId: string; organizationId: string; budget: number; currency: string }>;
  /** Authorizers that already had a budget, kept. */
  kept: Array<{ taskId: string; budget: number | null }>;
  failures: string[];
}

export async function migrateApprovalBudgets(store: Store): Promise<ApprovalBudgetMigrationReport | undefined> {
  if (await store.kvGet(APPROVAL_BUDGET_MIGRATION_KEY)) return undefined;
  const report: ApprovalBudgetMigrationReport = { at: Date.now(), raised: [], kept: [], failures: [] };
  const budgets = new BudgetService(store, new PaymentRegistry());
  for (const project of await store.listProjects()) {
    const organizationId = project.organizationId ?? 'org_personal';
    for (const avatar of await store.listAvatars(project.id)) {
      try {
        const pool = `task:${avatar.id}`;
        if ((await store.approvalLedger(organizationId, pool)).some((entry) => entry.kind === 'migration')) continue;
        const task = await store.getTask(avatar.id);
        if (!task) continue;
        const resolved = await resolvePaymentPolicy(store, task.projectId, task.id);
        if (resolved.budget !== 0) { report.kept.push({ taskId: task.id, budget: resolved.budget }); continue; }
        const own = (task.params as { paymentPolicy?: PaymentPolicy } | undefined)?.paymentPolicy;
        const policy: PaymentPolicy = { cardIds: own?.cardIds ?? resolved.cardIds, currency: own?.currency ?? resolved.currency, budget: AUTHORIZER_START_BUDGET };
        await store.paymentTransaction(async () => {
          await store.patchTaskParams(task.id, { paymentPolicy: policy });
          const state = await budgets.poolState(organizationId, pool);
          await store.putApprovalBudget({ organizationId, principal: pool, currency: policy.currency, granted: null,
            original: state.left ?? AUTHORIZER_START_BUDGET, toppedUpAt: report.at, toppedUpBy: 'system:migration' });
          await store.appendApprovalLedger({ organizationId, principal: pool, kind: 'migration', amount: AUTHORIZER_START_BUDGET,
            currency: policy.currency, by: 'system:migration', createdAt: report.at });
        });
        report.raised.push({ taskId: task.id, organizationId, budget: AUTHORIZER_START_BUDGET, currency: policy.currency });
      } catch (error) { report.failures.push(`${avatar.id}: ${(error as Error).message}`); }
    }
  }
  if (!report.failures.length) await store.kvSet(APPROVAL_BUDGET_MIGRATION_KEY, JSON.stringify(report));
  return report;
}
