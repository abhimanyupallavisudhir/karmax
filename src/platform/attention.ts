import type { Store } from '../store/db.js';
import { asksAnAuthorizer } from '../domain/authorizer-hold.js';
import {
  agentReviews, askSignature, CAUSES, conversationalTask, failureCause, judged, JUDGE_HOLD_MS, JUDGE_MAX_TRIES, JUDGE_PROMPT, judgeInput,
  judgeOutage, JudgeUnpaid, parseJudgment, sameAsk, saysAgentWasWrong, TOUCH_KINDS, TOUCH_KIND_NAMES, TOUCH_MERGE_MS, touchDetail, UNJUDGED, verdictOf,
  type Cause, type JudgeStatus, type Judgment, type TouchKind, type Verdict,
} from '../domain/attention.js';
import {
  approvedBefore, attentionEvents, attentionTasks, chatTaskIds, countJudgeTry, eventBounds, foldIntoTouch, insertTouch, judgeTouch,
  organizationsToJudge, readTaskStates, tickedYouSteps, touchesBetween, unjudgedTouches, writeTaskState, type TouchRow,
} from '../store/attention.js';
import { taskRequests } from './task-asks.js';
import { readOutcomes } from '../store/metrics.js';
import { CONNECTION_PREFIX } from '../integrations/connection-requests.js';
import type { RequestRecord } from '../domain/task-asks.js';
import { ComputeCreditExhausted } from '../world/managed-compute.js';
import { generate, GenerationUnavailable, type GenerationDeps } from '../agent/generation.js';

/**
 * People's attention (wiki features/attention): the projector that turns the
 * event log into touches, one per time a person had to act for work to go on,
 * and the report the Insights page, the API and the attention_report tool read.
 *
 * The projector reads `events` past a cursor (kv `attention:cursor`) in
 * bounded ranges of seqs, keeps each task's open wait and recent asks in
 * `attention_tasks`, and writes touches under ids derived from the events
 * that were the acts, so a replay, a second pass or a second process writes
 * nothing new. The same code backfills: a fresh cursor starts a week before
 * the 30 days it records (to learn what each task was waiting on). It runs
 * beside the writers, never inside them: a bug here can delay a touch, never
 * fail an event (wiki incidents/lessons, #1105).
 */

/** The events that raise, answer or explain a touch. */
export const ATTENTION_EVENT_TYPES = [
  'view.updated', 'conversation.message', 'task.transition-requested', 'task.confirmation-voted', 'review.updated',
  'permission.approval-requested', 'authorization.approval-requested', 'credential.approval-requested', 'repository-access.approval-requested',
  'mcp.elicitation-requested', 'connection.requested', 'spend.approval-requested', 'environment.approval-requested',
  'permission.approval-resolved', 'authorization.approval-resolved', 'credential.approval-resolved', 'repository-access.approval-resolved',
  'mcp.elicitation-resolved', 'connection.resolved', 'spend.approval-resolved', 'environment.approval-resolved',
  // An Authorizer that asked people to decide (its defer, Authorizer first): their decision is theirs to make.
  'avatar.decision-missing',
] as const;
const RAISES = new Set<string>(ATTENTION_EVENT_TYPES.filter((type) => type.endsWith('-requested') || type === 'connection.requested'));
const RESOLVES = new Set<string>(ATTENTION_EVENT_TYPES.filter((type) => type.endsWith('-resolved') || type === 'connection.resolved'));

const CURSOR_KEY = 'attention:cursor';
const DAY = 86_400_000;
/** How long after a wait ended an act still answers it (an act's event can land after the view moved on). */
const LATE_ANSWER_MS = 2 * 60_000;
const RANGE = 20_000;
const MAX_ASKS = 40;

interface Wait {
  kind: 'ask' | 'review' | 'failed' | 'ci' | 'silent';
  since: number;
  sig?: string;
  detail?: string;
  error?: string;
  /** This ask was asked before: answered then, or still unanswered (its first time). */
  repeat?: 'answered' | 'unanswered';
  firstAt?: number;
  /** When a person answered it: a later act is a new touch, and the same ask again is asked again. */
  answeredAt?: number;
}
interface OpenRequest { kind: TouchKind; at: number; detail?: string; subject?: string; avatar?: boolean;
  /** Its Authorizer looked and asked people to decide (`avatar.decision-missing` with `deferred`). */
  asked?: boolean }
interface TaskState {
  /** The last event applied: a range applied again (a crash before the cursor moved) changes nothing. */
  seq?: number;
  wait?: Wait;
  closed?: Wait & { at: number };
  asks: Array<{ sig: string; at: number; answered?: boolean; firstAt?: number }>;
  requests: Record<string, OpenRequest>;
  last?: { id: string; kind: TouchKind; userId?: string; at: number; waitSince?: number };
}
interface Cursor { seq: number; recordFrom: number; todoAt: number; startedAt: number }
interface EventRow { seq: number; taskId: string; type: string; ts: number; payload: Record<string, any> }
interface TaskInfo { organizationId: string; projectId: string; params: Record<string, unknown> }

const freshState = (): TaskState => ({ asks: [], requests: {} });
const person = (by: unknown): string | undefined => {
  const value = String(by ?? '');
  if (!value) return undefined;
  if (value.startsWith('user:')) return value;
  return value.includes(':') ? undefined : `user:${value}`;
};

