import { currentTiming } from '../timing/index.js';
import { isComputerlessWorld, runComputerlessTurn } from './computerless.js';
import { TurnAnswer } from './turn-answer.js';
import { AdapterTurn, AgentAdapter, PlatformToolContext, TurnInput, TurnResult } from './types.js';
import type { Transition } from '../resolve/transitions.js';
import { assertReviewInfoTotal, mergeReviewActions, validateReviewInfoCall } from './review-info.js';
import { AgentActivity, AgentWait, Provider, ReviewAction, ReviewInfo, SubTaskRequest, SubTaskResponse, RaiseToParent, ConfirmDecision } from '../domain/types.js';
import { recordsNewActivity } from './activity.js';
import { boundedStepId } from '../domain/agent-steps.js';
import { jobStatuses } from '../world/jobs.js';
import { worldRepos } from '../world/types.js';
import { BRAND } from '../domain/brand.js';
import { formatMinorUnits } from '../util/currency.js';
import { assertRunnableProvider } from './provider-registry.js';
import { AgentMadeNoProgress, noProgressGuard, type NoProgressState } from './no-progress.js';

/** An amount in minor units of `currency`, as the approver reads it: 1250 JPY, 12.500 KWD. */
const money = (minor: number | undefined, currency = 'usd') => `${formatMinorUnits(minor ?? 0, currency)} ${currency.toUpperCase()}`;

/** The Review note for a spend that was not granted (SPEC §7.6). */
export function spendReviewSummary(outcome: { status: string; reason?: string; shortfall?: number; currency?: string; cardId?: string },
  args: { amount: number; merchant?: string; why?: string }): string {
  const at = args.merchant ? ` at ${args.merchant}` : '';
  if (outcome.status === 'needs_funding' && !outcome.cardId)
    return `Choose a card for this task to pay ${money(args.amount, outcome.currency)}${at}. ${args.why ?? ''}`;
  return outcome.status === 'needs_funding'
    ? `Funding needed: add ${money(outcome.shortfall ?? args.amount, outcome.currency)} to the card to pay ${money(args.amount, outcome.currency)}${at}. ${args.why ?? ''}`
    : outcome.status === 'needs_approval'
      ? `Approval needed to spend ${money(args.amount, outcome.currency)}${at} (${outcome.reason}). ${args.why ?? ''}`
      : `Spend denied: ${outcome.reason}.`;
}

/** What a turn's tools recorded for the workflow to act on after the turn, plus
 * how many workflow messages reached the agent mid-turn. Saved as each happens,
 * so a retried activity attempt (worker restart, lost heartbeat) keeps every
 * outcome of the attempt it replaces instead of silently dropping them. The
 * tools told the agent these were done, and a resumed agent does not repeat
 * them: task #367 lost two sub-tasks before spawns were kept here. */
export interface TurnJournal {
  completed?: boolean;
  openPrRequested?: boolean;
  reviewInfo?: ReviewInfo;
  resolution?: Transition;
  confirmDecision?: ConfirmDecision;
  raise?: RaiseToParent;
  waitForSubtasks?: boolean;
  wait?: AgentWait;
  jobsStarted?: string[];
  subTasks?: SubTaskRequest[];
  subTaskResponses?: SubTaskResponse[];
  skills?: { name: string; content: string }[];
  worldHandle?: import('../world/types.js').WorldHandle;
  /** Branches shipped as their own pull requests this turn (`open_pr` with `branch`). */
  shipped?: Array<{ checkout: string; childTaskId: string; branch: string }>;
  /** Absolute `msgs` index delivered so far (initial snapshot + mid-turn follow-ups). */
  delivered?: number;
  /** The no-progress guard's count since the turn last moved (no-progress.ts),
   *  so a retried or continued attempt keeps counting. */
  noProgress?: NoProgressState;
}

