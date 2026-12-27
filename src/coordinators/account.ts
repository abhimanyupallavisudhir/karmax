import {
  defineSignal,
  defineUpdate,
  defineQuery,
  setHandler,
  condition,
  getExternalWorkflowHandle,
  proxyActivities,
  sleep,
  log,
  workflowInfo,
  patched,
} from '@temporalio/workflow';
import { continueAsNewWithTaskTimeout } from '../workflows/continue-as-new.js';
import {
  SIG_LEASE_ACCOUNT,
  SIG_CANCEL_ACCOUNT,
  SIG_RETURN_ACCOUNT,
  SIG_ACCOUNT_GRANTED,
  RELIST_ACCOUNT_GRANT,
  SIG_RELIST_ACCOUNT_LEASES,
  SIG_REGISTER_ACCOUNTS,
  SIG_REPORT_EXHAUSTED,
  SIG_SET_ACCOUNT_AVAILABILITY,
  UPD_REPORT_EXHAUSTED,
  UPD_SET_ACCOUNT_AVAILABILITY,
  QRY_ACCOUNTS,
  QRY_ACCOUNT_LEASE,
  QRY_ACCOUNT_TASK_LEASES,
  QRY_ACCOUNT_QUEUE,
  SIG_REPLAN_ACCOUNTS,
  CREDENTIAL_POLICY_UNAVAILABLE,
  LIVE_QUOTA_DETAIL,
} from './names.js';
import type { PlanHold, PlanInput, PlanOutput } from '../scheduling/planner.js';
import type { AccountWaitReason } from '../workflows/contract.js';

/**
 * The token / account coordinator (SPEC §6.2). Same lease pattern as the merge
 * queue, leasing agent-account capacity instead of merge slots. It is the single
 * source of truth for login availability and refresh times:
 *  - leases a config home for a turn to an *available* account of the *right
 *    provider* (claude logins for claude agents, codex for codex);
 *  - marks a login `exhausted` on a ground-truth report from auto-resolve, arming
 *    a refresh timer keyed on the real reset instant, and flips it back to
 *    `available` when that time passes;
 *  - parks lease requests it can't serve yet (that IS "waiting for quota refresh")
 *    and grants them the moment a compatible login frees or refreshes;
 *  - exposes availability + refresh times for the dashboard, and accepts manual
 *    overrides (upgrade a plan, force-enable, edit the reset time).
 *
 * Determinism: `Date.now()`/`sleep()` inside workflow code are provided
 * deterministically by the Temporal SDK (replay-safe), so absolute reset instants
 * are stored in state and converted to sleeps here; the wall-clock/timezone math
 * that PRODUCES a reset instant lives in the reporting activity (SPEC §3.1).
 */
export type AccountProvider = string;
/** available → leasable; exhausted → auto-refreshes at resetAt; manual-off → user
 *  turned it off; needs-attention → a HARD failure (billing/auth) that needs a human. */
export type AccountStatus = 'available' | 'exhausted' | 'manual-off' | 'needs-attention';
export type LimitWindow = '5h' | 'weekly' | 'model';

/** Secret-safe provenance for the most recent automatic credential quarantine.
 * Raw provider payloads must never enter workflow history. */
export interface AccountTransition {
  source: 'provider-failure' | 'usage-recheck' | 'manual';
  sourceTaskId?: string;
  sourceActivityId?: string;
  kind?: 'quota' | 'credential';
  provider?: string;
  at: number;
  diagnostic?: {
    message?: string;
    code?: string;
    status?: number;
    requestId?: string;
    model?: string;
    operation?: string;
    willRetry?: boolean;
    retryAttempt?: number;
    retryMax?: number;
  };
}

export type CredKind = 'login' | 'ambient' | 'key';

export interface AccountState {
  id: string; // the credential key: login:<p>:<a> | ambient:<p> | key:<p> | key:handle:<h>
  configHome: string;
  provider: AccountProvider;
  /** Credential kind (login/ambient/key) — drives default concurrency + UI. */
  kind?: CredKind;
  /** For a key credential: the broker handle to resolve JIT (else the env key). */
  apiKeyHandle?: string;
  /** Model/API vendor represented by this credential. */
  credentialProvider?: string;
  /** Max concurrent turns on this account. */
  maxConcurrent: number;
  inUse: number;
  status: AccountStatus;
  /** Which limit exhausted it (for display). */
  window?: LimitWindow;
  /** Absolute epoch ms the current limit resets (drives the refresh + UI countdown). */
  resetAt?: number;
  /** Last-known weekly-window reset instant (informational). */
  weeklyResetAt?: number;
  /** Human note, e.g. "Opus limit". */
  note?: string;
  /** Latest automatic failure that quarantined this credential. Retained after a
   * successful recheck so an operator can explain an intermittent incident. */
  lastTransition?: AccountTransition;
}

/**
 * A lease that has actually been GRANTED and is still held by a live turn.
 * Tracked (like the agent queue's `current`) so a lease can be reclaimed when its
 * owner goes away without running its `finally`: `stopTaskActivity` TERMINATES the
 * task workflow, and workflow termination cannot run deterministic finally blocks,
 * so the `returnAccount` call that normally balances `inUse` never happens. Before
 * this existed each such event permanently burned one `inUse` until, after
 * `maxConcurrent` of them, every request parked forever on a credential that was
 * still reported `available` (so not `deniable` either) — permanent starvation.
 */
