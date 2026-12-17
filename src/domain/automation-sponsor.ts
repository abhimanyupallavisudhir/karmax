import type { PrincipalRef, TaskCreatedVia } from './types.js';

/**
 * A task tavya makes for nobody must still be some person's (wiki
 * features/events-and-automations § Who an automation is for): an automation
 * tavya installs by itself — today the "Repair failed deploys" series — gets a
 * person as its creator, its sponsor. Its pull requests are merged as them, it
 * asks them, and its Authorizer is theirs, as if they had installed it from the
 * Task store. Only its authority stays the bounded one tavya gave it: no
 * permission of theirs is created on their behalf.
 *
 * Unlike a task they made, it stays quiet for them: they are not subscribed to
 * it, so a routine run never reaches their For me or rings them. It does when
 * it asks them something (a Merge, a question, a Review routed to them).
 */

/** The system principals that install an automation for a sponsor. */
export const SPONSORING_INSTALLERS: ReadonlySet<string> = new Set(['system:github-recovery']);

interface SponsorRecord {
  createdBy?: PrincipalRef;
  createdVia?: TaskCreatedVia;
  params?: Record<string, unknown>;
}

/** The installer that made `task` for its creator (`createdBy`), or undefined
 *  for a task a person made. A run is its series' (`series`, the task its
 *  `runOf` names): tavya's trigger starts it, for the series' sponsor. Pure. */
export function sponsoredBy(task: SponsorRecord | undefined, series?: SponsorRecord): string | undefined {
  if (task?.createdBy?.kind !== 'user') return undefined;
  const madeBy = (record: SponsorRecord | undefined) =>
    record?.createdVia?.kind === 'system' && SPONSORING_INSTALLERS.has(record.createdVia.principal)
      ? record.createdVia.principal : undefined;
  const own = madeBy(task);
  if (own) return own;
  if (!series || typeof task.params?.runOf !== 'string') return undefined;
  // The run's sponsor is its series' only while it is the same person.
  return series.createdBy?.kind === 'user' && series.createdBy.userId === task.createdBy.userId ? madeBy(series) : undefined;
}