export interface RunTurnDeps {
  adapters: Map<Provider, AgentAdapter>;
  /** Stream incremental output to the task's live event log. */
  onEmit?: (text: string, source?: 'assistant' | 'tool') => void | Promise<void>;
  /** Persist attachments before acknowledging the tool, including turns stopped by escalation. */
  onReviewInfo?: (info: ReviewInfo, supplied: ReviewInfo) => void | Promise<void>;
  /** The actions the task's Review shows as the turn starts. A turn's
   *  attachments add to them, so what earlier turns attached stays until the
   *  agent removes it (auto-rubric#2). Read when first needed. */
  shownReviewActions?: () => Promise<ReviewAction[] | undefined>;
  /** Durable, provider-neutral turn items (tools, commands, edits, status, text). */
  onActivity?: (activity: AgentActivity) => void | Promise<void>;
  /** Validate and normalize create_sub_task `params` (PL-11). A refusal throws,
   *  so the agent gets a tool error and nothing is queued. */
  subTaskParams?: (params: unknown) => Promise<{ params?: SubTaskRequest['params']; dataChoices: string[] }>;
  /** Save a draft sub-task of this task now (POST /api/tasks/:id/sub-tasks),
   *  returning its task id and what it gets of each data resource; it starts when queued. */
  createSubTaskDraft?: (t: SubTaskRequest) => Promise<{ id: string; dataChoices?: string[] }>;
  /** Budget service + scope for request_spend (SPEC §7.6); omitted = payments off. */
  budget?: {
    request(ctx: { projectId: string; taskId: string; organizationId?: string; capabilities?: string[] }, args: { amount: number; merchant?: string; why?: string; cardId?: string }): Promise<{
      status: 'granted' | 'needs_approval' | 'needs_funding' | 'denied';
      reason?: string;
      transactionId?: string;
      shortfall?: number;
      requestId?: string;
      cardId?: string;
      ownerUserId?: string;
      fundingUrl?: string;
    }>;
  };
  spendCtx?: { projectId: string; taskId: string; organizationId?: string; capabilities?: string[]; participant?: string };
  /** Told of every spend; may answer with the outcome after routing (approved automatically: wiki features/approval-budgets). */
  onSpend?: (req: any, outcome: any) => void | Promise<void> | Promise<any>;
  /** Cancellation propagated from the workflow (SPEC §5.6 mid-turn cancel). */
  signal?: AbortSignal;
  heartbeat?: () => void;
  /** Publish the provider session id the moment it's known (mid-turn), for the live
   *  "fork this agent" command in the drawer (RESOLVE-PLAN #3). */
  onSession?: (session: string) => void | Promise<void>;
  /** Preserve billable provider usage before cancellation or observer delivery can fail. */
  onProviderResult?: (turn: AdapterTurn) => void;
  /** What a turn spent so far, also when it then fails (the adapter reports it). */
  onProviderUsage?: (usage: AdapterTurn['usage']) => void;
  /** A live usage-window reading from the provider (quota scheduler). */
  onQuotaReading?: (reading: { window: 'session' | 'week'; utilization: number; resetsAt?: number }) => void;
  onProviderStart?: () => Promise<void>;
  /** Pull follow-up messages queued in the workflow at/after `fromIndex` so a
   *  streaming adapter can inject them into the live session mid-turn (SPEC §5.6). */
  pullFollowUps?: (fromIndex: number) => Promise<import('../domain/types.js').Message[]>;
  /** Durable per-turn journal: `restored` is what an interrupted earlier attempt of
   *  this same turn recorded; `save` must persist before the tool call returns. */
  journal?: { restored?: TurnJournal; save(journal: TurnJournal): Promise<void> };
  /** Resolve the project's work-command secrets as they stand now, so a secret
   *  added, rotated or disabled in project settings reaches the running turn. */
  pullSecretEnv?: () => Promise<Record<string, string>>;
  platformRequest?: (method: string, path: string, body?: unknown) => Promise<unknown>;
  platformDownload?: (path: string) => Promise<import('./platform-request.js').PlatformDownload>;
  platformUpload?: (path: string, body: AsyncIterable<Uint8Array>, size: number, contentType?: string) => Promise<unknown>;
  /** Ask the task's workflow to ship one branch as its own pull request (SPEC
   *  §11.1). It answers once the sub-task owning it exists, or with why not. */
  shipBranch?: (request: ShipBranchRequest) => Promise<ShipBranchOutcome>;
  fillPaymentCard?: (args: {
    requestId: string;
    selectors: import('../autonomy/card-fill.js').CardFillSelectors;
  }) => Promise<{ filled: true; origin: string; masked: boolean }>;
}

export type { ShipBranchRequest, ShipBranchOutcome } from '../domain/types.js';
import type { ShipBranchRequest, ShipBranchOutcome } from '../domain/types.js';

export const SECRET_ENV_POLL_MS = 5_000;

/** Mirror project-settings changes into the turn's shared secret record and tell
 * the adapter, which rewrites whatever its harness re-reads per command. A failed
 * pull or delivery is retried on the next tick; it never fails the turn. */
function pollSecretEnv(live: Record<string, string>, pull: () => Promise<Record<string, string>>,
  listeners: Set<() => void | Promise<void>>): () => void {
  const serialize = (env: Record<string, string>) => JSON.stringify(Object.entries(env).sort(([a], [b]) => a.localeCompare(b)));
  let delivered = serialize(live);
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const next = await pull();
      const serialized = serialize(next);
      if (serialized === delivered) return;
      for (const name of Object.keys(live)) if (!(name in next)) delete live[name];
      Object.assign(live, next);
      for (const listener of listeners) await listener();
      delivered = serialized;
    } catch { /* retried on the next tick */ } finally { busy = false; }
  }, SECRET_ENV_POLL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Streaming adapters re-emit the growing text of the block being generated,
 * token by token. Publish the first chunk at once, then at most one update per
 * window carrying the latest text, so a fast stream cannot flood the event log
 * and every open console (LT-5). Tool lines are discrete and go out at once. */