/** What a published view says the task waits on from people, if anything. */
export function personWait(payload: Record<string, any>, ts: number): Wait | undefined {
  const status = String(payload.status ?? '');
  const stage = String(payload.stage ?? '');
  if (status === 'done' || status === 'cancelled') return undefined;
  const detail = touchDetail(payload.waitingDetail ?? payload.waitingSummary);
  if (status === 'failed' || status === 'blocked' || stage === 'escalated')
    return { kind: 'failed', since: ts, ...(detail ? { detail } : {}), error: String(payload.error ?? payload.waitingDetail ?? '') };
  if (payload.waitingFor !== 'human') return undefined;
  if (stage === 'review') return { kind: 'review', since: ts, ...(detail ? { detail } : {}) };
  const reason = String(payload.waitingReason ?? '');
  // Before waitingReason was recorded, a CI hold said so in its words.
  if (reason === 'ci' || (!reason && stage === 'merge' && /\bCI\b|check(?:s)? fail/i.test(detail ?? ''))) return { kind: 'ci', since: ts, ...(detail ? { detail } : {}) };
  if (reason === 'error') return { kind: 'failed', since: ts, ...(detail ? { detail } : {}), error: String(payload.error ?? payload.waitingDetail ?? '') };
  if (/ended its turn without (?:a )?repl/i.test(detail ?? '')) return { kind: 'silent', since: ts, ...(detail ? { detail } : {}) };
  return { kind: 'ask', since: ts, ...(detail ? { detail } : {}), sig: askSignature(payload.waitingDetail ?? payload.waitingSummary) };
}

/** What a Confirm (or Retry) means in the wait it answers. */
function signalTouch(signal: string, wait: Wait | undefined, params: Record<string, unknown>): { kind: TouchKind; action: string; judgment: Judgment } | undefined {
  if (signal === 'openPr') return { kind: 'retry', action: 'open-pr', judgment: judged('no-pr', 0.8) };
  if (signal === 'retry') {
    if (wait?.kind === 'silent') return { kind: 'retry', action: 'retry', judgment: judged('silent-turn', 0.9) };
    if (wait?.kind === 'ci') return { kind: 'retry', action: 'retry', judgment: judged('ci-held', 0.85) };
    return { kind: 'retry', action: 'retry', judgment: wait?.kind === 'failed' ? failureCause(wait.error) : judged('task-failed', 0.5) };
  }
  if (signal !== 'confirm') return undefined;
  if (wait?.kind === 'ci') return { kind: 'retry', action: 'confirm', judgment: judged('ci-held', 0.85) };
  if (wait?.kind === 'failed') return { kind: 'retry', action: 'confirm', judgment: failureCause(wait.error) };
  if (wait?.kind === 'silent') return { kind: 'retry', action: 'confirm', judgment: judged('silent-turn', 0.85) };
  return { kind: 'review', action: 'confirm',
    judgment: agentReviews(params) ? judged('review-fell-through', 0.8) : judged('review', wait?.kind === 'review' ? 0.7 : 0.6) };
}

const REQUEST_KIND: Record<string, TouchKind> = {
  permission: 'approval', authorization: 'approval', credential: 'approval', 'repository-access': 'approval', 'mcp.elicitation': 'approval', environment: 'approval',
  connection: 'connect', spend: 'spend',
};
const requestFamily = (type: string) => type.replace(/\.approval-(?:requested|resolved)$|\.(?:requested|resolved)$/, '').replace(/-(?:requested|resolved)$/, '');

/** What a request is about, so the same request approved again is recognised. */
function requestSubject(type: string, payload: Record<string, any>): string | undefined {
  const family = requestFamily(type);
  if (family === 'permission' && Array.isArray(payload.capabilities)) return `perm:${[...payload.capabilities].map(String).sort().join(',')}`;
  if (family === 'credential' && payload.itemId) return `item:${payload.itemId}:${payload.mode ?? 'use'}`;
  if (family === 'connection' && payload.toolkit) return `app:${payload.toolkit}`;
  if (family === 'repository-access' && payload.slug) return `repo:${payload.slug}`;
  if (family === 'authorization' && payload.ask) return `auth:${askSignature(payload.ask).slice(0, 120)}`;
  return undefined;
}

export interface ProjectResult { events: number; touches: number; caughtUp: boolean; seq: number }

export class AttentionLedger {
  constructor(private readonly store: Store, private readonly options: {
    now?: () => number; backfillDays?: number; warmupDays?: number; range?: number;
  } = {}) {}

  private now() { return this.options.now?.() ?? Date.now(); }

  private async cursor(): Promise<Cursor> {
    const raw = await this.store.kvGet(CURSOR_KEY);
    if (raw) { try { return JSON.parse(raw) as Cursor; } catch { /* rebuilt below */ } }
    const now = this.now();
    const recordFrom = now - (this.options.backfillDays ?? 30) * DAY;
    const { max, firstAt } = await eventBounds(this.store.db, recordFrom - (this.options.warmupDays ?? 7) * DAY);
    return { seq: firstAt != null ? firstAt - 1 : max, recordFrom, todoAt: recordFrom, startedAt: now };
  }

  /** Where the record starts: touches before it were never projected (the backfill's reach). */
  async coverage(): Promise<{ from: number; seq: number } | undefined> {
    const raw = await this.store.kvGet(CURSOR_KEY);
    if (!raw) return undefined;
    try { const cursor = JSON.parse(raw) as Cursor; return { from: cursor.recordFrom, seq: cursor.seq }; } catch { return undefined; }
  }