export interface GrantedAccountLease {
  taskId: string;
  turnId: string;
  /** When the lease was granted. `sweepDeadLeases` questions an owner's liveness
   *  only after the lease has gone unreturned for `LEASE_TIMEOUT_MS`; without this
   *  a lease granted seconds ago was probed on the coordinator's very next wake,
   *  and a task that was merely CANCELLING (its workflow already closing while its
   *  turn winds down) reads as not-alive — so the sweep reclaimed a live task's
   *  credential and perturbed its shutdown. Optional: records carried across a
   *  continue-as-new from before this field default to the restore instant, which
   *  restarts the clock rather than sweeping them blind. */
  grantedAt?: number;
  /** The credential whose `inUse` this lease is holding. Passthrough grants
   *  consume no capacity and are not tracked. */
  accountId: string;
}

export interface AccountCoordinatorState {
  accounts: AccountState[];
  /** `allowed` = the credential policy's ordered, enabled keys for the turn (SPEC §7/§9). */
  queue: { taskId: string; turnId: string; provider?: AccountProvider; allowed?: string[] }[];
  /** Granted-but-not-yet-returned leases; carried across continue-as-new. */
  granted?: GrantedAccountLease[];
  processed: number;
  historyPolicyVersion?: 2;
  /** A credential change the parked requests have not yet been asked to re-list. */
  relistRequested?: true;
}

export interface AccountView {
  id: string;
  provider: AccountProvider;
  kind?: CredKind;
  status: AccountStatus;
  inUse: number;
  maxConcurrent: number;
  window?: LimitWindow;
  resetAt?: number;
  weeklyResetAt?: number;
  note?: string;
  lastTransition?: AccountTransition;
}

export interface AccountsView {
  accounts: AccountView[];
  waiting: number;
}

export interface RegisteredAccount {
  id: string;
  configHome: string;
  provider?: AccountProvider;
  kind?: CredKind;
  apiKeyHandle?: string;
  credentialProvider?: string;
  maxConcurrent?: number;
}

export const leaseAccountSignal = defineSignal<[{ taskId: string; turnId: string; provider?: AccountProvider; allowed?: string[] }]>(SIG_LEASE_ACCOUNT);
export const cancelAccountSignal = defineSignal<[{ taskId: string; turnId: string }]>(SIG_CANCEL_ACCOUNT);
export const returnAccountSignal =
  defineSignal<[{ accountId: string; taskId?: string; turnId?: string }]>(SIG_RETURN_ACCOUNT);
export const registerAccountsSignal = defineSignal<[{ accounts: RegisteredAccount[] }]>(SIG_REGISTER_ACCOUNTS);
export const relistAccountLeasesSignal = defineSignal<[]>(SIG_RELIST_ACCOUNT_LEASES);
export const replanAccountsSignal = defineSignal<[]>(SIG_REPLAN_ACCOUNTS);
/** Ground-truth exhaustion feed (from the reportAccountExhausted activity). */
export const reportExhaustedSignal = defineSignal<[{ accountId: string; window: LimitWindow; resetAt: number; note?: string; transition?: AccountTransition }]>(SIG_REPORT_EXHAUSTED);
/** Manual availability override (UI/MCP). `resetAt` sets a new reset instant. */
export const setAccountAvailabilitySignal = defineSignal<[{ accountId: string; status: AccountStatus; resetAt?: number; onlyIfStatus?: AccountStatus; transition?: AccountTransition }]>(SIG_SET_ACCOUNT_AVAILABILITY);
export const reportExhaustedUpdate = defineUpdate<void, [{ accountId: string; window: LimitWindow; resetAt: number; note?: string; transition?: AccountTransition }]>(UPD_REPORT_EXHAUSTED);
export const setAccountAvailabilityUpdate = defineUpdate<void, [{ accountId: string; status: AccountStatus; resetAt?: number; onlyIfStatus?: AccountStatus; transition?: AccountTransition }]>(UPD_SET_ACCOUNT_AVAILABILITY);
export const accountsQuery = defineQuery<AccountsView>(QRY_ACCOUNTS);
export interface AccountLeaseAnswer {
  waiting: boolean; earliestResetAt?: number; detail?: string; continuingAsNew?: true; heldUntil?: number; planning?: true;
  /** Held, and `heldUntil` is when a login out of quota now resets: the turn can start there then. */
  untilReset?: true;
  reason?: AccountWaitReason;
  /** `login`: whose account the turn lacks (the harness, or an OpenCode
   * model's vendor), and whether one is only switched off — by the
   * organization (`off`) or, for a plan, by the operator (`operator`). */
  need?: { provider: string; off?: true; operator?: true };
}

/** What a turn's allow-list says it lacks: `missing:<organization>:<provider>[:off|:operator]`
 * (resolveCredentialOrder), which matches no account. */
export function missingCredential(allowed: readonly string[] | undefined): { provider: string; off?: true; operator?: true } | undefined {
  for (const id of allowed ?? []) {
    const match = /^missing:[^:]+:([^:]+)(?::(off|operator))?$/.exec(id);
    if (match && match[1] !== 'opencode-fork') return { provider: match[1]!,
      ...(match[2] === 'off' ? { off: true as const } : match[2] === 'operator' ? { operator: true as const } : {}) };
  }
  return undefined;
}
/** Why a turn waits when every login it may use needs a person: each one, and
 * what it needs in its provider's words when a refusal gave them (#1803). Only
 * a query reads it, so its wording may change freely. */