export const OUTPUT_PUBLISH_INTERVAL_MS = 150;

function coalescedOutput(publish: (text: string, source?: 'assistant' | 'tool') => void) {
  let lastAt = -Infinity;
  let pending: { text: string; source?: 'assistant' | 'tool' } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const send = (next: { text: string; source?: 'assistant' | 'tool' }) => {
    pending = undefined;
    lastAt = Date.now();
    publish(next.text, next.source);
  };
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = undefined; }
    if (pending) send(pending);
  };
  return {
    emit(text: string, source?: 'assistant' | 'tool') {
      // A late SDK or notification callback must not publish into an ended turn.
      if (closed) return;
      if (source !== 'assistant') { flush(); send({ text, source }); return; }
      pending = { text, source };
      const wait = lastAt + OUTPUT_PUBLISH_INTERVAL_MS - Date.now();
      if (wait <= 0 && !timer) send(pending);
      else timer ??= setTimeout(flush, wait);
    },
    /** Before anything that must follow the text (the item completing it, the turn's end). */
    flush,
    /** A failed, cancelled or ended turn publishes nothing more. */
    discard() {
      closed = true;
      if (timer) { clearTimeout(timer); timer = undefined; }
      pending = undefined;
    },
  };
}

export const KARMAX_RUNTIME_PROTOCOL = 1 as const;
export interface RuntimeTurnRequestV1 { version: typeof KARMAX_RUNTIME_PROTOCOL; input: TurnInput }

/** Versioned controller protocol used for every local and cloud turn. API rails
 * run in the activity process; subscription SDK/CLI rails are spawned inside a
 * remote world after its leased config home is seeded there. */
export async function runRuntimeTurn(request: RuntimeTurnRequestV1, deps: RunTurnDeps): Promise<TurnResult> {
  if (request.version !== KARMAX_RUNTIME_PROTOCOL) throw new Error(`unsupported karmax runtime protocol ${request.version}`);
  return runTurn(request.input, deps);
}

/**
 * Run exactly one agent turn (SPEC §7.2). Builds the platform-tool context the
 * agent acts through, dispatches to the provider adapter, and assembles the
 * structured TurnResult. Errors propagate so the workflow's Resolve path runs.
 */
