/**
 * A payment its agent reported didn't go through (`report_payment_failed`; wiki
 * features/payments § Failed fills): kept until whoever decides payments on
 * its card voids it. Shared by the payments service, the Status card and the gateway.
 */
/** How many of a task's payments may wait reported as failed, unanswered, at once (wiki features/payments § Failed fills). */
export const MAX_OPEN_FILL_REPORTS = 2;
/** Where an agent's report that a payment didn't go through is kept, until its decider voids it or keeps it. */
export const fillReportKey = (requestId: string) => `spend-fill-report:${requestId}`;
export interface FillReport { reason: string; at: number; by: string }
/** An agent's report on a payment, if it made one. */
export async function fillReportOf(store: { kvGet(key: string): Promise<string | undefined | null> }, requestId: string): Promise<FillReport | undefined> {
  const raw = await store.kvGet(fillReportKey(requestId)).catch(() => undefined);
  if (!raw) return undefined;
  try { return JSON.parse(raw) as FillReport; } catch { return undefined; }
}