  /** Project events past the cursor, a bounded range at a time, until caught up or out of time. */
  async project({ budgetMs = 5_000, signal }: { budgetMs?: number; signal?: AbortSignal } = {}): Promise<ProjectResult> {
    const started = Date.now();
    let cursor = await this.cursor();
    let events = 0, touches = 0;
    const watermark = await this.store.eventWatermark();
    const { max } = await eventBounds(this.store.db, Number.MAX_SAFE_INTEGER);
    const top = Math.min(max, watermark < 0 ? cursor.seq : watermark);
    while (cursor.seq < top && !signal?.aborted && Date.now() - started < budgetMs) {
      const through = Math.min(top, cursor.seq + (this.options.range ?? RANGE));
      const rows = (await attentionEvents(this.store.db, cursor.seq, through, ATTENTION_EVENT_TYPES)).map((row) => ({ ...row, payload: parse(row.payload) }));
      const written = await this.apply(rows, cursor);
      events += rows.length; touches += written;
      cursor = { ...cursor, seq: through };
      await this.store.kvSet(CURSOR_KEY, JSON.stringify(cursor));
    }
    // "You" steps people ticked (task_todos), since the last pass.
    const todoNow = this.now();
    touches += await this.recordYouSteps(cursor.todoAt, cursor.recordFrom);
    cursor = { ...cursor, todoAt: todoNow - 60_000 };
    await this.store.kvSet(CURSOR_KEY, JSON.stringify(cursor));
    return { events, touches, caughtUp: cursor.seq >= top, seq: cursor.seq };
  }

  private async recordYouSteps(since: number, recordFrom: number): Promise<number> {
    const ticked = await tickedYouSteps(this.store.db, Math.max(since, recordFrom));
    if (!ticked.length) return 0;
    const tasks = await attentionTasks(this.store.db, [...new Set(ticked.map((row) => row.taskId))]);
    let written = 0;
    for (const row of ticked) {
      const task = tasks.get(row.taskId);
      if (!task) continue;
      if (await insertTouch(this.store.db, {
        id: `todo:${row.taskId}:${row.id}`, organizationId: task.organizationId, projectId: task.projectId, taskId: row.taskId,
        kind: 'todo', action: 'tick', userId: row.doneBy, raisedAt: Math.min(row.createdAt, row.doneAt), answeredAt: row.doneAt,
        ...UNJUDGED, verdict: 'unsure', ...(touchDetail(row.text) ? { detail: touchDetail(row.text)! } : {}), acts: 1,
      })) written++;
    }
    return written;
  }

  /** Apply one range of events: each task's in seq order, then write what it found. */
  private async apply(rows: EventRow[], cursor: Cursor): Promise<number> {
    if (!rows.length) return 0;
    const taskIds = [...new Set(rows.map((row) => row.taskId))];
    const [states, tasks] = await Promise.all([readTaskStates(this.store.db, taskIds), attentionTasks(this.store.db, taskIds)]);
    const pending = new Map<string, TouchRow>();
    const folds: Array<{ id: string; userId?: string; detail?: string; judgment?: Judgment }> = [];
    const requestCache = new Map<string, Promise<RequestRecord[]>>();
    const requests = (task: TaskInfo, taskId: string) => {
      let cached = requestCache.get(taskId);
      if (!cached) requestCache.set(taskId, cached = taskRequests(this.store, task.organizationId, taskId).catch(() => []));
      return cached;
    };
    const touched = new Map<string, TaskState>();
    for (const row of rows) {
      const task = tasks.get(row.taskId);
      if (!task) continue;
      let loaded = touched.get(row.taskId);
      if (!loaded) {
        loaded = freshState();
        const raw = states.get(row.taskId);
        if (raw) { try { loaded = { ...freshState(), ...JSON.parse(raw) } as TaskState; } catch { /* fresh */ } }
        touched.set(row.taskId, loaded);
      }
      const state: TaskState = loaded;
      if (state.seq != null && row.seq <= state.seq) continue;
      state.seq = row.seq;
      const add = async (touch: Omit<TouchRow, 'organizationId' | 'projectId' | 'taskId' | 'verdict' | 'acts'> & { judgment: Judgment; merge?: boolean }) => {
        if (touch.answeredAt < cursor.recordFrom) return;
        const { judgment, merge, ...rest } = touch;
        const last = state.last;
        const waitSince = state.wait?.since ?? state.closed?.since;
        if (merge !== false && last && last.kind === touch.kind && touch.answeredAt - last.at <= TOUCH_MERGE_MS
          && (!last.userId || !touch.userId || last.userId === touch.userId) && last.waitSince === waitSince) {
          const earlier = pending.get(last.id);
          if (earlier) {
            earlier.acts++;
            earlier.userId ??= touch.userId;
            earlier.detail ??= touch.detail;
            if (judgment.judgedBy !== 'none' && (earlier.judgedBy === 'none' || earlier.confidence < judgment.confidence))
              Object.assign(earlier, { cause: judgment.cause, verdict: verdictOf(judgment.cause), confidence: judgment.confidence, judgedBy: judgment.judgedBy });
          } else folds.push({ id: last.id, ...(touch.userId ? { userId: touch.userId } : {}), ...(touch.detail ? { detail: touch.detail } : {}),
            ...(judgment.judgedBy !== 'none' ? { judgment } : {}) });
          last.at = touch.answeredAt;
          last.userId ??= touch.userId;
          return;
        }
        pending.set(touch.id, { ...rest, organizationId: task.organizationId, projectId: task.projectId, taskId: row.taskId,
          cause: judgment.cause, verdict: verdictOf(judgment.cause), confidence: judgment.confidence, judgedBy: judgment.judgedBy, acts: 1 });
        state.last = { id: touch.id, kind: touch.kind, ...(touch.userId ? { userId: touch.userId } : {}), at: touch.answeredAt, ...(waitSince ? { waitSince } : {}) };
      };
      await this.reduce(state, row, task, add, () => requests(task, row.taskId), pending);
    }
    let written = 0;
    await this.store.db.transaction(async () => {
      for (const touch of pending.values()) if (await insertTouch(this.store.db, touch)) written++;
      for (const fold of folds) await foldIntoTouch(this.store.db, fold.id, fold);
      const now = this.now();
      for (const [taskId, state] of touched) await writeTaskState(this.store.db, taskId, JSON.stringify(state), now);
    });
    return written;
  }

