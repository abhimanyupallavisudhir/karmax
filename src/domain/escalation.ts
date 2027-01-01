/**
 * Who is told when automatic recovery gives up (software-dev ≥1.27).
 *
 * A failure is routed to whoever can fix its cause: project settings
 * (repository access, environment, GitHub App permissions) to the project's
 * maintainers; organization settings (logins, keys, billing) to its
 * administrators; infrastructure that stayed down through every retry to the
 * creator and administrators; anything else — the task's own work — to whoever
 * the task answers to (its parent for a sub-task, otherwise its creator).
 * Pure: shared by the workflow sandbox, the gateway and tests.
 */
import { BASIC_INTERNET_CANNOT_REACH, DISK_CANNOT_HOLD_DATA, MAX_PRICE_TOO_LOW } from './computer-limits.js';

export type FailureCause = 'task' | 'project' | 'organization' | 'infrastructure';

export function failureAudience(cause: FailureCause): string[] {
  switch (cause) {
    case 'project': return ['@maintainers'];
    case 'organization': return ['@admins'];
    case 'infrastructure': return ['@creator', '@admins'];
    default: return ['@creator'];
  }
}

/** What a failure's typed classification says about its cause. */
export function failureCause(input: { types?: string[]; stage?: string; credentialDenied?: boolean; hardLimit?: boolean; infrastructure?: boolean }): FailureCause {
  const types = new Set(input.types ?? []);
  if (input.infrastructure) return 'infrastructure';
  if (input.credentialDenied || input.hardLimit) return 'organization';
  if (types.has('github-workflows-permission') || types.has('repository-access') || types.has('environment-install'))
    return 'project';
  if (input.stage === 'setup') return 'project';
  return 'task';
}

/** How a stage's escalation begins when its provider account's limit stayed
 * full through its whole wait for a machine (software-dev withResolve,
 * failures.ts CAPACITY_WAIT_LIMIT_MS). Only the account's other machines
 * stopping, a smaller Computer or a higher limit frees it: people's to choose,
 * never a defect of tavya's, so it is not reported as an error
 * (activities/core.ts reportEscalation). */
export const NO_MACHINE_FOR_A_DAY = 'No machine for a day';

export function isCapacityEscalation(error: string | undefined): boolean {
  return typeof error === 'string' && error.startsWith(NO_MACHINE_FOR_A_DAY);
}

/** How a turn says its model provider stayed unavailable through every wait
 * (workflows/failures.ts providerOutageGiveUp): the provider's, not tavya's. */
export const PROVIDER_OUTAGE = 'Model provider unavailable';

export function isProviderOutageEscalation(error: string | undefined): boolean {
  return typeof error === 'string' && error.startsWith(PROVIDER_OUTAGE);
}

/** How a task says its permission to act for its person was withdrawn, or
 * that the person no longer has access where it acts
 * (platform/tokens.ts HumanDelegationWithdrawn): a person's or an
 * administrator's doing — a deletion, a deprovisioning, a closed account, a
 * stop by hand — never a defect of tavya's, so it is not reported as an error.
 * One whose grant is "no longer on record" still is: a delegation that only
 * lapsed by the old clock should have been restored (platform/delegation-restore.ts). */
export const DELEGATION_WITHDRAWN = /can no longer act for the person who authorized it|permission to act for the person who authorized it was (?:withdrawn|revoked by )/;

export function isDelegationWithdrawal(error: string | undefined): boolean {
  return typeof error === 'string' && DELEGATION_WITHDRAWN.test(error);
}

/** Any stop on a task's permission to act for its person, including the
 * messages of releases before delegations stopped lapsing ("expired on …",
 * "has lapsed"): what a task blocked on it shows (delegation-restore.ts). */
export function isDelegationStop(error: string | undefined): boolean {
  return typeof error === 'string' && (/permission to act for the person who authorized it/.test(error)
    || DELEGATION_WITHDRAWN.test(error) || /invalid, expired, or task-mismatched human delegation/.test(error));
}

/** A task refused a computer that can never serve its world: an account with
 * basic internet only, which never reaches tavya, while its world needs the
 * project's data from tavya (computer-limits.ts unreachableTavya,
 * world/tavya-reach.ts; tavya-error b2ed953c4946ea34), or a disk too small for
 * the project's data (computer-limits.ts dataTooLarge, dataFilledDisk;
 * tavya-error 3b4ed193f5ec0941), or a max price below every computer that
 * fits (compute-router.ts ComputeCeilingTooLow, pramana #230). Another
 * computer or price is people's to choose: not a
 * defect of tavya's, so it is not reported as an error. */
export function isComputerChoiceEscalation(error: string | undefined): boolean {
  return typeof error === 'string' && (error.includes(BASIC_INTERNET_CANNOT_REACH) || error.includes(DISK_CANNOT_HOLD_DATA)
    || error.includes(`${MAX_PRICE_TOO_LOW}, `));
}

/** Whether a stop or wait is one a higher price ceiling may end: no machine
 * for a day (any wording of any release: "… is full", "… Waiting for one to
 * free up, or run on …"), a ceiling below every computer that fits, or any
 * notice offering a dearer computer ("run on X at $Y/h", "allow $Y/h to wait
 * for X"). POST …/computer-price retries such a task at once (pramana #230:
 * the old wording saved the price and left the task stopped). */
export function priceMayFreeMachine(said: string | undefined): boolean {
  if (typeof said !== 'string') return false;
  return said.includes(NO_MACHINE_FOR_A_DAY) || said.includes(`${MAX_PRICE_TOO_LOW}, `)
    || /\brun on .+? at \$\d+(?:\.\d+)?\/h\b/i.test(said) || /\ballow \$\d+(?:\.\d+)?\/h to wait for\b/i.test(said);
}

/** How a task says its computer's disk filled (world/disk.ts outOfDiskMessage),
 * offering a bigger one: the work outgrew the disk people chose, never a
 * defect of tavya's, so it is not reported as an error (tavya-error
 * 88b6473390db0033: reported under the stack of whatever first needed a byte).
 * Tasks of software-dev also carry it as `outOfDisk` on their view. */
export const OUT_OF_DISK = "Out of disk: this task's computer filled";

export function isOutOfDiskEscalation(error: string | undefined): boolean {
  return typeof error === 'string' && error.includes(OUT_OF_DISK);
}

/** How a task stopped at publishing its data says so (software-dev
 * applyReviewedResources). Stopped for want of disk (its view's `outOfDisk`),
 * a bigger disk is its Retry: the sweep that gives it one publishes again
 * (KarmaxApi.resumeOutOfDisk), instead of waking the agent. */
export const RESOURCES_NOT_PUBLISHED = 'Could not publish resources:';

export function isResourcePublishStop(error: string | undefined): boolean {
  return typeof error === 'string' && error.startsWith(RESOURCES_NOT_PUBLISHED);
}