export function needsAttentionDetail(accounts: readonly Pick<AccountState, 'id' | 'status' | 'lastTransition'>[]): string {
  const needs = accounts.filter((a) => a.status === 'needs-attention').map((a) => {
    const said = (a.lastTransition?.diagnostic?.message ?? a.lastTransition?.diagnostic?.code)?.trim().replace(/[.\s]+$/, '');
    return `${a.id.split(':').pop() || a.id}${said ? ` — ${said}` : ''}`;
  });
  const said = needs.filter((need) => need.includes(' — '));
  return said.length
    ? `Every allowed credential needs attention — ${needs.join('; ')}. This task goes on by itself once one is fixed`
    : 'Every allowed credential needs attention — sign in again or add one';
}

export const accountLeaseQuery = defineQuery<AccountLeaseAnswer, [{ taskId: string; turnId?: string }]>(QRY_ACCOUNT_LEASE);
export const accountTaskLeasesQuery = defineQuery<string[], [string]>(QRY_ACCOUNT_TASK_LEASES);
export interface AccountQueueView {
  queue: { taskId: string; turnId: string; provider?: string }[];
  granted: { taskId: string; turnId: string; accountId: string; grantedAt?: number }[];
  holds: PlanHold[];
}
export const accountQueueQuery = defineQuery<AccountQueueView>(QRY_ACCOUNT_QUEUE);

// A long backstop poll so the park loop periodically re-checks even absent a
// signal; refresh timing itself is driven by each account's `resetAt`.
const BACKSTOP_PARK_MS = 6 * 60 * 60 * 1000;
const CONTINUE_AFTER = 1000;
/** How long a granted lease may go unreturned before we re-check its owner's
 *  liveness (mirrors the merge/agent queues' LEASE_TIMEOUT). */
const LEASE_TIMEOUT_MS = 5 * 60 * 1000;

const act = proxyActivities<{ isTaskAlive(taskId: string): Promise<boolean> }>({ startToCloseTimeout: '20s' });
/** The quota scheduler (wiki features/quota-scheduling): which queued turns get which login now. */
const scheduler = proxyActivities<{ planAccountGrants(input: PlanInput): Promise<PlanOutput> }>({
  startToCloseTimeout: '60s', retry: { maximumAttempts: 2 },
});