  /** One event's effect on its task's state, and the touch it was, if any. */
  private async reduce(state: TaskState, row: EventRow, task: TaskInfo,
    add: (touch: any) => Promise<void>, requests: () => Promise<RequestRecord[]>, pending: Map<string, TouchRow>): Promise<void> {
    const { type, payload, ts, seq } = row;
    // The wait an act answers: the open one, or one that ended a moment ago. Once
    // answered, an act after a burst's span is the person's own follow-up.
    const current = () => {
      const wait = state.wait ?? (state.closed && ts - state.closed.at <= LATE_ANSWER_MS ? state.closed : undefined);
      return wait?.answeredAt != null && ts - wait.answeredAt > TOUCH_MERGE_MS ? undefined : wait;
    };
    const id = `${row.taskId}:${seq}`;

    if (type === 'view.updated') {
      const next = personWait(payload, ts);
      const wait = state.wait;
      if (next && wait && next.kind === wait.kind && wait.answeredAt == null
        && (next.kind !== 'ask' || next.sig === wait.sig || sameAsk(next.sig ?? '', wait.sig ?? ''))) {
        if (next.detail) wait.detail = next.detail;
        if (next.error) wait.error = next.error;
        return;
      }
      if (wait) state.closed = { ...wait, at: ts };
      state.wait = next;
      if (next?.kind === 'ask' && next.sig) {
        const earlier = [...state.asks].reverse().find((ask) => sameAsk(ask.sig, next.sig!));
        // Asked again unanswered: still the first ask's question, waiting since then.
        if (earlier) { next.repeat = earlier.answered ? 'answered' : 'unanswered'; if (!earlier.answered) next.firstAt = earlier.firstAt ?? earlier.at; }
        state.asks.push({ sig: next.sig, at: ts, ...(next.firstAt ? { firstAt: next.firstAt } : {}) });
        if (state.asks.length > MAX_ASKS) state.asks.splice(0, state.asks.length - MAX_ASKS);
      }
      return;
    }

    if (type === 'conversation.message') {
      const message = payload.message ?? {};
      const userId = person(message.author);
      const text = String(message.text ?? '');
      if (message.role !== 'user' || !userId || !String(message.author).startsWith('user:') || /^\[tavya\b/i.test(text)) return;
      const wait = current();
      const mine = touchDetail(text);
      if (wait?.kind === 'ask') {
        const ask = [...state.asks].reverse().find((entry) => entry.sig === wait.sig);
        if (ask) ask.answered = true;
        wait.answeredAt ??= ts;
        return add({ id, kind: 'question', action: 'answer', userId, raisedAt: wait.firstAt ?? wait.since, answeredAt: ts,
          judgment: wait.repeat === 'answered' ? judged('asked-again', 0.9) : UNJUDGED, detail: wait.detail ?? mine });
      }
      if (wait?.kind === 'silent') return add({ id, kind: 'retry', action: 'message', userId, raisedAt: wait.since, answeredAt: ts, judgment: judged('silent-turn', 0.85), detail: wait.detail });
      if (wait?.kind === 'ci') return add({ id, kind: 'retry', action: 'message', userId, raisedAt: wait.since, answeredAt: ts, judgment: judged('ci-held', 0.85), detail: wait.detail });
      if (wait?.kind === 'failed') return add({ id, kind: 'retry', action: 'message', userId, raisedAt: wait.since, answeredAt: ts, judgment: failureCause(wait.error), detail: touchDetail(wait.error) ?? wait.detail });
      if (wait?.kind === 'review') return add({ id, kind: 'review', action: 'comment', userId, raisedAt: wait.since, answeredAt: ts,
        judgment: agentReviews(task.params) ? judged('review-fell-through', 0.75) : saysAgentWasWrong(text) ? judged('agent-wrong', 0.7) : UNJUDGED, detail: mine });
      // Nobody asked: a follow-up. In a conversation (Ask, a co-ordinator) talking is the work; only a correction counts.
      const wrong = saysAgentWasWrong(text);
      if (conversationalTask(task.params) && !wrong) return;
      return add({ id, kind: 'message', action: 'message', userId, raisedAt: ts, answeredAt: ts, judgment: wrong ? judged('agent-wrong', 0.7) : UNJUDGED, detail: mine });
    }

    if (type === 'task.transition-requested' || type === 'task.confirmation-voted') {
      let userId: string | undefined;
      let signal: string;
      if (type === 'task.confirmation-voted') {
        signal = 'confirm';
        userId = payload.userId ? `user:${payload.userId}` : undefined;
        // An agent standing in for the person (decision-maker.ts) is not the person stepping in.
        if (payload.by && payload.by !== userId) return;
      } else {
        signal = String(payload.signal ?? '');
        // Recorded since this change: who signalled, and whether a person did.
        if ('by' in payload) { userId = person(payload.person); if (!userId) return; }
        // Before it, a Confirm counts through its Review vote, which says who
        // (an agent standing in for the person included); Retry and Open PR
        // count with the person unknown.
        else if (signal === 'confirm') return;
      }
      const touch = signalTouch(signal, current(), task.params);
      if (!touch) return;
      const wait = current();
      return add({ id, ...touch, ...(userId ? { userId } : {}), raisedAt: wait?.since ?? ts, answeredAt: ts,
        detail: wait?.kind === 'failed' ? touchDetail(wait.error) ?? wait.detail : wait?.detail });
    }

    if (type === 'avatar.decision-missing') {
      const subject = payload.subject as { id?: unknown } | undefined;
      const open = typeof subject?.id === 'string' ? state.requests[subject.id] : undefined;
      if (open && payload.deferred) open.asked = true;
      return;
    }

    if (RAISES.has(type)) {
      const requestId = String(payload.requestId ?? payload.id ?? '');
      const family = requestFamily(type);
      const kind = REQUEST_KIND[family] ?? 'approval';
      if (!requestId) return;
      const avatar = asksAnAuthorizer(payload);
      const detail = touchDetail(payload.ask ?? payload.why ?? payload.reason ?? (payload.toolkit ? `Connect ${payload.toolkit}` : undefined));
      const subject = requestSubject(type, payload);
      state.requests[requestId] ??= { kind, at: ts, ...(detail ? { detail } : {}), ...(subject ? { subject } : {}), ...(avatar ? { avatar } : {}) };
      return;
    }

    if (RESOLVES.has(type) || (type === 'review.updated' && payload.requestId)) {
      const requestId = String(payload.requestId ?? '');
      if (!requestId) return;
      // Approved under a person's "Approve all I hold": nobody stepped in.
      if (payload.automatic === true) { delete state.requests[requestId]; return; }
      const open = state.requests[requestId];
      const record = (await requests()).find((entry) => entry.id === requestId);
      if (type === 'review.updated' && record?.kind !== 'spend') return;
      if (record?.state === 'open') return;
      // Who decided: the event says so for some kinds, the request's own record for all.
      let decider = person(payload.resolvedBy ?? payload.by) ?? (payload.resolvedBy || payload.by ? undefined : person(record?.decidedBy));
      if (!decider && !payload.resolvedBy && !payload.by && record && ['connection', 'account', 'project-account'].includes(record.kind))
        decider = await this.connectionSigner(requestId);
      if (!decider) return;
      delete state.requests[requestId];
      const kind: TouchKind = record ? (record.kind === 'spend' ? 'spend' : ['connection', 'account', 'project-account'].includes(record.kind) ? 'connect' : 'approval')
        : open?.kind ?? REQUEST_KIND[requestFamily(type)] ?? 'approval';
      const declined = record?.declined || payload.action === 'deny' || payload.status === 'denied';
      if (type === 'connection.resolved' && payload.status === 'superseded') return;
      const touchId = `req:${requestId}`;
      const subject = open?.subject ?? (record ? `${record.kind}:${askSignature(record.title).slice(0, 120)}` : undefined);
      let judgment: Judgment;
      if (declined) judgment = judged('refused', 0.8);
      else if (kind === 'spend') judgment = judged('money', 0.8);
      else if (kind === 'connect') judgment = /sign in again/i.test(record?.title ?? '') ? judged('sign-in-again', 0.8) : judged('access', 0.6);
      else if (open?.asked) judgment = judged('authorizer-asked', 0.9);
      else if (open?.avatar) judgment = judged('avatar-could', 0.8);
      else if (record?.kind === 'elicitation') judgment = UNJUDGED;
      else if (subject && (await approvedBefore(this.store.db, task.projectId, subject, ts, touchId)
        || [...pending.values()].some((touch) => touch.projectId === task.projectId && touch.subject === subject && touch.action === 'approve' && touch.id !== touchId)))
        judgment = judged('approved-before', 0.85);
      else judgment = judged('access', 0.6);
      const answeredAt = record?.decidedAt && Math.abs(record.decidedAt - ts) < DAY ? record.decidedAt : ts;
      return add({ id: touchId, kind, action: declined ? 'deny' : 'approve', userId: decider, raisedAt: Math.min(open?.at ?? record?.createdAt ?? ts, answeredAt),
        answeredAt, judgment, merge: false, ...(subject ? { subject } : {}), detail: open?.detail ?? touchDetail(record?.title) });
    }
  }

  /** Who signed in an app connection a task asked for. */
  private async connectionSigner(requestId: string): Promise<string | undefined> {
    try {
      const c = JSON.parse((await this.store.kvGet(CONNECTION_PREFIX + requestId)) ?? '{}') as { signedInBy?: string; ownerId?: string; status?: string };
      if (c.status !== 'active' && c.status !== 'denied') return undefined;
      return person(c.signedInBy ?? c.ownerId);
    } catch { return undefined; }
  }

  /** How the judge of an organization fares (wiki features/attention § Avoidable or necessary). */
  async judgeStatus(organizationId: string): Promise<JudgeStatus> {
    try { return JSON.parse((await this.store.kvGet(judgeStatusKey(organizationId))) ?? '{}') as JudgeStatus; } catch { return {}; }
  }

  /**
   * Let the cheap model judge touches no rule could, a few organizations at a
   * time. A touch the model failed on is tried alone, and after
   * JUDGE_MAX_TRIES is left "Not judged" for good, so it never holds back the
   * others; only a failure that is not the touches' own (no key, the
   * provider refusing or down: judgeOutage) rests the organization for an
   * hour. Each organization's last success and failure are kept for the page
   * and the CEO's alerts: a judge that stops judging is never silent (#1627).
   */
  async judge(ask: JudgeModel,
    { perOrganization = 40, batch = 20 }: { perOrganization?: number; batch?: number } = {}): Promise<number> {
    const since = this.now() - 90 * DAY;
    let judgedCount = 0;
    for (const organizationId of await organizationsToJudge(this.store.db, since, JUDGE_MAX_TRIES)) {
      const status = await this.judgeStatus(organizationId);
      if ((status.heldUntil ?? 0) > this.now()) continue;
      const touches = await unjudgedTouches(this.store.db, organizationId, since, perOrganization, JUDGE_MAX_TRIES);
      // Never tried: together. Failed before: alone, so a touch the model cannot judge fails only itself.
      const batches: TouchRow[][] = [];
      const fresh = touches.filter((touch) => !touch.judgeTries);
      for (let i = 0; i < fresh.length; i += batch) batches.push(fresh.slice(i, i + batch));
      for (const touch of touches) if (touch.judgeTries) batches.push([touch]);
      let ok = false, failure: string | undefined, outage = false, noKey = false;
      for (const items of batches) {
        let answer: string | undefined;
        try {
          answer = await ask(organizationId, JUDGE_PROMPT, judgeInput(items));
        } catch (error) {
          failure = (error instanceof Error ? error.message : String(error)).slice(0, 300);
          noKey = error instanceof JudgeUnpaid;
          outage = noKey || judgeOutage(error);
        }
        if (outage) break;
        const judgments = answer === undefined ? [] : parseJudgment(answer, items.length);
        const left: string[] = [];
        for (const [index, item] of items.entries()) {
          const judgment = judgments[index];
          if (!judgment) { left.push(item.id); continue; }
          await judgeTouch(this.store.db, item.id, judgment);
          judgedCount++;
          ok = true;
        }
        // What the model failed on, or left out, counts against those touches only.
        if (left.length) {
          await countJudgeTry(this.store.db, left);
          if (answer !== undefined && left.length === items.length) failure = `The model's answer judged none of ${items.length} (unreadable)`;
        }
      }
      if (!ok && !failure) continue;
      const now = this.now();
      const next: JudgeStatus = { ...status, ...(ok ? { okAt: now } : {}),
        ...(failure ? { failedAt: now, error: failure } : {}), ...(outage ? { heldUntil: now + JUDGE_HOLD_MS } : {}) };
      if (!outage) delete next.heldUntil;
      if (noKey) next.noKey = true;
      else if (failure || ok) delete next.noKey;
      if (failure && (outage || !ok)) console.warn(`  • Attention judge for ${organizationId} failed${outage ? ' (resting an hour)' : ''}: ${failure}`);
      await this.store.kvSet(judgeStatusKey(organizationId), JSON.stringify(next));
    }
    return judgedCount;
  }
}

const judgeStatusKey = (organizationId: string) => `attention:judge:${organizationId}`;

/** One answer of the judge's model: `prompt` its instructions, `input` the touches. Throws JudgeUnpaid when nothing can pay. */
export type JudgeModel = (organizationId: string, prompt: string, input: string) => Promise<string>;

/** The model that judges touches no rule could: cheap, fast, and served by
 * providers that keep no prompts, so it runs whatever the organization's Zero
 * data retention setting (generate routes by it: openRouterProvider). */
export const JUDGE_MODEL = 'google/gemini-3.6-flash';

/**
 * The judge's model, paid as every other model call of an organization's
 * own is (generate, the trigger gate): its own OpenRouter key, else its key
 * on tavya's account, on its compute credit (a fraction of a cent a batch).
 * Until tavya-error 51e958ea22ef12ab it read the retired Explain settings and
 * agent account keys only, so every organization whose OpenRouter key was
 * tavya's (13 of the 14 judged) stayed "no key" for good.
 */
export function attentionJudge(deps: GenerationDeps): JudgeModel {
  return async (organizationId, prompt, input) => {
    try {
      const result = await generate(deps, organizationId, { kind: 'text', model: JUDGE_MODEL, system: prompt, prompt: input,
        effort: 'low', maxTokens: 4000 });
      return result.text ?? '';
    } catch (error) {
      if (error instanceof GenerationUnavailable && error.reason === 'no-key')
        throw new JudgeUnpaid('Judging needs an OpenRouter API key: add one in Settings → Agents');
      if (error instanceof ComputeCreditExhausted) throw new JudgeUnpaid(error.message);
      throw error;
    }
  };
}

function parse(payload: string): Record<string, any> {
  try { return JSON.parse(payload) ?? {}; } catch { return {}; }
}

// ── the report ─────────────────────────────────────────────────────────────

export const ATTENTION_PERIODS = [7, 30, 90] as const;
const WEEKS = 12;
const EXAMPLES = 3;
const RIBBON_MAX = 2000;

export interface AttentionTotals {
  touches: number; avoidable: number; necessary: number; unsure: number;
  /** How long work waited on people, summed over the touches. */
  waitedMs: number; medianWaitMs: number | null;
  /** Tasks landed in the same days (metric_outcomes: Done with a pull request or as a report, each task once,
   * Ask and co-ordinator chats and tavya's smoke checks left out), exactly what the attentionPerTask alert divides by. */
  landed: number;
  /** Of `touches`, those in Ask and co-ordinator chats: counted, but not per task, since no chat counts as landed. */
  inChats: number;
  /** (touches − inChats) ÷ landed: both sides count the same tasks. */
  perTask: number | null;
  /** The touches on work (all but `inChats`) by verdict: what `perTask` counts, so a chart of it stacks these. */
  work: { touches: number; avoidable: number; necessary: number; unsure: number };
}
export interface AttentionTaskRef { taskId: string; projectId: string; num?: number; title?: string }
export interface AttentionReport {
  days: number; from: number; to: number; utcOffsetMinutes: number;
  filter: { projectId?: string; userId?: string };
  totals: AttentionTotals; previous: AttentionTotals;
  weeks: Array<AttentionTotals & { from: number; to: number; covered: boolean }>;
  kinds: Array<{ kind: TouchKind; label: string; tip: string; touches: number; avoidable: number; necessary: number; unsure: number; waitedMs: number }>;
  causes: Array<{ cause: Cause; label: string; tip: string; verdict: Verdict; touches: number; waitedMs: number; confidence: number;
    examples: AttentionTaskRef[] }>;
  judgedBy: { rule: number; model: number; none: number };
  /** How the model judge fares: `none` above is touches it has not judged yet; `gaveUp` of them it failed on JUDGE_MAX_TRIES times. */
  judge: JudgeStatus & { gaveUp: number };
  touches: Array<{ at: number; raisedAt: number; kind: TouchKind; cause: Cause; verdict: Verdict; confidence: number; acts: number;
    taskId: string; projectId: string; num?: number; title?: string; userId?: string; detail?: string }>;
  projects: Array<{ id: string; name: string; touches: number }>;
  people: Array<{ id: string; name: string; touches: number }>;
  coverage: { from?: number; notBackfilled: string[] };
}

const verdicts = (touches: readonly TouchRow[]) => ({
  touches: touches.length,
  avoidable: touches.filter((touch) => touch.verdict === 'avoidable').length,
  necessary: touches.filter((touch) => touch.verdict === 'necessary').length,
  unsure: touches.filter((touch) => touch.verdict === 'unsure').length,
});
const totalsOf = (touches: readonly TouchRow[], landed: number, chats: ReadonlySet<string>): AttentionTotals => {
  const work = touches.filter((touch) => !chats.has(touch.taskId));
  const inChats = touches.length - work.length;
  const waits = touches.map((touch) => Math.max(0, touch.answeredAt - touch.raisedAt));
  const sorted = [...waits].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return {
    ...verdicts(touches),
    waitedMs: waits.reduce((sum, value) => sum + value, 0),
    medianWaitMs: sorted.length ? (sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)) : null,
    landed, inChats, perTask: landed ? Math.round((work.length / landed) * 100) / 100 : null,
    work: verdicts(work),
  };
};