export async function runTurn(input: TurnInput, deps: RunTurnDeps): Promise<TurnResult> {
  assertRunnableProvider(input.profile);
  const adapter = deps.adapters.get(input.profile.provider);
  if (!adapter) throw new Error(`no agent adapter for provider "${input.profile.provider}"`);

  const trace = (await currentTiming());
  (await trace?.mark('adapter.invoked', { provider: input.profile.provider, model: input.profile.model,
    sessionMode: input.fork ? 'forked' : input.session ? 'resumed' : 'fresh', worldKind: input.world.handle.kind,
    systemPromptChars: input.systemPrompt.length, transcriptChars: input.messages.reduce((n, m) => n + m.text.length, 0),
    messageCount: input.messages.length }));
  const opaqueEnd = (await trace?.start('adapter.to-first-output.opaque'));
  const observedTools = new Map<string, Awaited<ReturnType<NonNullable<typeof trace>['start']>>>();
  const outputObserved = async () => { await Promise.all([trace?.markOnce('first.output'), opaqueEnd?.()]); };
  const restored = deps.journal?.restored ?? {};
  let completed = restored.completed ?? false;
  let openPrRequested = restored.openPrRequested ?? false;
  let reviewInfo: ReviewInfo | undefined = restored.reviewInfo;
  let reviewPublication = Promise.resolve();
  // This turn's actions, or — until it attaches any — those Review already shows.
  const currentActions = async (): Promise<ReviewAction[]> =>
    reviewInfo?.actions ?? (await deps.shownReviewActions?.()) ?? [];
  let resolution: Transition | undefined = restored.resolution;
  let confirmDecision: ConfirmDecision | undefined = restored.confirmDecision;
  let raise: RaiseToParent | undefined = restored.raise;
  let waitForSubtasks = restored.waitForSubtasks ?? false;
  let wait: AgentWait | undefined = restored.wait;
  const jobsStarted: string[] = [...(restored.jobsStarted ?? [])];
  const subTasks: SubTaskRequest[] = [...(restored.subTasks ?? [])];
  const subTaskResponses: SubTaskResponse[] = [...(restored.subTaskResponses ?? [])];
  const skills: { name: string; content: string }[] = [...(restored.skills ?? [])];
  // A resumed agent may ask for the same spawn or answer again; deliver it once.
  const addOnce = <T>(list: T[], item: T) => {
    const key = JSON.stringify(item);
    if (!list.some(existing => JSON.stringify(existing) === key)) list.push(item);
  };
  // Set only if the agent partitioned its change across another branch this turn.
  let worldHandle: import('../world/types.js').WorldHandle | undefined = restored.worldHandle;
  const shipped: NonNullable<TurnJournal['shipped']> = [...(restored.shipped ?? [])];
  let delivered = restored.delivered;
  // A model answering again and again without doing anything ends the turn,
  // counted across this turn's attempts (no-progress.ts, task #1337).
  const progress = noProgressGuard(restored.noProgress);
  let stalled: AgentMadeNoProgress | undefined;
  const guardStop = new AbortController();
  const turnSignal = deps.signal ? AbortSignal.any([deps.signal, guardStop.signal]) : guardStop.signal;
  // Saves are serialized so a later snapshot can never be overwritten by an earlier one.
  let journalSaves = Promise.resolve();
  const journal = (): Promise<void> => {
    if (!deps.journal) return Promise.resolve();
    const snapshot: TurnJournal = {
      ...(completed ? { completed } : {}), ...(openPrRequested ? { openPrRequested } : {}),
      ...(reviewInfo ? { reviewInfo } : {}), ...(resolution ? { resolution } : {}),
      ...(confirmDecision ? { confirmDecision } : {}), ...(raise ? { raise } : {}),
      ...(waitForSubtasks ? { waitForSubtasks } : {}),
      ...(wait ? { wait } : {}), ...(jobsStarted.length ? { jobsStarted: [...jobsStarted] } : {}),
      ...(subTasks.length ? { subTasks: [...subTasks] } : {}),
      ...(subTaskResponses.length ? { subTaskResponses: [...subTaskResponses] } : {}),
      ...(skills.length ? { skills: [...skills] } : {}),
      ...(worldHandle ? { worldHandle } : {}), ...(shipped.length ? { shipped: [...shipped] } : {}),
      ...(delivered !== undefined ? { delivered } : {}),
      ...(progress.state() ? { noProgress: progress.state() } : {}),
    };
    // A failed save leaves this attempt's in-memory outcome intact; only a later
    // retry would lose it, which is no worse than before the journal existed.
    journalSaves = journalSaves.then(() => deps.journal!.save(snapshot)).catch(() => {});
    return journalSaves;
  };
  // A count carried into this turn (a continued turn's starts in another
  // journal) is saved at once: a turn its provider fails again before the next
  // response must not lose it, nor the failures it counts.
  if (restored.noProgress) void journal();
  // Adapters copy `input` (e.g. to resume after a credential refresh), so live
  // secrets are one record shared by every copy and updated in place.
  const liveSecretEnv = deps.pullSecretEnv ? { ...input.secretEnv } : undefined;
  if (liveSecretEnv) input = { ...input, secretEnv: liveSecretEnv };
  const secretEnvListeners = new Set<() => void | Promise<void>>();

  // SDK event handlers may ignore returned promises. Catch at the boundary and
  // drain before finishing, so persistence failures belong to this turn rather
  // than becoming unhandled rejections in the shared worker.
  const observers = new Set<Promise<void>>();
  let observerFailed = false;
  let observerError: unknown;
  const observe = (callback: () => void | Promise<void>): Promise<void> => {
    const pending = (async () => { await callback(); })().catch(error => {
      if (!observerFailed) { observerFailed = true; observerError = error; }
    });
    observers.add(pending);
    void pending.then(() => observers.delete(pending));
    return pending;
  };
  const drainObservers = async () => {
    while (observers.size) await Promise.all(observers);
  };
  const saysSomethingNew = recordsNewActivity();
  const output = coalescedOutput((text, source) => { observe(async () => {
    const observed = text.trim() ? outputObserved() : undefined;
    const firstText = source === 'assistant' && text.trim() ? trace?.markOnce('first.text') : undefined;
    await Promise.all([deps.onEmit?.(text, source), observed, firstText]);
  }); });

  // What the turn says to people: all its closing text, not just the last segment (#1099).
  const answer = new TurnAnswer();

  // The Do agent always; every agent of a shared conversation when the
  // workflow says it resumes them (TurnInput.resumable).
  const resumable = input.role === 'do' || input.resumable === true;
  // The agents that work on the change itself: the main one and those called in.
  const changesWork = input.role === 'do' || input.role === 'agent';
  const changesWorkRefusal = (what: string) => input.role === 'confirm'
    ? `a Reviewer judges the change it was shown, so it does not ${what}: decide with confirm_decision, and say what should change ("revise").`
    : input.role === 'responder'
      ? `a Responder answers a question, so it does not ${what}: give your answer in your reply.`
      : `this one-shot step of an older run does not ${what}: a branch added here would land without a Review.`;
  const ctx: PlatformToolContext = {
    taskId: deps.spendCtx?.taskId ?? input.world?.handle?.id,
    role: input.role,
    ...(input.agent ? { agent: input.agent } : {}),
    openPr(description) {
      // Finishing hands the task's whole proposal to Review: the main agent,
      // which drives the task and knows when all of it is done, decides that
      // (wiki features/collaboration-model § Kept exceptions). Another agent's
      // part reaches Review with it, or as its own branch's pull request.
      if (input.role !== 'do') throw new Error(input.role === 'agent'
        ? 'open_pr without a branch finishes the whole task, which its main agent ("Agent") decides: say in your reply that your part is ready (it goes to whoever called you). To have a branch of your own reviewed and landed now, call open_pr with that branch.'
        : `open_pr finishes the task's work, which its main agent ("Agent") decides; as ${input.role === 'confirm' ? 'its Reviewer, decide with confirm_decision' : input.role === 'responder' ? 'its Responder, give your answer in your reply' : 'this step, finish your turn'}.`);
      openPrRequested = true;
      completed = true;
      // It rides on the review info, which the workflow keeps across turns
      // and runs: the newest description stands until another replaces it.
      if (description) reviewInfo = { ...reviewInfo, pullRequestDescription: description };
      return journal();
    },
    // Optional, structured task-finish annotation. Provider completion is established
    // independently by the adapter's verified terminal event; this tool may add a summary
    // but is no longer required to make an ordinary successful turn count as finished.
    // `completed` is retained because immutable workflow v1.0/v1.1 histories consume it.
    signalCompletion(summary) {
      completed = true;
      if (summary && !reviewInfo?.summary) reviewInfo = { ...reviewInfo, summary };
      return journal();
    },
    resolveDecision(t) {
      resolution = t;
      completed = true; // a decision ends the resolve turn
      return journal();
    },
    confirmDecision(d) {
      confirmDecision = d;
      completed = true; // a verdict ends the confirm turn
      return journal();
    },
    async createReviewInfo(info) {
      // Providers can dispatch tools concurrently. Serialize accumulation with
      // publication so an overlapping call cannot overwrite another's actions.
      const publication = reviewPublication.then(async () => {
        const { remove, ...call } = validateReviewInfoCall(info);
        const actions = call.actions || remove
          ? mergeReviewActions(await currentActions(), call.actions ?? [], remove) : reviewInfo?.actions;
        const supplied = Object.fromEntries(Object.entries(call).filter(([, value]) => value !== undefined));
        const nextReviewInfo = { ...reviewInfo, ...supplied, ...(actions ? { actions } : {}) };
        assertReviewInfoTotal(nextReviewInfo);
        await deps.onReviewInfo?.(nextReviewInfo, info);
        reviewInfo = nextReviewInfo;
        await journal();
      });
      // A rejected attachment must not prevent the agent correcting it later.
      reviewPublication = publication.catch(() => {});
      await publication;
    },
    async createSubTask(t) {
      // A draft is a task now, not a request for the end of the turn: nothing
      // of this turn's is journaled for it.
      if (t.draft) {
        if (!deps.createSubTaskDraft) throw new Error('draft sub-tasks are unavailable in this turn');
        return deps.createSubTaskDraft({ title: t.title, prompt: t.prompt, ...(t.params !== undefined ? { params: t.params } : {}) });
      }
      // Unvalidated params never reach a child: without a validator, refuse them.
      // With one, it runs even without params: it chooses the child's data.
      if (t.params !== undefined && !deps.subTaskParams) throw new Error('sub-task params are unavailable in this turn');
      const { params, dataChoices } = deps.subTaskParams ? (await deps.subTaskParams(t.params)) : { params: undefined, dataChoices: [] };
      addOnce(subTasks, { title: t.title, prompt: t.prompt, ...(params ? { params } : {}) });
      await journal();
      return { dataChoices };
    },
    respondToSubTask(r) {
      addOnce(subTaskResponses, r);
      return journal();
    },
    raiseToParent(r) {
      raise = r;
      return journal();
    },
    waitForSubtasks() {
      if (!resumable) throw new Error('nothing resumes this turn after a wait: it is a one-shot step of an older run. Finish the turn instead.');
      waitForSubtasks = true;
      return journal();
    },
    requestWait(next) {
      // Every agent of a shared conversation is resumed after its pause
      // (software-dev-participant-waits-v1); only an older run's one-shot
      // step (a legacy Merge/Resolve turn, a pre-1.27 Reviewer or Responder)
      // has nothing that would resume it.
      if (!resumable) throw new Error('nothing resumes this turn after a pause: it is a one-shot step of an older run. Finish the turn instead (a job you started keeps running; its log stays in .karmax-injection/jobs/<id>/).');
      wait = next;
      return journal();
    },
    jobStarted(id) {
      if (!jobsStarted.includes(id)) jobsStarted.push(id);
      return journal();
    },
    saveSkill(s) {
      skills.push(s);
      return journal();
    },
    followUpsDelivered(index) {
      if (delivered !== undefined && index <= delivered) return;
      delivered = index;
      void journal();
    },
    // Do the checkout NOW, so the agent can work in the new branch for the rest
    // of this turn, and hand the updated handle back for the workflow to adopt.
    async addCheckout(spec) {
      // The agents that work on the change: the main agent and agents called
      // in (software-dev-participant-waits-v1 adopts their handle, and every
      // branch reaches Review). Every activity re-opens the world from the
      // DURABLE handle (activities/core.ts `ensureRunnerLease`), so a branch
      // added by a Reviewer, Responder, or an older run's Merge/Resolve step —
      // turns that run after or beside a Review — would be persisted and then
      // landed by a merge nobody reviewed.
      if (!changesWork) throw new Error(changesWorkRefusal('add branches'));
      if (!input.world.addCheckout) {
        throw new Error(`the "${input.world.handle.kind}" world backend cannot add branches`);
      }
      worldHandle = await input.world.addCheckout(spec);
      const added = worldHandle.repos?.[worldHandle.repos.length - 1];
      if (!added) throw new Error('checkout was not recorded on the world handle');
      await journal();
      return { name: added.name, root: added.root, branch: added.branch };
    },
    // The branch's pull request opens (or, opened before, moves to this commit)
    // as its own sub-task, while the agent keeps working in its checkout.
    async shipBranch({ name, title, data, description }) {
      if (!changesWork) throw new Error(changesWorkRefusal('open a branch\'s pull request'));
      const current = worldHandle ?? input.world.handle;
      // A retried turn asks again: the workflow answers a ship it already made.
      if (!deps.shipBranch) throw new Error('opening one branch\'s pull request is not available in this turn; finish with open_pr instead');
      const repos = worldRepos(current);
      const checkout = repos.find((repo) => repo.name === name) ?? repos.find((repo) => repo.branch === name);
      if (!checkout) throw new Error(`this task has no branch named "${name}"; its branches are ${repos.map((repo) => `"${repo.name}"`).join(', ')}`);
      const head = await input.world.exec('git', ['rev-parse', 'HEAD'], { cwd: checkout.root });
      if (head.code !== 0 || !head.stdout.trim()) throw new Error(`could not read the head of "${checkout.name}": ${head.stderr || head.stdout}`);
      const outcome = await deps.shipBranch({ name: checkout.name, ...(title ? { title } : {}), ...(data !== undefined ? { data } : {}),
        ...(description ? { description } : {}), head: head.stdout.trim(), handle: current });
      if (!outcome.ok) throw new Error(outcome.reason);
      if (!shipped.some((entry) => entry.childTaskId === outcome.childTaskId))
        shipped.push({ checkout: outcome.checkout, childTaskId: outcome.childTaskId, branch: outcome.branch });
      await journal();
      return { childTaskId: outcome.childTaskId, branch: outcome.branch, ...(outcome.updated ? { updated: true } : {}) };
    },
    async requestSpend(args) {
      if (!deps.budget || !deps.spendCtx) return { status: 'denied', reason: 'payments not configured' };
      const asked = await deps.budget.request(deps.spendCtx, args);
      const outcome = (await deps.onSpend?.(args, asked)) ?? asked;
      // Surface a pending spend so a person can fund or approve it, published
      // like create_review_info: at once, not when the turn ends (#960).
      if (outcome.status !== 'granted') {
        const note = spendReviewSummary(outcome, args);
        const actions: ReviewAction[] = outcome.requestId && (outcome.status === 'needs_approval' || outcome.status === 'needs_funding')
          ? [
              { kind: 'payment', label: outcome.status === 'needs_funding' ? 'Retry after funding' : 'Approve spend',
                requestId: outcome.requestId, operation: 'approve' },
              // A person's card: its owner may let this task's person pay with it from now on.
              ...(outcome.ownerUserId && outcome.status === 'needs_approval'
                ? [{ kind: 'payment' as const, label: 'Always allow', requestId: outcome.requestId, operation: 'always' as const }] : []),
              { kind: 'payment', label: 'Deny spend', requestId: outcome.requestId, operation: 'deny' },
              // Its request goes with it, so it goes once the request is resolved.
              ...(outcome.fundingUrl
                ? [{ kind: 'open' as const, label: 'Fund in Stripe', target: outcome.fundingUrl, requestId: outcome.requestId }]
                : []),
            ]
          : [];
        const supplied: ReviewInfo = { summary: note, ...(actions.length ? { actions } : {}) };
        const publication = reviewPublication.then(async () => {
          const shown = await currentActions().catch(() => undefined);
          // Not knowing what Review shows, it would replace it: leave it, as for a failed save.
          if (!shown) return;
          const nextReviewInfo = { ...reviewInfo, summary: note, actions: [...shown, ...actions] };
          // The spend's own record is already saved: failing to show it must not fail the tool.
          await Promise.resolve(deps.onReviewInfo?.(nextReviewInfo, supplied)).catch(() => {});
          reviewInfo = nextReviewInfo;
          await journal();
        });
        reviewPublication = publication.catch(() => {});
        await publication;
      }
      return outcome;
    },
    async platformRequest(method, path, body) {
      if (!deps.platformRequest) throw new Error(`${BRAND} gateway is unavailable to this turn`);
      return deps.platformRequest(method, path, body);
    },
    async platformDownload(path) {
      if (!deps.platformDownload) throw new Error(`${BRAND} gateway is unavailable to this turn`);
      return deps.platformDownload(path);
    },
    async platformUpload(path, body, size, contentType) {
      if (!deps.platformUpload) throw new Error(`${BRAND} gateway is unavailable to this turn`);
      return deps.platformUpload(path, body, size, contentType);
    },
    fillPaymentCard: deps.fillPaymentCard,
    emit(text, source) { output.emit(text, source); },
    emitActivity(given) {
      // Every harness's ids, however long, are recorded and sent short.
      const id = boundedStepId(given.id), activity = id === given.id ? given : { ...given, id };
      output.flush(); answer.observe(activity);
      const counted = stalled ? {} : progress.observe(activity);
      if (counted.save) void journal();
      if (counted.fired) { stalled = counted.fired; guardStop.abort(counted.fired); }
      return observe(async () => {
      const output = outputObserved();
      const firstText = activity.kind === 'message' && activity.title?.trim() ? trace?.markOnce('first.text') : undefined;
      await Promise.all([saysSomethingNew(activity) ? deps.onActivity?.(activity) : undefined, output, firstText]);
      if ((await trace?.enabled()) && ['tool', 'command', 'search', 'file', 'subagent'].includes(activity.kind)) {
        if (activity.phase === 'started' && !observedTools.has(activity.id) && trace)
          observedTools.set(activity.id, (await trace.start('tool.provider-observed', { itemId: activity.id, operation: activity.kind })));
        if (activity.phase === 'completed' || activity.phase === 'failed') {
          (await observedTools.get(activity.id)?.(activity.phase === 'failed' ? 'failed' : 'ok'));
          observedTools.delete(activity.id);
        }
      }
    }); },
    onSession: deps.onSession ? session => observe(() => deps.onSession!(session)) : undefined,
    reportUsage: deps.onProviderUsage,
    reportQuota: deps.onQuotaReading,
    signal: turnSignal,
    heartbeat: deps.heartbeat,
    ...(liveSecretEnv ? { onSecretEnvChange(listener: () => void | Promise<void>) {
      secretEnvListeners.add(listener);
      return () => { secretEnvListeners.delete(listener); };
    } } : {}),
    pullFollowUps: deps.pullFollowUps ? async (fromIndex) => {
      const messages = await deps.pullFollowUps!(fromIndex);
      for (const message of messages) (await trace?.markOnce('followup.offered', { requestId: `${trace.context.taskId}:${message.id}` }, `followup:${message.id}`));
      return messages;
    } : undefined,
  };

  const secretPoll = liveSecretEnv ? pollSecretEnv(liveSecretEnv, deps.pullSecretEnv!, secretEnvListeners) : undefined;
  let turn: AdapterTurn;
  try {
    await observe(() => deps.onActivity?.({ id: 'turn', kind: 'turn', phase: 'started', title: 'Agent started working' }));
    if (observerFailed) throw observerError;
    await deps.onProviderStart?.();
    // A task without a computer: tavya's own tools only, host-side on an API
    // key, or its login's CLI in the machine the activity gave it (harnessWorld).
    turn = isComputerlessWorld(input.world) ? await runComputerlessTurn(adapter, input, ctx) : await adapter.runTurn(input, ctx);
    // An adapter may return what it had once stopped: the turn still did nothing.
    if (stalled) throw stalled;
    deps.onProviderResult?.(turn);
    if (!deps.signal?.aborted) output.flush();
    await drainObservers();
    if (observerFailed) throw observerError;
    // An adapter may deliberately swallow its provider's AbortError so it can clean
    // up and return partial output (Claude SDK, Codex app-server/CLI). That partial
    // result is NOT a completed turn when the enclosing activity was cancelled. In
    // particular, Worker shutdown cancels in-flight activities; accepting the return
    // here turns a server restart into `needsInput` and advances Do -> Review.
    //
    // Keep this invariant at the provider-independent boundary: no adapter return
    // after cancellation can ever be interpreted as a successful turn, regardless
    // of role (Do/Confirm/Resolve/Merge) or provider-specific cleanup behaviour.
    if (deps.signal?.aborted) {
      throw deps.signal.reason instanceof Error ? deps.signal.reason : new Error('agent turn cancelled');
    }
    // This should be guaranteed by AdapterTurn's type, but enforce it at runtime too:
    // adapters and external packages are still JavaScript at the process boundary.
    if (turn.termination?.kind !== 'success') {
      throw new Error('agent provider ended without a verified successful terminal event');
    }
    (await trace?.mark('provider.completed', turn.usage));
    await observe(() => deps.onActivity?.({
      id: 'turn',
      kind: 'turn',
      phase: 'completed',
      title: 'Agent finished',
      ...(turn.termination.reason ? { detail: turn.termination.reason } : {}),
    }));
    if (observerFailed) throw observerError;
  } catch (caught) {
    // The guard stopped the adapter: whatever it threw for that, the cause is the guard's.
    const error = stalled && !deps.signal?.aborted ? stalled : caught;
    output.discard();
    // Someone stopped the agent or cancelled the task (not a worker shutdown,
    // which resumes the turn): that is not a failure.
    const reason = deps.signal?.aborted ? deps.signal.reason : undefined;
    const stopped = reason instanceof Error && reason.message === 'CANCELLED';
    // Its compute hold ran out (wiki features/managed-compute § Holds).
    const outOfCompute = reason instanceof Error && reason.name === 'ComputeCreditExhausted';
    await observe(() => deps.onActivity?.(stopped ? { id: 'turn', kind: 'turn', phase: 'stopped', title: 'Agent stopped' }
      : outOfCompute ? { id: 'turn', kind: 'turn', phase: 'stopped', title: 'Out of credits', detail: (reason as Error).message.slice(0, 1200) } : {
      id: 'turn',
      kind: 'turn',
      phase: 'failed',
      title: 'Agent turn failed',
      detail: error instanceof Error ? error.message.slice(0, 1200) : String(error).slice(0, 1200),
    }));
    throw error;
  } finally {
    output.discard();
    secretPoll?.();
    await drainObservers();
  }

  // Jobs this turn started and left running without pausing for them: report
  // them, so the workflow can ask the agent what it meant to do with them.
  let runningJobs: string[] | undefined;
  if (jobsStarted.length && !wait) {
    try {
      runningJobs = (await jobStatuses(input.world, jobsStarted)).filter((job) => job.state === 'running').map((job) => job.id);
    } catch { /* the turn's outcome never depends on this probe */ }
  }

  const said = answer.answer();
  return {
    session: turn.session,
    providerCompleted: true,
    providerTermination: turn.termination,
    completed,
    ...(openPrRequested ? { openPrRequested: true } : {}),
    ...(said ? { output: said.text, outputActivities: said.ids } : { output: turn.output }),
    usage: turn.usage,
    ...(turn.context ? { context: turn.context } : {}),
    delivered: turn.delivered,
    reviewInfo,
    resolution,
    confirmDecision,
    raise,
    waitForSubtasks,
    pendingSubagents: turn.pendingSubagents,
    pendingBackgroundShells: turn.pendingBackgroundShells,
    ...(turn.stoppedBackgroundShells?.length ? { stoppedBackgroundShells: turn.stoppedBackgroundShells } : {}),
    ...(wait ? { wait } : {}),
    ...(runningJobs?.length ? { runningJobs } : {}),
    subTasks: subTasks.length ? subTasks : undefined,
    subTaskResponses: subTaskResponses.length ? subTaskResponses : undefined,
    skills: skills.length ? skills : undefined,
    ...(worldHandle ? { worldHandle } : {}),
    ...(shipped.length ? { shipped } : {}),
    // Legacy v1.0/v1.1 workflows use this old no-signal marker. New versions use
    // providerCompleted and do not interpret a missing optional tool call as a stall.
    needsInput:
      !completed && subTasks.length === 0 && subTaskResponses.length === 0 && !raise &&
      !waitForSubtasks && !wait && !turn.pendingSubagents && !turn.pendingBackgroundShells,
  };
}