export async function accountCoordinator(input: { state?: AccountCoordinatorState }): Promise<void> {
  const boundedHistory = input.state?.historyPolicyVersion === 2;
  let accounts = input.state?.accounts ?? [];
  let queue = input.state?.queue ?? [];
  let granted = (input.state?.granted ?? []).map((g) => ({ ...g, grantedAt: g.grantedAt ?? Date.now() }));
  let processed = input.state?.processed ?? 0;
  // Query-only metadata: never participates in workflow command decisions.
  let continuingAsNew = false;
  // Whether `returnAccount` gives capacity back ONLY when it can attribute the
  // return to a granted-lease record (see the handler below). Gated like
  // `account-coordinator-lease-sweep-v1`: the pre-fix handler decremented `inUse`
  // unconditionally, so an execution whose history was written that way must keep
  // replaying it — the resulting `inUse` sequence is baked into the grant/park
  // decisions already recorded. Evaluated here (before any handler can run, so the
  // marker lands in the first workflow task of a new run) and refreshed each loop
  // pass, so a coordinator that is already live escapes the buggy path at the live
  // edge rather than waiting for its next continue-as-new. Handlers read the
  // variable, never `patched()` directly (`requestRelist` is the documented
  // exception), which keeps their behavior a pure function of the reproduced
  // activation order.
  let identifiedReturnsRelease = patched('account-coordinator-return-identity-v1');
  // A credential wall (every allowed credential needs a person) parks like a
  // quota wait instead of denying the turn, and parked requests re-resolve their
  // allow-lists when credentials change. Pre-marker histories keep denying.
  // Refreshed each loop pass, like the marker above, and adopted by a credential
  // change (see `requestRelist`).
  let waitForCredentials = patched('account-coordinator-credential-wait-v1');
  // Set when credentials changed under parked requests (a credential sync or a
  // policy edit); the loop then asks each parked owner to request again.
  let relistRequested = input.state?.relistRequested === true;
  // The quota scheduler plans when a credential has room; a turn it holds back
  // waits until something changes (`version`) or the plan's recheck time.
  // Gated like the markers above, on bounded-history runs only.
  let scheduling = boundedHistory && patched('account-quota-scheduler-v1');
  let version = 0;
  /** Why the scheduler is holding each queued turn back (query-only). */
  let holds = new Map<string, PlanHold>();
  /**
   * Parked allow-lists were resolved against the credentials of their day. A
   * sync is the only notice the coordinator gets that they changed, and only
   * policy knows which credentials a request may use, so every sync re-lists
   * rather than guessing from ids: a login signed back in keeps its id, and a
   * login added before this code ran is already known (task 385 kept waiting on
   * an exhausted login after a new one was added).
   *
   * The one handler that consults `patched()` directly: a coordinator parked
   * before the marker waits on the legacy predicate until its wait ends, which
   * for a quota wait is hours. Adopting the marker here wakes it now. Replay
   * sees the marker in the same activation as the signal, so it is stable.
   */
  const requestRelist = () => {
    if (!queue.length) return;
    relistRequested = true;
    if (!waitForCredentials) waitForCredentials = patched('account-coordinator-credential-wait-v1');
  };

  /** Flip any exhausted account whose reset instant has passed back to available. */
  function refreshDue(): void {
    const now = Date.now();
    for (const a of accounts) {
      if (a.status === 'exhausted' && a.resetAt != null && a.resetAt <= now) {
        a.status = 'available';
        a.window = undefined;
        a.resetAt = undefined;
        a.note = undefined;
      }
    }
  }

  type Req = { provider?: AccountProvider; allowed?: string[] };
  const available = (a: AccountState) => a.status === 'available' && a.inUse < a.maxConcurrent;
  // The first AVAILABLE credential to grant a request. Two modes:
  //  - allow-list (real turns): the credential policy's ordered enabled keys — grant
  //    the first available one, in precedence order.
  //  - provider fallback (no allow-list — mock/legacy): first available of the provider.
  const pickFor = (req: Req): AccountState | undefined => {
    if (req.allowed !== undefined) {
      for (const key of req.allowed) {
        const a = accounts.find((x) => x.id === key);
        if (a && available(a)) return a;
      }
      return undefined;
    }
    return req.provider ? accounts.find((a) => a.provider === req.provider && available(a)) : undefined;
  };
  // Serveable now if a credential is free, OR there's nothing to wait for (an empty
  // allow-list, or no account of that provider) → passthrough grant. Each request
  // carries its own list, so this never head-of-line-blocks across requests.
  const serveable = (req: Req): boolean => {
    if (req.allowed !== undefined) return !!pickFor(req) || req.allowed.length === 0;
    if (!req.provider) return true;
    return !!pickFor(req) || !accounts.some((a) => a.provider === req.provider);
  };
  // A request that can NEVER be served because every compatible credential needs
  // human action (needs-attention / manual-off / missing), with none available or
  // auto-refreshing (exhausted). Applies to both explicit policy allow-lists and the
  // provider fallback used by mock/legacy adapters; otherwise a hard quota failure in
  // fallback mode parks forever after correctly marking its only account bad.
  const deniable = (req: Req): boolean => {
    if (req.allowed !== undefined) {
      return (
        req.allowed.length > 0 &&
        !req.allowed.some((key) => {
          const a = accounts.find((x) => x.id === key);
          return a && (a.status === 'available' || a.status === 'exhausted');
        })
      );
    }
    if (!req.provider) return false;
    const compatible = accounts.filter((a) => a.provider === req.provider);
    return compatible.length > 0 && compatible.every((a) => a.status === 'needs-attention' || a.status === 'manual-off');
  };

  setHandler(registerAccountsSignal, ({ accounts: incoming }) => {
    for (const a of incoming) {
      const existing = accounts.find((x) => x.id === a.id);
      // Default concurrency per credential kind (user-configurable per login; the
      // caller passes a resolved value, and UNLIMITED for an unbounded login). Concurrency
      // doesn't cost extra quota, so the default is generous; leasing still respects
      // precedence order and re-leases on exhaustion.
      const defMax = a.maxConcurrent ?? (a.kind === 'login' ? 10 : 100);
      if (existing) {
        existing.configHome = a.configHome;
        if (a.provider) existing.provider = a.provider;
        if (a.kind) existing.kind = a.kind;
        if (a.apiKeyHandle !== undefined) existing.apiKeyHandle = a.apiKeyHandle || undefined;
        existing.credentialProvider = a.credentialProvider || undefined;
        if (a.maxConcurrent != null) existing.maxConcurrent = a.maxConcurrent; // apply raises/lowers
      } else {
        accounts.push({
          id: a.id,
          configHome: a.configHome,
          provider: a.provider ?? 'claude',
          ...(a.kind ? { kind: a.kind } : {}),
          ...(a.apiKeyHandle ? { apiKeyHandle: a.apiKeyHandle } : {}),
          ...(a.credentialProvider ? { credentialProvider: a.credentialProvider } : {}),
          maxConcurrent: defMax,
          inUse: 0,
          status: 'available',
        });
      }
    }
    // Reconcile: both callers (main boot + gateway refreshLoginPool) pass the FULL,
    // authoritative credential set, so an account no longer in it is a stale entry
    // (e.g. an API-key handle that was removed) — prune it once idle, so removed
    // credentials don't linger on the dashboard or get leased. Keep any that are
    // still in-use; a later sync prunes them when their turn finishes.
    const live = new Set(incoming.map((a) => a.id));
    accounts = accounts.filter((a) => live.has(a.id) || a.inUse > 0);
    version++;
    requestRelist();
  });
  setHandler(relistAccountLeasesSignal, () => { version++; requestRelist(); });
  setHandler(replanAccountsSignal, () => { version++; });
  setHandler(accountQueueQuery, (): AccountQueueView => ({
    queue: queue.map((q) => ({ taskId: q.taskId, turnId: q.turnId, ...(q.provider ? { provider: q.provider } : {}) })),
    granted: granted.map((g) => ({ taskId: g.taskId, turnId: g.turnId, accountId: g.accountId, ...(g.grantedAt ? { grantedAt: g.grantedAt } : {}) })),
    holds: [...holds.values()],
  }));
  setHandler(leaseAccountSignal, (req) => {
    if (boundedHistory && granted.some((g) => g.taskId === req.taskId && g.turnId === req.turnId)) return;
    if (!queue.find((q) => q.taskId === req.taskId && q.turnId === req.turnId)) {
      queue.push({ taskId: req.taskId, turnId: req.turnId, provider: req.provider, allowed: req.allowed });
      version++;
    }
  });
  /** Give a granted lease's capacity back to its credential. */
  const releaseGranted = (lease: GrantedAccountLease): void => {
    const a = accounts.find((x) => x.id === lease.accountId);
    if (a && a.inUse > 0) a.inUse--;
  };
  setHandler(cancelAccountSignal, ({ taskId, turnId }) => {
    queue = queue.filter((q) => q.taskId !== taskId || q.turnId !== turnId);
    version++;
    // Withdraw an already-GRANTED lease too, not just a queued request. This is the
    // path `stopTaskActivity` uses after terminating the task workflow, and a
    // terminated workflow never runs the `finally` that calls returnAccount.
    const i = granted.findIndex((g) => g.taskId === taskId && g.turnId === turnId);
    if (i >= 0) {
      releaseGranted(granted[i]!);
      granted.splice(i, 1);
    }
  });
  setHandler(returnAccountSignal, ({ accountId, taskId, turnId }) => {
    version++;
    // Find the granted-lease record this return retires — and drop the RIGHT one.
    // Records for one credential are NOT interchangeable, because `sweepDeadLeases`
    // keys off `lease.taskId`: with maxConcurrent >= 2, if task A grants first and
    // task B second, B returning used to splice A's record. The ledger then
    // attributed the surviving lease to B, so once B's workflow ended the sweep
    // "reclaimed" it and drove `inUse` to 0 while A was still actively using the
    // credential — real over-subscription of a login, which is the exact thing this
    // coordinator exists to prevent (and what trips provider rate-limit lockouts).
    // `accountTaskLeasesQuery` was mis-attributed the same way, so
    // `stopTaskActivity` cancelled the wrong task's turn.
    //
    // Fall back to the oldest record for the credential when the signal carries no
    // lease identity: that is the pre-existing payload shape, still emitted by task
    // workflows on older behavior versions, and the old imprecise attribution is the
    // only option for those.
    const i = taskId
      ? granted.findIndex((g) => g.accountId === accountId && g.taskId === taskId
        && (turnId === undefined || g.turnId === turnId))
      : granted.findIndex((g) => g.accountId === accountId);
    if (!identifiedReturnsRelease) {
      // Legacy path, replayed byte-for-byte for histories written before the fix:
      // decrement first, unconditionally, and only then consult the ledger.
      const a = accounts.find((x) => x.id === accountId);
      if (a && a.inUse > 0) a.inUse--;
      if (i >= 0) granted.splice(i, 1);
      return;
    }
    // Capacity comes back ONLY together with the record that was holding it, so a
    // return is naturally idempotent. Without this, any duplicate or racing return —
    // an activity retry after its signal already landed, or `cancelAccountSignal`
    // reclaiming a granted lease followed by a late `returnAccount` from an
    // already-scheduled activity — decremented `inUse` twice and over-subscribed the
    // login: the mirror image of the leak the ledger was added to fix.
    if (i >= 0) {
      releaseGranted(granted[i]!);
      granted.splice(i, 1);
    }
    // No matching record (already swept/cancelled, or a duplicate return): the slot
    // has already been given back. Leave both `inUse` and the ledger alone rather
    // than refunding twice or evicting someone else's lease.
  });
  const reportExhausted = ({ accountId, window, resetAt, note, transition }: {
    accountId: string; window: LimitWindow; resetAt: number; note?: string; transition?: AccountTransition;
  }) => {
    const a = accounts.find((x) => x.id === accountId);
    if (!a) return;
    version++;
    a.status = 'exhausted';
    a.window = window;
    a.resetAt = resetAt;
    if (window === 'weekly') a.weeklyResetAt = resetAt;
    if (note) a.note = note;
    if (transition) a.lastTransition = transition;
    // Its in-flight turn already failed on the limit; free its slots so the count
    // is accurate while it cools down.
    a.inUse = 0;
    log.warn(`account ${accountId} exhausted (${window}), resets at ${resetAt}`, {
      transition: transition ?? 'legacy report without provenance',
    });
  };
  const setAvailability = ({ accountId, status, resetAt, onlyIfStatus, transition }: {
    accountId: string; status: AccountStatus; resetAt?: number; onlyIfStatus?: AccountStatus; transition?: AccountTransition;
  }) => {
    const a = accounts.find((x) => x.id === accountId);
    if (!a) return;
    // Automated health reconciliation may clear its own quarantine, but it must
    // never race with and override a user's manual disable (or another newer
    // state transition). The guard is evaluated atomically in this workflow.
    if (onlyIfStatus !== undefined && a.status !== onlyIfStatus) return;
    version++;
    a.status = status;
    if (status !== 'available' && transition) {
      a.lastTransition = transition;
      log.warn(`account ${accountId} changed to ${status}`, { transition });
    }
    if (status === 'available') {
      a.window = undefined;
      a.resetAt = undefined;
      a.note = undefined;
    } else if (resetAt != null) {
      a.resetAt = resetAt;
    }
  };
  // Signals remain public for backwards compatibility and direct/manual callers.
  // Activities use updates, whose acknowledged result means this mutation has
  // actually run before a failed turn can request another lease.
  setHandler(reportExhaustedSignal, reportExhausted);
  setHandler(reportExhaustedUpdate, reportExhausted);
  setHandler(setAccountAvailabilitySignal, setAvailability);
  setHandler(setAccountAvailabilityUpdate, setAvailability);
  setHandler(accountsQuery, (): AccountsView => ({
    accounts: accounts.map((a) => ({
      id: a.id,
      provider: a.provider,
      kind: a.kind,
      status: a.status,
      inUse: a.inUse,
      maxConcurrent: a.maxConcurrent,
      window: a.window,
      resetAt: a.resetAt,
      weeklyResetAt: a.weeklyResetAt,
      note: a.note,
      lastTransition: a.lastTransition,
    })),
    waiting: queue.length,
  }));
  setHandler(accountLeaseQuery, ({ taskId, turnId }): AccountLeaseAnswer => {
    if (continuingAsNew) return { waiting: false, continuingAsNew: true as const };
    const req = queue.find((r) => r.taskId === taskId && (turnId === undefined || r.turnId === turnId));
    if (!req) return { waiting: false };
    // A query records nothing in history, so this wording can change freely.
    if (req.allowed?.length && req.allowed.every((id) => id === CREDENTIAL_POLICY_UNAVAILABLE))
      return { waiting: true, reason: 'login', detail: 'Couldn\'t read this task\'s credential policy — Retry reads it again' };
    const compatible = accounts.filter((a) => req.allowed !== undefined
      ? req.allowed.includes(a.id) : a.provider === req.provider);
    const hold = holds.get(`${req.taskId}:${req.turnId}`);
    // No login to spend (an empty allow-list: a model the credit pays for, or
    // a provider with no accounts): the loop grants it at its next pass, with
    // nothing to decide. It is still queued only because the loop is busy
    // serving others, so it waits for nothing. Read as "no credential" it
    // showed "Needs an … account" and parked the task's computer before every
    // such turn (pramana#231, 2026-12-09).
    if (serveable(req) && !pickFor(req)) return { waiting: false };
    // A credential has room: the scheduler is about to decide, or the loop to
    // serve it in arrival order. The answer is a moment away.
    if (!hold && serveable(req)) return { waiting: true, planning: true as const, reason: 'planning' };
    // Held where a login has quota; if a login out of quota resets before that
    // quota is released, it waits for that login (#1378).
    if (hold?.status === 'held') return { waiting: true, reason: 'held',
      detail: hold.untilReset ? 'Held until a login resets' : 'Held for higher-priority work',
      ...(hold.until ? { heldUntil: hold.until } : {}), ...(hold.untilReset ? { untilReset: true as const } : {}) };
    // The scheduler reads every allowed login's windows as used up (its readings
    // and what was spent since), although none has been refused yet: that is a
    // wait for quota, not for a credential.
    // A turn that continues a live flow (a person just answered, a code is out, their browser is in use)
    // is never held for better work, so this is the real reason it waits: the person must hear it now.
    if (hold?.status === 'quota') return { waiting: true, reason: 'quota', detail: hold.live ? LIVE_QUOTA_DETAIL : 'Out of quota until a login resets',
      ...(hold.until ? { earliestResetAt: hold.until } : {}) };
    if (compatible.some((a) => a.status === 'available'))
      return { waiting: true, reason: 'slot', detail: 'Every allowed login is running all it may' };
    const resets = compatible.filter((a) => a.status === 'exhausted' && a.resetAt != null)
      .map((a) => a.resetAt!);
    if (resets.length) return {
      waiting: true,
      reason: 'quota',
      earliestResetAt: Math.min(...resets),
      detail: 'Provider usage limit reached; the task resumes automatically when quota resets',
    };
    // None at all is not "needs attention": nothing will recover by itself.
    if (!compatible.length) {
      const need = missingCredential(req.allowed);
      if (need?.operator) return { waiting: true, reason: 'login', need,
        detail: `${need.provider} is switched off on this installation — choose another model, or stop this agent` };
      if (need?.off) return { waiting: true, reason: 'login', need,
        detail: `Your ${need.provider} account is switched off for this task — turn it on, or stop this agent` };
      return { waiting: true, reason: 'login', ...(need ? { need } : {}),
        detail: `No ${need?.provider ?? req.provider ?? 'allowed'} credential — add one, or stop this agent` };
    }
    return { waiting: true, reason: 'login', detail: needsAttentionDetail(compatible) };
  });
  // Every turn of `taskId` this coordinator still owes something for — queued
  // requests AND granted leases. Shape stays `string[]` of turnIds so the caller
  // (`stopTaskActivity`) can keep feeding them straight back into
  // `cancelAccountSignal` without knowing which half a turn is in.
  setHandler(accountTaskLeasesQuery, (taskId) => [
    ...queue.filter((req) => req.taskId === taskId).map((req) => req.turnId),
    ...granted.filter((g) => g.taskId === taskId).map((g) => g.turnId),
  ]);

  const historyFull = () => processed >= CONTINUE_AFTER
    || workflowInfo().historyLength >= 10_000 || workflowInfo().continueAsNewSuggested;
  async function rotateIfNeeded() {
    // Migrate at a command boundary; the new loop policy lives in the next run's input.
    if ((!boundedHistory && patched('account-history-policy-v2')) || (boundedHistory && historyFull())) {
      continuingAsNew = true;
      // A credential change still owed to parked requests must survive the
      // rotation, or they would keep waiting on their stale allow-lists.
      await continueAsNewWithTaskTimeout<typeof accountCoordinator>({ state: { accounts, queue, granted, processed: 0, historyPolicyVersion: 2,
        ...(relistRequested && queue.length ? { relistRequested: true as const } : {}) } });
    }
  }

  for (;;) {
    await rotateIfNeeded();
    refreshDue();
    identifiedReturnsRelease = patched('account-coordinator-return-identity-v1');
    waitForCredentials = patched('account-coordinator-credential-wait-v1');
    scheduling = boundedHistory && patched('account-quota-scheduler-v1');
    // Keep the legacy branch byte-for-byte for histories created before this fix.
    // `patched` is deliberately evaluated on every loop: it remains false while
    // replaying marker-less history, then flips true at the live edge. That lets a
    // coordinator already trapped in the legacy immediate-condition spin escape.
    if (boundedHistory) {
      await condition(() => queue.length > 0 || historyFull());
      await rotateIfNeeded();
    } else if (!patched('account-coordinator-rotation-v2')) {
      await condition(() => queue.length > 0 || processed >= CONTINUE_AFTER);
      if (processed >= CONTINUE_AFTER && queue.length === 0 && !accounts.some((a) => a.status === 'exhausted')) {
        continuingAsNew = true;
        await continueAsNewWithTaskTimeout<typeof accountCoordinator>({ state: { accounts, queue, processed: 0 } });
      }
    } else {
      // Account reset instants are carried into the new run as ordinary state, so
      // cooling-down credentials do not need to pin an ever-growing history. Honor
      // Temporal's own size/event-count recommendation as well as our cheap counter.
      const shouldRotate = () =>
        queue.length === 0
        && (processed >= CONTINUE_AFTER || workflowInfo().continueAsNewSuggested);
      await condition(() => queue.length > 0 || shouldRotate());
      if (shouldRotate()) {
        // `granted` must survive rotation: dropping it would resurrect the leak it
        // exists to close (`inUse` would stay charged with no record of who owes it).
        continuingAsNew = true;
        await continueAsNewWithTaskTimeout<typeof accountCoordinator>({ state: { accounts, queue, granted, processed: 0 } });
      }
    }

    while (queue.length > 0) {
      await rotateIfNeeded();
      refreshDue();
      // The quota scheduler decides which turns a credential with room goes to,
      // and keeps quota back for higher-priority work. A passthrough (no login to
      // spend) needs no decision: it is granted on its own, and the others are
      // still planned. Before, one queued passthrough sent the whole queue down
      // the arrival-order path, which gave every held turn the first login in its
      // list whatever its quota (#1378: 275 held turns in a week, ten at once onto
      // a login out of its 5-hour window). A failed plan falls back to arrival order.
      const passthrough = scheduling ? queue.findIndex((q) => serveable(q) && !pickFor(q)) : -1;
      if (passthrough >= 0 && patched('account-coordinator-passthrough-apart-v1')) {
        await grant_(queue.splice(passthrough, 1)[0]!, undefined);
        continue;
      }
      if (scheduling && !queue.some((q) => serveable(q) && !pickFor(q)) && queue.some((q) => serveable(q))) {
        const plan = await planGrants();
        if (plan) {
          let given = 0;
          for (const grant of plan.grants) {
            const i = queue.findIndex((q) => q.taskId === grant.taskId && q.turnId === grant.turnId);
            const account = accounts.find((a) => a.id === grant.accountId);
            if (i < 0 || !account || !available(account)) continue;
            const req = queue[i]!;
            if (req.allowed !== undefined ? !req.allowed.includes(account.id) : account.provider !== req.provider) continue;
            queue.splice(i, 1);
            holds.delete(`${req.taskId}:${req.turnId}`);
            await grant_(req, account);
            given++;
          }
          holds = new Map(plan.holds.filter((h) => queue.some((q) => q.taskId === h.taskId && q.turnId === h.turnId))
            .map((h) => [`${h.taskId}:${h.turnId}`, h]));
          if (!given && queue.length) {
            const seen = version;
            const woke = await condition(() => version !== seen || queue.length === 0 || historyFull(), plan.recheckMs);
            if (!woke && granted.length && patched('account-coordinator-lease-sweep-v1')) await sweepDeadLeases();
          }
          continue;
        }
      }
      // Serve the first request whose credential allow-list has capacity (avoids
      // head-of-line blocking: each request carries its own ordered list).
      const idx = queue.findIndex((q) => serveable(q));
      if (idx < 0) {
        if (waitForCredentials && relistRequested) {
          // Nothing here is serveable with the allow-lists it arrived with. Hand
          // every parked request back so its owner re-resolves them against the
          // current credentials and policy; the coordinator never guesses policy.
          relistRequested = false;
          for (const req of queue.splice(0)) {
            processed++;
            try {
              await getExternalWorkflowHandle(req.taskId).signal(SIG_ACCOUNT_GRANTED, { turnId: req.turnId, accountId: RELIST_ACCOUNT_GRANT });
            } catch (e) {
              log.warn(`account relist signal to ${req.taskId} failed`, { e: String(e) });
            }
          }
          continue;
        }
        // Historical behavior: deny a request that can never be served (all its
        // credentials need human action) so the task escalates.
        const denyIdx = waitForCredentials ? -1 : queue.findIndex((q) => deniable(q));
        if (denyIdx >= 0) {
          const req = queue.splice(denyIdx, 1)[0]!;
          processed++;
          try {
            await getExternalWorkflowHandle(req.taskId).signal(SIG_ACCOUNT_GRANTED, { turnId: req.turnId, accountId: '(denied)' });
          } catch (e) {
            log.warn(`account deny signal to ${req.taskId} failed`, { e: String(e) });
          }
          continue;
        }
        // Nothing serveable now — park (this is "waiting for quota refresh"). Wake
        // on any state change (a return, a refresh, a new account) or the soonest
        // reset instant among cooling-down accounts.
        const now = Date.now();
        const resets = accounts
          .filter((a) => a.status === 'exhausted' && a.resetAt != null)
          .map((a) => a.resetAt!);
        const sleepMs = resets.length ? Math.max(0, Math.min(...resets) - now) : BACKSTOP_PARK_MS;
        // The reason a request can be unserveable is that every compatible
        // credential is at `maxConcurrent` — which is also exactly what a LEAKED
        // lease looks like. Bound the park by the lease window so we re-check the
        // holders' liveness instead of sleeping for six hours behind a dead one.
        // Gated by a patch marker: the sweep schedules activities, so a live
        // singleton replaying marker-less history must not emit them.
        const sweepLeases = patched('account-coordinator-lease-sweep-v1');
        const parkMs = sweepLeases && granted.length ? Math.min(sleepMs, LEASE_TIMEOUT_MS) : sleepMs;
        // Cancellation of the last parked request must wake this branch too;
        // otherwise the coordinator can remain asleep until the six-hour
        // backstop despite its query already reporting an empty queue. Manual
        // status changes that make a request deniable must wake it as well. A
        // coordinator that waits for credentials never denies, so a deniable
        // request must not wake it: the loop would spin without yielding.
        const wake = () => queue.length === 0 || (waitForCredentials
          ? relistRequested || queue.some((q) => serveable(q))
          : queue.some((q) => serveable(q) || deniable(q)));
        const woke = boundedHistory
          ? await condition(() => wake() || historyFull(), parkMs)
          : await Promise.race([
          condition(wake).then(() => true),
          sleep(parkMs).then(() => false),
        ]);
        if (sweepLeases && !woke && granted.length) await sweepDeadLeases();
        continue;
      }
      const req = queue.splice(idx, 1)[0]!;
      // First available credential from the request's ordered allow-list; passthrough
      // (profile default) when the list is empty.
      await grant_(req, pickFor(req));
    }
  }

  /** Grants `req` the credential `free` (none: passthrough) and tells its task. */
  async function grant_(req: (typeof queue)[number], free: AccountState | undefined): Promise<void> {
    if (free) {
      free.inUse++;
      // Remember who holds it, so the lease can be reclaimed if its owner is
      // terminated (no finally) or dies (liveness sweep above).
      granted.push({ taskId: req.taskId, turnId: req.turnId, accountId: free.id, grantedAt: Date.now() });
    }
    processed++;
    try {
      await getExternalWorkflowHandle(req.taskId).signal(SIG_ACCOUNT_GRANTED, {
        turnId: req.turnId,
        accountId: free?.id ?? '(passthrough)',
        configHome: free?.configHome,
        ...(free?.apiKeyHandle ? { apiKeyHandle: free.apiKeyHandle } : {}),
        ...(free?.kind ? { credentialKind: free.kind } : {}),
        ...(free?.credentialProvider ? { credentialProvider: free.credentialProvider } : {}),
      });
    } catch (e) {
      log.warn(`account grant signal to ${req.taskId} failed; freeing`, { e: String(e) });
      if (free) {
        const i = granted.findIndex((g) => g.taskId === req.taskId && g.turnId === req.turnId);
        if (!boundedHistory || i >= 0) free.inUse--;
        if (i >= 0) granted.splice(i, 1);
      }
    }
  }

  /** Asks the quota scheduler for a plan; undefined if it failed (arrival order then). */
  async function planGrants(): Promise<PlanOutput | undefined> {
    const serveableNow = queue.filter((q) => serveable(q));
    try {
      return await scheduler.planAccountGrants({
        accounts: accounts.map((a) => ({ id: a.id, provider: a.provider, ...(a.kind ? { kind: a.kind } : {}), status: a.status,
          inUse: a.inUse, maxConcurrent: a.maxConcurrent, ...(a.resetAt != null ? { resetAt: a.resetAt } : {}) })),
        queue: serveableNow.map((q) => ({ taskId: q.taskId, turnId: q.turnId, ...(q.provider ? { provider: q.provider } : {}),
          ...(q.allowed !== undefined ? { allowed: q.allowed } : {}) })),
        granted: granted.map((g) => ({ taskId: g.taskId, turnId: g.turnId, accountId: g.accountId, ...(g.grantedAt ? { grantedAt: g.grantedAt } : {}) })),
      });
    } catch (e) {
      log.warn('quota scheduler failed; serving in arrival order', { e: String(e) });
      return undefined;
    }
  }

  /**
   * Reclaim granted leases whose owning task workflow is gone. The merge queue and
   * the agent queue both do this; accounts had neither this nor the granted-lease
   * ledger, so a terminated task leaked its `inUse` forever.
   */
  async function sweepDeadLeases(): Promise<void> {
    // Only leases that have gone unreturned for the full lease window are
    // candidates. A freshly granted lease belongs to a turn that is simply still
    // running, and a task in the middle of cancelling looks dead to `isTaskAlive`
    // while it is still tidying up — probing either is how a live task loses its
    // credential mid-turn.
    const now = Date.now();
    const stale = granted.filter((g) => now - (g.grantedAt ?? now) >= LEASE_TIMEOUT_MS);
    if (!stale.length) return;
    const holders = [...new Set(stale.map((g) => g.taskId))];
    const alive = await Promise.all(holders.map((taskId) => act.isTaskAlive(taskId)));
    const dead = new Set(holders.filter((_, i) => !alive[i]));
    if (!dead.size) return;
    for (const lease of stale) {
      if (dead.has(lease.taskId)) {
        log.warn(`account lease held by dead task ${lease.taskId}; reclaiming ${lease.accountId}`);
        releaseGranted(lease);
      }
    }
    const staleIds = new Set(stale.map((g) => `${g.taskId}:${g.turnId}`));
    granted = granted.filter((g) => !(dead.has(g.taskId) && staleIds.has(`${g.taskId}:${g.turnId}`)));
  }
}