/** What the backfill could not see in events written before this release. */
export const NOT_BACKFILLED = [
  'Who pressed Retry or Send to Review (counted, the person unknown; an agent may have)',
  'Why a retried task had failed (its error was not in its events)',
  'Follow-ups in Ask and co-ordinator chats, except corrections',
];

export async function attentionReport(store: Store, organizationId: string, options: {
  days?: number; utcOffsetMinutes?: number; now?: number; projectId?: string; userId?: string;
  /** Projects whose task titles and excerpts the caller may read; others count, unnamed. */
  readable?: (projectId: string) => boolean | Promise<boolean>;
  coverageFrom?: number;
} = {}): Promise<AttentionReport> {
  const days = (ATTENTION_PERIODS as readonly number[]).includes(Number(options.days)) ? Number(options.days) : 30;
  const offset = Math.max(-14 * 60, Math.min(14 * 60, Math.round(Number(options.utcOffsetMinutes) || 0))) * 60_000;
  const now = options.now ?? Date.now();
  const today = Math.floor((now + offset) / DAY);
  const end = (today + 1) * DAY - offset;
  const from = end - days * DAY;
  const previousFrom = from - days * DAY;
  const weeksFrom = end - WEEKS * 7 * DAY;
  const filter = { ...(options.projectId ? { projectId: options.projectId } : {}), ...(options.userId ? { userId: options.userId } : {}) };
  const earliest = Math.min(previousFrom, weeksFrom);
  const [all, done, projects, judge] = await Promise.all([
    touchesBetween(store.db, organizationId, earliest, end, filter),
    // The denominator is the metrics' landed tasks, so this page and the attentionPerTask alert agree (#1627).
    readOutcomes(store.db, organizationId, earliest, end, options.projectId ? { projectId: options.projectId } : {})
      .then((rows) => rows.filter((row) => row.outcome === 'landed')),
    store.listProjects(),
    new AttentionLedger(store).judgeStatus(organizationId),
  ]);
  const chats = await chatTaskIds(store.db, [...new Set(all.map((touch) => touch.taskId))]);
  const inRange = (a: number, b: number) => all.filter((touch) => touch.answeredAt >= a && touch.answeredAt < b);
  const doneIn = (a: number, b: number) => done.filter((task) => task.at >= a && task.at < b).length;
  const window = inRange(from, end);
  const coverageFrom = options.coverageFrom;

  const readableCache = new Map<string, Promise<boolean>>();
  const readable = (projectId: string) => {
    let cached = readableCache.get(projectId);
    if (!cached) readableCache.set(projectId, cached = Promise.resolve(options.readable ? options.readable(projectId) : true).catch(() => false));
    return cached;
  };
  const taskCache = new Map<string, Promise<{ num?: number; title?: string }>>();
  const taskRef = async (taskId: string, projectId: string): Promise<AttentionTaskRef> => {
    if (!(await readable(projectId))) return { taskId, projectId };
    let cached = taskCache.get(taskId);
    if (!cached) taskCache.set(taskId, cached = store.taskMetadata(taskId).then((task) => task
      ? { ...(task.num != null ? { num: task.num } : {}), title: task.title } : {}).catch(() => ({})));
    return { taskId, projectId, ...(await cached) };
  };

  const kinds = TOUCH_KIND_NAMES.map((kind) => {
    const of = window.filter((touch) => touch.kind === kind);
    return { kind, label: TOUCH_KINDS[kind].label, tip: TOUCH_KINDS[kind].tip, touches: of.length,
      avoidable: of.filter((t) => t.verdict === 'avoidable').length, necessary: of.filter((t) => t.verdict === 'necessary').length,
      unsure: of.filter((t) => t.verdict === 'unsure').length, waitedMs: of.reduce((sum, t) => sum + Math.max(0, t.answeredAt - t.raisedAt), 0) };
  }).filter((kind) => kind.touches > 0).sort((a, b) => b.touches - a.touches);

  const byCause = new Map<Cause, TouchRow[]>();
  for (const touch of window) byCause.set(touch.cause, [...(byCause.get(touch.cause) ?? []), touch]);
  const causes = await Promise.all([...byCause].map(async ([cause, touches]) => {
    const examples: AttentionTaskRef[] = [];
    const seen = new Set<string>();
    for (const touch of [...touches].sort((a, b) => b.answeredAt - a.answeredAt)) {
      if (examples.length >= EXAMPLES) break;
      if (seen.has(touch.taskId)) continue;
      seen.add(touch.taskId);
      examples.push(await taskRef(touch.taskId, touch.projectId));
    }
    return { cause, label: CAUSES[cause].label, tip: CAUSES[cause].tip, verdict: verdictOf(cause), touches: touches.length,
      waitedMs: touches.reduce((sum, t) => sum + Math.max(0, t.answeredAt - t.raisedAt), 0),
      confidence: Math.round((touches.reduce((sum, t) => sum + t.confidence, 0) / touches.length) * 100) / 100, examples };
  }));
  // Avoidable first, then by how many; the page ranks the avoidable ones.
  const order: Record<Verdict, number> = { avoidable: 0, necessary: 1, unsure: 2 };
  causes.sort((a, b) => order[a.verdict] - order[b.verdict] || b.touches - a.touches || b.waitedMs - a.waitedMs);

  const weeks = Array.from({ length: WEEKS }, (_, index) => {
    const weekTo = end - (WEEKS - 1 - index) * 7 * DAY;
    const weekFrom = weekTo - 7 * DAY;
    return { from: weekFrom, to: weekTo, covered: coverageFrom == null || weekFrom >= coverageFrom - DAY,
      ...totalsOf(inRange(weekFrom, weekTo), doneIn(weekFrom, weekTo), chats) };
  });

  const ribbon = await Promise.all(window.slice(-RIBBON_MAX).map(async (touch) => {
    const ref = await taskRef(touch.taskId, touch.projectId);
    const named = await readable(touch.projectId);
    return { at: touch.answeredAt, raisedAt: touch.raisedAt, kind: touch.kind, cause: touch.cause, verdict: touch.verdict,
      confidence: touch.confidence, acts: touch.acts, ...ref, ...(touch.userId ? { userId: touch.userId } : {}),
      ...(named && touch.detail ? { detail: touch.detail } : {}) };
  }));

  // The filters' choices, from the whole organization's window (not the filtered one).
  const unfiltered = filter.projectId || filter.userId ? await touchesBetween(store.db, organizationId, from, end) : window;
  const count = (key: (touch: TouchRow) => string | undefined) => {
    const counts = new Map<string, number>();
    for (const touch of unfiltered) { const k = key(touch); if (k) counts.set(k, (counts.get(k) ?? 0) + 1); }
    return [...counts].sort((a, b) => b[1] - a[1]);
  };
  const projectName = new Map(projects.map((project) => [project.id, project.name]));
  const people = await Promise.all(count((touch) => touch.userId).map(async ([id, touches]) => ({ id, touches,
    name: (await store.userDisplayName(id.replace(/^user:/, '')).catch(() => undefined)) ?? 'A member' })));
  const projectChoices = await Promise.all(count((touch) => touch.projectId).map(async ([id, touches]) => ({ id, touches,
    name: (await readable(id)) ? projectName.get(id) ?? id : 'Another project' })));

  const judgedBy = { rule: 0, model: 0, none: 0 };
  for (const touch of window) judgedBy[touch.judgedBy]++;
  const gaveUp = window.filter((touch) => touch.judgedBy === 'none' && (touch.judgeTries ?? 0) >= JUDGE_MAX_TRIES).length;
  return {
    days, from, to: now, utcOffsetMinutes: offset / 60_000, filter,
    totals: totalsOf(window, doneIn(from, end), chats), previous: totalsOf(inRange(previousFrom, from), doneIn(previousFrom, from), chats),
    weeks, kinds, causes, judgedBy, judge: { ...judge, gaveUp }, touches: ribbon, projects: projectChoices, people,
    coverage: { ...(coverageFrom != null ? { from: coverageFrom } : {}), notBackfilled: NOT_BACKFILLED },
  };
}
