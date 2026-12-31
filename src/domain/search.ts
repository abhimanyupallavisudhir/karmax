/**
 * Task search + organization engine.
 *
 * A *view* IS a *query*: every task-list surface is the result of evaluating a
 * `TaskQuery` (free text + structured filters + sort + group) against the project's
 * tasks. This module is the single source of truth — the **searchable-field registry**
 * (`FIELDS`) below drives three consumers that would otherwise drift apart:
 *   1. the query-language parser/stringifier (`query-language.ts`),
 *   2. this evaluator (`evaluateQuery`),
 *   3. the UI's filter / sort / group menus (which read `FIELDS` over the wire).
 *
 * Deliberately PURE (no Node imports, no clock/random): `now` is passed in. That keeps
 * it usable from the deterministic-ish gateway path AND unit-testable with a fixed clock
 * (tests/search.test.ts) without booting Temporal.
 */
import { TaskRecord, TaskQuery, FilterClause, Tag, SortClause, PRIORITIES, AttentionAsk, URGENCY_LEVELS, type Urgency } from './types.js';
import { normalizeTriggers, isRecurring, isSeries, nextCronFire, TaskTrigger } from './triggers.js';
import { RESOLVE_AGENT_ENABLED } from '../config/features.js';
import { AUTHORIZER_FACET, OLD_AUTHORIZER_FACETS } from './authorizer.js';
import { reviewAwaitsWork } from './agents-at-work.js';

/** A task as seen by search: the stored record, whose `lastView`/`tags` are hydrated. */
export type SearchTask = TaskRecord;

/**
 * Context threaded through the evaluator. Public callers pass `{ now, tags }`;
 * `evaluateQuery` enriches it with cross-task indices (id→num, reverse dependency
 * edges) so relational + time-based fields (`nextRun`, `dependsOn`, `blocks`) can
 * resolve. `now` is passed in (not read from a clock) to keep this module pure.
 */
export interface EvalContext {
  now: number;
  /** Project tag catalogue, for hierarchy expansion + name/path resolution. */
  tags?: Tag[];
  /** Authenticated user, used only for caller-relative facets such as `is:mine`
   *  and for resolving `for:me`. */
  userId?: string;
  /**
   * userId → task id → the live asks routed to that person: their inbox kinds
   * (`review-requested`, `escalated`, `approval-requested`, `assigned`,
   * `mentioned`) and when the newest arrived. The API precomputes it from the
   * inbox for the caller and the people a query's `for:` clauses name, so this
   * module stays pure. Absent ⇒ nobody has an ask.
   */
  attention?: Map<string, Map<string, AttentionAsk>>;
  /** Lower-cased person name or email → userId, for `for:<name|email>` (the
   *  organization's members; anything else matches nobody). */
  people?: Map<string, string>;
  /** project id → its name and URL slug, for `project:` and `group:project`. */
  projects?: Map<string, { name: string; slug?: string }>;
  /** Ids of live series the evaluated tasks don't include (an archived series
   *  skipped by the read), so their runs still nest. Series among the evaluated
   *  tasks are found by themselves. */
  seriesIds?: Set<string>;
  /** The CEOs this list is about (wiki features/coordinator § CEOs): they lead
   *  it and are always for whoever sees it. A project's list: its own CEO; an
   *  organization-wide one: only the organization's. The API reads them whether
   *  or not they would otherwise match. */
  ceos?: Set<string>;
}
export interface FieldContext extends EvalContext {
  /** task id → per-project number, so deps can be shown/matched as `#num`. */
  idToNum?: Map<string, number>;
  /** dep-task-id → the tasks that depend on it (reverse edges, for `blocks:`). */
  blockedBy?: Map<string, SearchTask[]>;
  /**
   * task id → its soonest upcoming schedule fire, precomputed once per query.
   * `nextCronFire` walks the calendar minute by minute in the worst case (`29 2`
   * is ~2900 day-steps), and the `nextRun` sort key is read inside the comparator
   * — so without this it ran O(n log n) times per sort of the built-in
   * "Scheduled" view. Absent ⇒ fall back to computing on demand.
   */
  nextRun?: Map<string, number | undefined>;
  /** The asks of each person the query's positive `for:` clauses name. */
  askedOf?: Map<string, AttentionAsk>[];
  /** Every live series a run may nest under (see `isSeries`). */
  series?: Set<string>;
}

export type FieldType = 'text' | 'enum' | 'number' | 'date' | 'tag' | 'facet';

export interface FieldOption {
  value: string;
  label: string;
}

export interface FieldDef {
  key: string;
  label: string;
  type: FieldType;
  /** Alternate keys accepted by the parser (e.g. `label` → `tag`). */
  aliases?: string[];
  /** Fixed choices for enum/facet fields (drives the UI menu + validation). */
  options?: FieldOption[];
  /** Can this field be grouped by? */
  groupable?: boolean;
  /** Grouping-only pseudo-field — offered in the group menu but not the filter menu. */
  groupOnly?: boolean;
  /** For `tag`-typed fields: restrict the section forest to tags of this kind. */
  tagKind?: 'type' | 'topic' | 'flag';
  /** Can this field be sorted by? */
  sortable?: boolean;
  /** Extract the comparable value(s) used for filtering + grouping. `ctx` carries `now`
   *  + cross-task indices for time-based / relational fields; simple fields ignore it. */
  get(t: SearchTask, ctx?: FieldContext): string | number | string[] | undefined;
  /** Extract a sort key (numbers sort numerically; strings lexically). */
  sortKey?(t: SearchTask, ctx?: FieldContext): number | string;
  /** Exact-match override for fields whose values name something to resolve (a
   *  person, a project) rather than text to search. Replaces the type's matcher. */
  matches?(t: SearchTask, value: string, ctx: FieldContext): boolean;
}

// ─── helpers to read live state off the cached view ──────────────────────────
/**
 * A task gated behind an as-yet-unfired trigger (scheduled/dependency/event) is
 * *armed*: stored-not-started, so it has no `lastView` and would otherwise read as
 * `active`. Surface it as its own `armed` state so search/organization sees it.
 * Its `triggerState` says so too: a public row (src/platform/public-view.ts)
 * keeps only its schedule triggers, and one armed on other tasks or events
 * keeps none.
 */
const isArmed = (t: SearchTask): boolean =>
  (normalizeTriggers(t.params).length > 0 || t.params?.triggerState === 'armed') && t.params?.triggerState !== 'fired' && !t.lastView;
/** Asked to run, held until someone approves the authorization its creator could not grant. */
export const awaitingApproval = (t: { params?: Record<string, unknown> }): boolean =>
  !!t.params?.draft && !!t.params?._awaitingApproval;
/** Saved as an Avatar without running (wiki features/avatars): it rests in the
 * Avatar stage, finished as far as lists go, and stays editable like a draft. */
export const restingAvatar = (t: { params?: Record<string, unknown>; lastView?: unknown }): boolean =>
  !!t.params?.avatar && !!t.params?.draft && !t.lastView;
const status = (t: SearchTask) => t.lastView?.status
  ?? (restingAvatar(t) ? 'done' : awaitingApproval(t) ? 'waiting' : isArmed(t) ? 'armed' : 'active');
/** A CEO this list is about (`ctx.ceos`), still running or there to start: it
 * leads the list, and is always for whoever sees it, as if it always waited on
 * them. One cancelled or finished is not. */
export const isCeo = (t: SearchTask, ctx?: { ceos?: Set<string> }): boolean =>
  !!ctx?.ceos?.has(t.id) && !!t.params?.coordinator && !['cancelled', 'done'].includes(status(t));
/** The armed-aware status of a task (exported so compact projections agree with search). */
export function taskStatus(t: SearchTask): string {
  return status(t);
}
const stage = (t: SearchTask) => t.lastView?.stage ?? (restingAvatar(t) ? 'avatar' : 'setup');
const lc = (s: unknown) => String(s ?? '').toLowerCase();

const STATUS_OPTIONS: FieldOption[] = [
  { value: 'armed', label: 'Waiting for trigger' },
  { value: 'active', label: 'Active' },
  { value: 'waiting', label: 'Waiting' },
  { value: 'blocked', label: 'Blocked' },
  { value: 'done', label: 'Done' },
  { value: 'failed', label: 'Failed' },
  { value: 'cancelled', label: 'Cancelled' },
];
const STAGE_OPTIONS: FieldOption[] = ['setup', 'do', 'review', 'pr', 'merge', 'done', ...(RESOLVE_AGENT_ENABLED ? ['resolve'] : []), 'escalated', 'cancelled', 'failed', 'avatar'].map((s) => ({ value: s, label: s === 'avatar' ? 'Authorizer' : s[0]!.toUpperCase() + s.slice(1) }));
const PRIORITY_OPTIONS: FieldOption[] = PRIORITIES.map((p, i) => ({ value: String(i), label: p[0]!.toUpperCase() + p.slice(1) }));

/**
 * The facets a task satisfies right now — powers `is:` queries (`is:draft`, `is:open`, …).
 * A single extensible bucket beats a pseudo-field per boolean.
 */
export const FACET_OPTIONS: FieldOption[] = [
  { value: 'draft', label: 'Draft' },
  { value: AUTHORIZER_FACET, label: 'Authorizer (forks act with its authorization)' },
  { value: 'awaiting-approval', label: 'Waiting for approval' },
  { value: 'archived', label: 'Archived' },
  { value: 'active', label: 'Running' },
  { value: 'waiting', label: 'Waiting' },
  { value: 'blocked', label: 'Blocked' },
  { value: 'done', label: 'Done' },
  { value: 'open', label: 'Open (not done/cancelled/failed)' },
  { value: 'escalated', label: 'Escalated' },
  { value: 'subtask', label: 'Sub-task' },
  { value: 'parent', label: 'Has sub-tasks' },
  { value: 'pr', label: 'Has PR' },
  { value: 'tagged', label: 'Tagged' },
  { value: 'untagged', label: 'Untagged' },
  { value: 'prioritized', label: 'Prioritized' },
  { value: 'mine', label: 'Assigned to me' },
  { value: 'unassigned', label: 'Unassigned' },
  { value: 'my-review', label: 'Needs my review' },
  { value: 'my-draft', label: 'My draft' },
  // ── trigger / schedule / series facets (dependencies, cron, repeatable) ──
  { value: 'triggered', label: 'Has a trigger' },
  { value: 'armed', label: 'Waiting for trigger' },
  { value: 'scheduled', label: 'Scheduled (cron / one-shot)' },
  { value: 'recurring', label: 'Recurring (cron or repeatable)' },
  { value: 'blocked-on-deps', label: 'Waiting on a dependency' },
  { value: 'series', label: 'Repeatable task' },
  { value: 'run', label: 'A run of a repeatable task' },
  { value: 'folded', label: 'Folded (a sub-task or run with nothing for you)' },
];

function facetsOf(t: SearchTask, ctx?: FieldContext): string[] {
  const f: string[] = [];
  const st = status(t);
  if (awaitingApproval(t)) f.push('awaiting-approval');
  else if (t.params?.draft && !restingAvatar(t)) f.push('draft');
  // `is:authorized-agent` and `is:avatar` are the word's old forms, kept working (src/domain/authorizer.ts).
  if (t.params?.avatar) f.push(AUTHORIZER_FACET, ...OLD_AUTHORIZER_FACETS);
  if (t.params?.archived) f.push('archived');
  f.push(st);
  if (!['done', 'failed', 'cancelled'].includes(st)) f.push('open');
  if (stage(t) === 'escalated') f.push('escalated');
  if (t.parentTaskId) f.push('subtask');
  if (t.lastView?.subTasks?.length) f.push('parent');
  if (t.lastView?.pr) f.push('pr');
  f.push(t.tags?.length ? 'tagged' : 'untagged');
  if (typeof t.params?.priority === 'number' && t.params.priority > 0) f.push('prioritized');
  if (!t.assignee) f.push('unassigned');
  if (ctx?.userId && t.assignee?.kind === 'user' && t.assignee.userId === ctx.userId) f.push('mine');
  if (ctx?.userId && t.reviewers?.includes(ctx.userId)
    && stage(t) === 'review' && status(t) === 'waiting') f.push('my-review');
  if (ctx?.userId && myDraft(t, ctx.userId)) f.push('my-draft');
  // Trigger/series facets — read straight off params (already loaded on the record).
  const triggers = normalizeTriggers(t.params);
  if (triggers.length) f.push('triggered');
  if (isArmed(t)) f.push('armed');
  if (triggers.some((x) => x.kind === 'schedule')) f.push('scheduled');
  if (triggers.some(isRecurring) || t.params?.repeatable) f.push('recurring');
  if (isArmed(t) && triggers.some((x) => x.kind === 'dependency')) f.push('blocked-on-deps');
  if (isSeries(t.params)) f.push('series');
  // A run is nested under its series row, so only while that series is live:
  // once it is un-ticked, moved to drafts or deleted, the run is an ordinary task.
  const runOf = t.params?.runOf;
  if (typeof runOf === 'string' && (ctx?.series ? ctx.series.has(runOf) : true)) f.push('run');
  // Lists fold sub-tasks into their parent and runs into their series
  // (`-is:folded`), except those that need the viewer, so that `for:me` narrows
  // a list rather than showing rows it hides (pramana#149).
  if ((f.includes('subtask') || f.includes('run')) && !(ctx?.userId && attentionReasons(t, ctx.userId, ctx).length))
    f.push('folded');
  return f;
}

// ─── trigger / schedule / dependency reads (this feature) ────────────────────
const TRIGGER_OPTIONS: FieldOption[] = [
  { value: 'none', label: 'Immediate (no trigger)' },
  { value: 'dependency', label: 'Dependency' },
  { value: 'schedule', label: 'Schedule' },
  { value: 'event', label: 'Event' },
];
/** The task's primary trigger kind — for grouping "by how it starts". */
const primaryTriggerKind = (t: SearchTask): string => normalizeTriggers(t.params)[0]?.kind ?? 'none';
/** The cron expression of the first scheduled trigger, if any (for `schedule:` text search). */
const cronOf = (t: SearchTask): string | undefined => {
  for (const tr of normalizeTriggers(t.params)) if (tr.kind === 'schedule' && tr.cron) return tr.cron;
  return undefined;
};
/** Soonest upcoming fire time across this task's schedule triggers (epoch-ms), or undefined. */
const nextRunOf = (t: SearchTask, now: number): number | undefined => {
  let best: number | undefined;
  for (const tr of normalizeTriggers(t.params)) {
    if (tr.kind !== 'schedule') continue;
    const n = tr.cron ? nextCronFire(tr.cron, now) : typeof tr.at === 'number' && tr.at > now ? tr.at : undefined;
    if (n !== undefined && (best === undefined || n < best)) best = n;
  }
  return best;
};
/** `nextRunOf` through the per-query cache (see `FieldContext.nextRun`). */
const cachedNextRun = (t: SearchTask, ctx?: FieldContext): number | undefined =>
  ctx?.nextRun ? ctx.nextRun.get(t.id) : nextRunOf(t, ctx?.now ?? 0);
/** Task ids this task depends on (across its dependency triggers). */
const dependencyIds = (t: SearchTask): string[] =>
  normalizeTriggers(t.params)
    .filter((x): x is Extract<TaskTrigger, { kind: 'dependency' }> => x.kind === 'dependency')
    .flatMap((x) => x.tasks ?? []);
/** A searchable blob of task references (`<id> #<num>` per ref) so `#42` and ids both match. */
const refBlob = (ids: string[], idToNum?: Map<string, number>): string =>
  ids.map((id) => `${id} #${idToNum?.get(id) ?? ''}`).join(' ');

/**
 * All conversation text across every role's transcript — powers the explicit
 * `conversation:` filter. Reads the cached `lastView` (already hydrated on the record),
 * so this is pure in-memory string scanning: what the task page shows, not the full
 * durable history. Deliberately NOT part of bare free-text: transcripts quote error
 * messages, file paths, and each other, so folding them into bare words would collapse
 * search precision — conversation search is opt-in by field key.
 */
const conversationText = (t: SearchTask): string | undefined => {
  const view = t.lastView;
  if (!view) return undefined;
  // `transcripts` carries all roles; the top-level `messages` is the Do transcript
  // kept for back-compat, so only fall back to it when transcripts are absent.
  const perRole = view.transcripts?.length ? view.transcripts.map((x) => x.messages) : [view.messages];
  const chunks: string[] = [];
  for (const msgs of perRole) for (const m of msgs ?? []) if (m?.text) chunks.push(m.text);
  return chunks.length ? chunks.join('\n') : undefined;
};

/** Stable, searchable principal spelling shared by filters, URLs, and audit events. */
const principalValue = (principal: TaskRecord['assignee']): string | undefined => {
  if (!principal) return undefined;
  switch (principal.kind) {
    case 'user': return `user:${principal.userId}`;
    case 'team': return `team:${principal.teamId}`;
    case 'avatar': return `avatar:${principal.avatarId}`;
    case 'task-agent': return `task-agent:${principal.taskId}:${principal.role}`;
  }
};

// ─── for: (what needs a person) and project: ────────────────────────────────
/** The user a `for:` value names: `me` (the caller), `user:<id>`, or a member's
 *  name/email resolved by the API into `ctx.people`. Undefined ⇒ nobody. */
function personFor(value: string, ctx?: EvalContext): string | undefined {
  const v = value.trim();
  if (v.toLowerCase() === 'me') return ctx?.userId;
  if (/^user:/i.test(v)) return v.slice(5) || undefined;
  return ctx?.people?.get(v.toLowerCase());
}
/** A draft of `userId`'s own (`is:my-draft`): one they saved and have not run.
 *  Not one held for approval (that asks someone), a resting Authorizer, or one
 *  the platform made for them (an organization's CEO draft, which its lists
 *  lead with instead: `isCeo`). It is theirs to finish, so it is `for:` them,
 *  after everything that asks them something (wiki features/collaboration-model § for:me). */
export const myDraft = (t: SearchTask, userId: string): boolean =>
  !!t.params?.draft && !awaitingApproval(t) && !restingAvatar(t) && !platformMade(t)
  && t.createdBy?.kind === 'user' && t.createdBy.userId === userId;
/** Made by the platform (`system:*`), on someone's behalf but not saved by them. */
const platformMade = (t: SearchTask): boolean =>
  String((t.params?._authorization as { principal?: string } | undefined)?.principal ?? '').startsWith('system:');
/** The person whose "Sign out everywhere" disarmed this series or trigger
 * (`_authorization.revokedBy.signedOut`): theirs to authorize again, whoever
 * created it, so it waits on them (`for:`, reason `stopped`) — once. */
const stoppedAutomationOf = (t: SearchTask): string | undefined => {
  const signedOut = (t.params?._authorization as { revokedBy?: { signedOut?: unknown } } | undefined)?.revokedBy?.signedOut;
  return typeof signedOut === 'string' && signedOut.startsWith('user:') && (t.params?.repeatable || normalizeTriggers(t.params).length)
    ? signedOut.slice(5) : undefined;
};
/** Why `t` needs `userId`: the kinds of the live asks routed to them (matched on
 *  the attempt or its logical task), plus `stopped` for an automation their
 *  sign-out stopped, which they must authorize again, and `draft` for a draft
 *  of their own. */
function attentionReasons(t: SearchTask, userId: string, ctx?: EvalContext): string[] {
  const asks = ctx?.attention?.get(userId);
  const found = [asks?.get(t.id), t.intentId && t.intentId !== t.id ? asks?.get(t.intentId) : undefined];
  let out = found.flatMap((ask) => ask?.kinds ?? []);
  // Its own Review while one of its agents is at work (xatra#38): it waits for that work, not for them yet.
  // A pull request's Review is its own ask and stays.
  if (reviewAwaitsWork(t.lastView) && !found.some((ask) => ask?.pullRequests?.some((pr) => pr.kind === 'review-requested')))
    out = out.filter((kind) => kind !== 'review-requested');
  if (t.params?.draft && !awaitingApproval(t) && stoppedAutomationOf(t) === userId) out.push('stopped');
  else if (myDraft(t, userId)) out.push('draft');
  if (isCeo(t, ctx)) out.push('ceo');
  return [...new Set(out)];
}
const projectOf = (t: SearchTask, ctx?: EvalContext) => ctx?.projects?.get(t.projectId);
/** When the task last changed stage, or between working, waiting on a person,
 *  stalled and finished (`listState`). */
const statusChangedAt = (t: SearchTask) => t.statusChangedAt ?? t.createdAt;
/** When `t` last changed for the people the query is for: a status change, or
 *  an ask reaching them — so a task that has just come to them leads the list. */
const updatedFor = (t: SearchTask, ctx?: FieldContext) => Math.max(statusChangedAt(t) ?? 0,
  ...(ctx?.askedOf ?? []).map((asks) => Math.max(asks.get(t.id)?.at ?? 0, (t.intentId && asks.get(t.intentId)?.at) || 0)));
/** How loudly `t` asks the people the query is for (0 low … 3 critical): its
 *  loudest live ask. A row with none (a Needs-you step, a CEO) is normal; a
 *  draft, which asks nothing, comes after all of them. */
const NORMAL_URGENCY = URGENCY_LEVELS.indexOf('normal');
const DRAFT_URGENCY = -1;
const urgencyFor = (t: SearchTask, ctx?: FieldContext): number => {
  const ranks = (ctx?.askedOf ?? []).flatMap((asks) => [asks.get(t.id)?.urgency, t.intentId ? asks.get(t.intentId)?.urgency : undefined])
    .filter((rank): rank is number => typeof rank === 'number');
  if (ranks.length) return Math.max(...ranks);
  return t.params?.draft && !awaitingApproval(t) && !restingAvatar(t) && !stoppedAutomationOf(t) && !(ctx?.askedOf ?? []).some((asks) => asks.has(t.id))
    ? DRAFT_URGENCY : NORMAL_URGENCY;
};

// ─── the searchable-field registry ───────────────────────────────────────────
export const FIELDS: FieldDef[] = [
  { key: 'title', label: 'Title', type: 'text', get: (t) => t.title, sortable: true, sortKey: (t) => lc(t.title) },
  { key: 'num', label: 'Number', type: 'number', aliases: ['id', '#'], get: (t) => t.num, sortable: true, sortKey: (t) => t.num ?? 0 },
  { key: 'workflow', label: 'Workflow', type: 'enum', get: (t) => t.workflow, groupable: true, sortable: true, sortKey: (t) => lc(t.workflow) },
  { key: 'status', label: 'Status', type: 'enum', options: STATUS_OPTIONS, get: status, groupable: true, sortable: true, sortKey: (t) => STATUS_OPTIONS.findIndex((o) => o.value === status(t)) },
  { key: 'stage', label: 'Stage', type: 'enum', options: STAGE_OPTIONS, get: stage, groupable: true, sortable: true, sortKey: (t) => STAGE_OPTIONS.findIndex((o) => o.value === stage(t)) },
  { key: 'priority', label: 'Priority', type: 'number', options: PRIORITY_OPTIONS, get: (t) => Number(t.params?.priority ?? 0), groupable: true, sortable: true, sortKey: (t) => Number(t.params?.priority ?? 0) },
  { key: 'tag', label: 'Tag', type: 'tag', aliases: ['label', 'tags'], get: (t) => t.tags ?? [], groupable: true },
  // Kind-scoped tag grouping: `group:tag-type` / `group:tag-topic` build a section forest
  // from only the type / topic tags (grouping-only — the filter menu already has `tag`).
  { key: 'tag-type', label: 'Tag (type)', type: 'tag', tagKind: 'type', get: (t) => t.tags ?? [], groupable: true, groupOnly: true },
  { key: 'tag-topic', label: 'Tag (topic)', type: 'tag', tagKind: 'topic', get: (t) => t.tags ?? [], groupable: true, groupOnly: true },
  { key: 'created', label: 'Created', type: 'date', get: (t) => t.createdAt, sortable: true, sortKey: (t) => t.createdAt ?? 0 },
  { key: 'updated', label: 'Updated', type: 'date', get: statusChangedAt, sortable: true, sortKey: updatedFor },
  // How loudly a row asks the people a `for:` query names: what For me and the Inbox sort by first.
  { key: 'urgency', label: 'Urgency', type: 'number', options: URGENCY_LEVELS.map((level, i) => ({ value: String(i), label: level[0]!.toUpperCase() + level.slice(1) })),
    get: (t, ctx) => urgencyFor(t, ctx as FieldContext), sortable: true, sortKey: (t, ctx) => urgencyFor(t, ctx as FieldContext) },
  { key: 'notes', label: 'Notes', type: 'text', get: (t) => t.notes },
  { key: 'prompt', label: 'Prompt', type: 'text', get: (t) => (t.params?.prompt == null ? undefined : String(t.params.prompt)) },
  // The Task store entry a task was taken from (`store:build-planned-issues is:series`).
  { key: 'store', label: 'Task store entry', type: 'text', get: (t) => (typeof t.params?.template === 'string' ? t.params.template : undefined) },
  { key: 'conversation', label: 'Conversation', type: 'text', aliases: ['says'], get: conversationText },
  { key: 'branch', label: 'Branch', type: 'text', get: (t) => t.lastView?.branch },
  { key: 'target', label: 'Target', type: 'text', aliases: ['targetBranch'], get: (t) => t.lastView?.targetBranch },
  { key: 'parent', label: 'Parent', type: 'text', get: (t) => t.parentTaskId },
  { key: 'creator', label: 'Creator', type: 'text', aliases: ['createdBy'], get: (t) => principalValue(t.createdBy), groupable: true },
  { key: 'assignee', label: 'Assignee', type: 'text', aliases: ['assigned'], get: (t) => principalValue(t.assignee), groupable: true },
  { key: 'delegate', label: 'Delegate', type: 'text', get: (t) => principalValue(t.delegate), groupable: true },
  { key: 'subscriber', label: 'Subscriber', type: 'text', aliases: ['subscribed'], get: (t) => (t.subscribers ?? []).map((p) => principalValue(p)!).filter(Boolean), groupable: true },
  { key: 'reviewer', label: 'Reviewer', type: 'text', aliases: ['reviewers'], get: (t) => (t.reviewers ?? []).map((id) => `user:${id}`), groupable: true },
  // `for:me` / `for:<name|email|user:id>` — tasks waiting on that person (a live
  // inbox ask: review, input, approval, assignment, mention, or a Needs-you step),
  // then their own drafts.
  {
    key: 'for', label: 'For', type: 'text',
    get: (t, ctx) => {
      const users = new Set(ctx?.attention?.keys());
      if (t.createdBy?.kind === 'user') users.add(t.createdBy.userId);
      return [...users].filter((u) => attentionReasons(t, u, ctx).length).map((u) => `user:${u}`);
    },
    matches: (t, value, ctx) => { const user = personFor(value, ctx); return !!user && attentionReasons(t, user, ctx).length > 0; },
  },
  {
    key: 'project', label: 'Project', type: 'text', groupable: true, sortable: true,
    get: (t, ctx) => projectOf(t, ctx)?.name ?? t.projectId,
    sortKey: (t, ctx) => lc(projectOf(t, ctx)?.name ?? t.projectId),
    matches: (t, value, ctx) => {
      const v = value.trim().toLowerCase();
      const p = projectOf(t, ctx);
      return v === t.projectId.toLowerCase() || (!!p && (v === p.name.toLowerCase() || v === p.slug?.toLowerCase()));
    },
  },
  { key: 'participant', label: 'Participant', type: 'text', get: (t) => [t.createdBy, t.assignee, t.delegate, ...(t.subscribers ?? [])].map((p) => principalValue(p)).filter((p): p is string => Boolean(p)), groupable: true },
  // ── trigger / schedule / dependency fields (this feature) ──
  { key: 'trigger', label: 'Trigger', type: 'enum', options: TRIGGER_OPTIONS, get: primaryTriggerKind, groupable: true, sortable: true, sortKey: (t) => primaryTriggerKind(t) },
  { key: 'schedule', label: 'Schedule', type: 'text', aliases: ['cron'], get: (t) => cronOf(t) },
  { key: 'nextRun', label: 'Next run', type: 'date', aliases: ['next', 'nextrun'], get: (t, ctx) => cachedNextRun(t, ctx), sortable: true, sortKey: (t, ctx) => cachedNextRun(t, ctx) ?? Number.MAX_SAFE_INTEGER },
  { key: 'dependsOn', label: 'Depends on', type: 'text', aliases: ['dependson', 'dep', 'after'], get: (t, ctx) => refBlob(dependencyIds(t), ctx?.idToNum) },
  { key: 'blocks', label: 'Blocks', type: 'text', get: (t, ctx) => refBlob((ctx?.blockedBy?.get(t.id) ?? []).map((d) => d.id), ctx?.idToNum) },
  { key: 'is', label: 'Is', type: 'facet', aliases: ['has', 'needs'], options: FACET_OPTIONS, get: facetsOf },
];

const BY_KEY = new Map<string, FieldDef>();
for (const f of FIELDS) {
  BY_KEY.set(f.key, f);
  for (const a of f.aliases ?? []) BY_KEY.set(a, f);
}

/**
 * Synthetic field for an arbitrary workflow param — `param.<key>` (also `p.<key>`).
 * Workflow params are heterogeneous across workflows, so baking each into the fixed
 * registry would be noisy and workflow-dependent; instead any `param.foo` resolves on
 * demand to a field that reads `params.foo`, coerced to a string. Filterable (contains),
 * groupable, and sortable — so `param.base:main`, `group:param.base`, `sort:param.base`
 * all work without a schema. Values that are objects (e.g. profiles) stringify to JSON.
 */
function paramField(key: string): FieldDef {
  const paramKey = key.replace(/^(param|p)\./, '');
  const read = (t: SearchTask) => {
    const v = t.params?.[paramKey];
    if (v == null) return undefined;
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  };
  return {
    key,
    label: paramKey,
    type: 'text',
    groupable: true,
    sortable: true,
    get: read,
    sortKey: (t) => lc(read(t)),
  };
}

/**
 * Synthetic field for a per-role agent/model param — `agent_<role>.<sub>` where sub is
 * `agent` (the provider), `model`, or `effort`. Agent specs are stored as an object under
 * the role's param key (e.g. `params.do = { provider, model, effort }`; confirmers add
 * `mode`), so `agent_do.model`, `group:agent_do.agent`, `sort:agent_merge.effort` all
 * resolve. `agent` maps to the stored `provider` field. Kept distinct from `param.<key>`
 * so the UI can label these nicely and expand an agent field into its three sub-fields.
 */
const AGENT_SUB: Record<string, string> = { agent: 'provider', model: 'model', effort: 'effort' };
function agentField(key: string): FieldDef {
  const m = key.match(/^agent_([a-z0-9]+)\.(agent|model|effort)$/i)!;
  const role = m[1]!.toLowerCase();
  const storageKey = AGENT_SUB[m[2]!.toLowerCase()]!;
  const read = (t: SearchTask) => {
    // Agent specs live under the manifest field name (`agent:<role>`); the bare
    // role key is the pre-manifest shape kept for old fixtures.
    let spec = (t.params?.[`agent:${role}`] ?? t.params?.[role]) as any;
    // A confirmer stores layers; read the first agent layer's spec.
    if (spec && typeof spec === 'object' && Array.isArray(spec.layers)) spec = spec.layers.find((l: any) => l?.kind === 'agent');
    const v = spec && typeof spec === 'object' ? spec[storageKey] : undefined;
    return v == null ? undefined : String(v);
  };
  return { key, label: `${role} ${m[2]!.toLowerCase()}`, type: 'text', groupable: true, sortable: true, get: read, sortKey: (t) => lc(read(t)) };
}

export function fieldByKey(key: string): FieldDef | undefined {
  const hit = BY_KEY.get(key) ?? BY_KEY.get(key.toLowerCase());
  if (hit) return hit;
  if (/^agent_[a-z0-9]+\.(agent|model|effort)$/i.test(key)) return agentField(key.toLowerCase());
  if (/^(param|p)\.[^.\s]+$/i.test(key)) return paramField(key.toLowerCase());
  return undefined;
}

// ─── tag hierarchy resolution ────────────────────────────────────────────────
/** Build id→children adjacency once so descendant expansion is cheap. */
function childIndex(tags: Tag[]): Map<string, string[]> {
  const idx = new Map<string, string[]>();
  for (const t of tags) if (t.parentId) (idx.get(t.parentId) ?? idx.set(t.parentId, []).get(t.parentId)!).push(t.id);
  return idx;
}

/** The full `a/b/c` path of a tag, walking parents. */
export function tagPath(tag: Tag, byId: Map<string, Tag>): string {
  const parts: string[] = [];
  let cur: Tag | undefined = tag;
  const seen = new Set<string>();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    parts.unshift(cur.name);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return parts.join('/');
}

/**
 * Resolve a tag filter value (an id, a leaf name, or an `a/b` path) to the set of tag ids
 * it selects — the matched tag PLUS all its descendants (parent selection includes
 * children, the Linear label-group behaviour).
 */
export function resolveTagValue(value: string, tags: Tag[]): Set<string> {
  const out = new Set<string>();
  if (!tags.length) {
    out.add(value); // no catalogue → treat the value as a raw id
    return out;
  }
  const byId = new Map(tags.map((t) => [t.id, t]));
  const kids = childIndex(tags);
  const v = value.toLowerCase();
  const roots = tags.filter((t) => t.id === value || t.name.toLowerCase() === v || tagPath(t, byId).toLowerCase() === v);
  const stack = roots.map((r) => r.id);
  while (stack.length) {
    const id = stack.pop()!;
    if (out.has(id)) continue;
    out.add(id);
    for (const c of kids.get(id) ?? []) stack.push(c);
  }
  return out;
}

// ─── date value parsing ──────────────────────────────────────────────────────
/**
 * `day` distinguishes the two spellings that both produce an instant. A
 * `YYYY-MM-DD` names a whole calendar day, so `>` must mean "after that day
 * ends"; a raw epoch-millisecond names one point, where `>` means exactly `>`.
 * Collapsing them made every numeric comparison a full day wrong.
 */
type DateVal = { kind: 'instant'; ts: number; day: boolean } | { kind: 'age'; ms: number };
const DUR_MS: Record<string, number> = { h: 3600e3, d: 86400e3, w: 604800e3, m: 2592000e3 };
function parseDateValue(value: string, now: number): DateVal | undefined {
  const v = value.trim().toLowerCase();
  if (v === 'today') return { kind: 'age', ms: DUR_MS.d! };
  const dur = v.match(/^(\d+)\s*([hdwm])$/);
  if (dur) return { kind: 'age', ms: Number(dur[1]) * DUR_MS[dur[2]!]! };
  const abs = v.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (abs) return { kind: 'instant', ts: Date.UTC(Number(abs[1]), Number(abs[2]) - 1, Number(abs[3])), day: true };
  const n = Number(v);
  if (Number.isFinite(n)) return { kind: 'instant', ts: n, day: false };
  return undefined;
}

// ─── clause matching ─────────────────────────────────────────────────────────
function matchClause(t: SearchTask, clause: FilterClause, ctx: FieldContext): boolean {
  const field = fieldByKey(clause.field);
  if (!field) return true; // unknown field ⇒ inert (don't silently drop everything)
  if (field.matches) {
    const ok = clause.values.some((v) => field.matches!(t, v, ctx));
    return clause.negate ? !ok : ok;
  }
  const raw = field.get(t, ctx);
  let ok: boolean;
  switch (field.type) {
    case 'tag': {
      const have = new Set((raw as string[]) ?? []);
      ok = clause.values.some((val) => {
        for (const id of resolveTagValue(val, ctx.tags ?? [])) if (have.has(id)) return true;
        return false;
      });
      break;
    }
    case 'facet': {
      const have = new Set((raw as string[]) ?? []);
      ok = clause.values.some((v) => have.has(v.toLowerCase()));
      break;
    }
    case 'number': {
      const nv = typeof raw === 'number' ? raw : Number(raw);
      ok = clause.values.some((v) => {
        const target = priorityNumber(field.key, v);
        if (!Number.isFinite(nv) || !Number.isFinite(target)) return false;
        return compareNum(nv, clause.op, target);
      });
      break;
    }
    case 'date': {
      const dv = typeof raw === 'number' ? raw : Number(raw);
      ok = clause.values.some((v) => {
        const parsed = parseDateValue(v, ctx.now);
        if (!parsed || !Number.isFinite(dv)) return false;
        return matchDate(dv, clause.op, parsed, ctx.now);
      });
      break;
    }
    case 'enum': {
      const sv = lc(raw);
      ok = clause.values.some((v) => (clause.op === 'contains' ? sv.includes(v.toLowerCase()) : sv === v.toLowerCase()));
      break;
    }
    default: {
      // text
      const sv = lc(raw);
      ok = clause.values.some((v) => sv.includes(v.toLowerCase()));
    }
  }
  return clause.negate ? !ok : ok;
}

function priorityNumber(fieldKey: string, v: string): number {
  if (fieldKey === 'priority') {
    const named = PRIORITIES.indexOf(v.toLowerCase() as (typeof PRIORITIES)[number]);
    if (named >= 0) return named;
  }
  return Number(v);
}

function compareNum(a: number, op: FilterClause['op'], b: number): boolean {
  switch (op) {
    case 'gt': return a > b;
    case 'gte': return a >= b;
    case 'lt': return a < b;
    case 'lte': return a <= b;
    default: return a === b;
  }
}

function matchDate(ts: number, op: FilterClause['op'], val: DateVal, now: number): boolean {
  if (val.kind === 'age') {
    const threshold = now - val.ms;
    // lt/lte ("<7d") = newer than the threshold; gt/gte = older; is = within the window.
    if (op === 'gt' || op === 'gte') return ts <= threshold;
    return ts >= threshold;
  }
  // A raw epoch-millisecond names one POINT in time: compare it exactly. Giving
  // it the whole-day treatment below shifted every numeric comparison by up to a
  // day (`created:>1767225600000` silently meant "+24h").
  if (!val.day) {
    switch (op) {
      case 'gt': return ts > val.ts;
      case 'gte': return ts >= val.ts;
      case 'lt': return ts < val.ts;
      case 'lte': return ts <= val.ts;
      default: return ts === val.ts;
    }
  }
  // An absolute date parses to UTC midnight, i.e. it names a whole DAY, not an
  // instant — so the four comparisons are genuinely four different half-open
  // ranges. Collapsing gt≡gte and lt≡lte made `created:>2026-01-01` include Jan 1
  // (which is not "after" it) and `created:<=2026-01-01` exclude it (which is not
  // "up to and including" it).
  const day = 86400e3;
  switch (op) {
    case 'gt': return ts >= val.ts + day; // strictly after that day
    case 'gte': return ts >= val.ts; // that day or later
    case 'lt': return ts < val.ts; // strictly before that day
    case 'lte': return ts < val.ts + day; // that day or earlier
    default: return ts >= val.ts && ts < val.ts + day; // same calendar day
  }
}

// ─── full-text ───────────────────────────────────────────────────────────────
// This is the AUTHORITATIVE free-text matcher (the server search path runs it). The web
// console has a client-side twin, `taskMatches` in web/app.js, used as the pre-server
// fallback AND by the fork-from picker — keep the two behaviours in sync when editing.
// Semantics: token-AND — every whitespace-separated term must appear somewhere in the
// task's title, notes, prompt, or `#num` (order-independent), so "login fix" matches
// "fix login"; a bare `-word` excludes tasks containing it. The prompt is included because titles are just the prompt's first line —
// a task whose prompt opens with a boilerplate preamble is otherwise unfindable.
function matchText(t: SearchTask, q: string): boolean {
  const needle = q.toLowerCase().trim();
  if (!needle) return true;
  const hay = `${lc(t.title)} ${lc(t.notes)} ${lc(t.params?.prompt)} ${t.num != null ? '#' + t.num : ''}`;
  // A bare `-word` excludes, like `-tag:bug` does for a field.
  return needle.split(/\s+/).every((term) => !term
    || (term.length > 1 && term.startsWith('-') ? !hay.includes(term.slice(1)) : hay.includes(term)));
}

// ─── the evaluator ───────────────────────────────────────────────────────────
export interface TaskGroup {
  key: string;
  label: string;
  /** Full label path for hierarchical tag groups. */
  path?: string;
  /** Tag description, rendered before this section's tasks. */
  description?: string;
  count: number;
  /** Tasks assigned directly to this group (children own their own direct tasks). */
  tasks: SearchTask[];
  /** Present for tag grouping: a hierarchy rather than a flat bucket list. */
  children?: TaskGroup[];
}

export interface EvalResult {
  /** The flat, filtered + sorted list (always present). */
  tasks: SearchTask[];
  /** When the query groups, the tasks bucketed (a task may appear in several tag groups). */
  groups?: TaskGroup[];
  /** Tells clients that `groups` is a tag forest with nested `children`. */
  hierarchical?: boolean;
  /** For a query with a positive `for:` clause: task id → why it needs the people
   *  named (inbox kinds, `needs-you`, `stopped`, `ceo`), so a list can say why each row is there. */
  reasons?: Record<string, string[]>;
  /** Of those, the ones only a task's pull requests make (task id → which and
   *  what), so a list says it is a pull request asking, not the task. */
  pullRequestAsks?: Record<string, Array<{ checkout: string; kind: string }>>;
  /** In every list a signed-in person reads: task id → the kinds of the live
   *  asks routed to them that the task itself makes (not its pull requests), so
   *  any row can offer the answers they can give, whatever the query. */
  mine?: Record<string, string[]>;
  /** For the same queries: task id → when it last changed for those people
   *  (`updated`'s sort key), which a task's own `statusChangedAt` cannot say. */
  updated?: Record<string, number>;
  /** For the same queries: task id → how loudly it asks them (its loudest live
   *  ask; normal when it has none, a draft of theirs after every one), the list's first sort key. */
  urgency?: Record<string, Urgency>;
  /** Series id → how many runs it has spawned, archived ones included, for every
   *  live series listed: a list hides finished (archived) runs, so it cannot count them. */
  runCounts?: Record<string, number>;
  /** For the signed-in person: task id → how many items of its Status card are
   *  new to them (wiki features/task-status § Unseen), for tasks with any. */
  statusUnseen?: Record<string, number>;
  /** For the signed-in person: task id → the open Needs-you steps of its Status
   *  card that wait on them (For me lists each one, ticked in place). A step
   *  that ticks itself (turning on their computer's browsing relay) has "I did
   *  it" instead of Done, its `how`, and `ignore`, the call that puts it aside. */
  statusSteps?: Record<string, StatusStep[]>;
  /** What each listed task waits on from people (task_needs): its row says it as its header does. */
  needs?: Record<string, import('./types.js').TaskNeeds>;
  total: number;
}

/**
 * A Needs-you step as a For me row lists it (SearchResult.statusSteps). Every
 * step is ticked with `PATCH /api/tasks/:id/status/:stepId {done: true}`, the
 * contract consoles of every release rely on (pramana#292). One that
 * `ticksItself` (turning on a computer's browsing relay) cannot be ticked on
 * someone's word: that tick is "I did it", and the server checks the fact.
 */
export interface StatusStep {
  id: string;
  title: string;
  how?: string;
  ticksItself?: true;
  ignore?: { method: 'POST'; path: string; body: Record<string, unknown> };
}

const DEFAULT_SORT: SortClause[] = [{ field: 'updated', dir: 'desc' }];
/** What waits on someone (a `for:` list: For me, the Inbox): the loudest ask
 *  first — critical, high, normal, low — then the newest. */
const FOR_SORT: SortClause[] = [{ field: 'urgency', dir: 'desc' }, { field: 'updated', dir: 'desc' }];

/** The most rows one list read returns (a console list's Show more stops here:
 *  past it, a narrower search finds a task sooner than scrolling would). */
export const MAX_PAGE_ROWS = 2000;

/** A page of an evaluated list, rows in the list's own order; its groups and
 *  per-row maps keep only the page's rows, `total` stays the whole list's.
 *  `limit` is clamped to 1…MAX_PAGE_ROWS (default 200). */
export function pageOfResult(result: EvalResult, page: { limit?: number; offset?: number } = {}): EvalResult & { offset: number; limit: number } {
  const limit = Math.max(1, Math.min(Number(page.limit) || 200, MAX_PAGE_ROWS));
  const offset = Math.max(0, Math.floor(Number(page.offset) || 0));
  const tasks = result.tasks.slice(offset, offset + limit);
  const ids = new Set(tasks.map((task) => task.id));
  const prune = (groups: TaskGroup[]): TaskGroup[] => groups.map((group) => {
    const children = group.children ? prune(group.children) : undefined;
    const own = group.tasks.filter((task) => ids.has(task.id));
    return { ...group, tasks: own, count: own.length + (children ?? []).reduce((n, child) => n + child.count, 0), ...(children ? { children } : {}) };
  }).filter((group) => group.count > 0);
  const only = <T>(map: Record<string, T> | undefined) => map && Object.fromEntries(Object.entries(map).filter(([id]) => ids.has(id)));
  return {
    ...result, tasks, total: result.total, offset, limit,
    ...(result.groups ? { groups: prune(result.groups) } : {}),
    ...(result.reasons ? { reasons: only(result.reasons) } : {}),
    ...(result.pullRequestAsks ? { pullRequestAsks: only(result.pullRequestAsks) } : {}),
    ...(result.mine ? { mine: only(result.mine) } : {}),
    ...(result.updated ? { updated: only(result.updated) } : {}),
    ...(result.urgency ? { urgency: only(result.urgency) } : {}),
    ...(result.runCounts ? { runCounts: only(result.runCounts) } : {}),
    ...(result.statusUnseen ? { statusUnseen: only(result.statusUnseen) } : {}),
    ...(result.statusSteps ? { statusSteps: only(result.statusSteps) } : {}),
    ...(result.needs ? { needs: only(result.needs) } : {}),
  };
}

/**
 * Enrich the caller's `{ now, tags }` with cross-task indices so relational/time fields
 * can resolve: id→num (render deps as `#num`) and the reverse dependency map (`blocks:`).
 * O(n) over the candidate set — cheap at todo-list scale.
 */
function enrichContext(tasks: SearchTask[], ctx: EvalContext, query: TaskQuery): FieldContext {
  const fields = [...(query.filters ?? []).map(c => c.field), ...(query.sort ?? []).map(c => c.field), query.group];
  const needsNextRun = fields.some(key => key != null && fieldByKey(key)?.key === 'nextRun');
  const idToNum = new Map<string, number>();
  for (const t of tasks) if (t.num != null) idToNum.set(t.id, t.num);
  const blockedBy = new Map<string, SearchTask[]>();
  const nextRun = new Map<string, number | undefined>();
  const series = new Set(ctx.seriesIds);
  for (const t of tasks) {
    if (isSeries(t.params)) series.add(t.id);
    for (const dep of dependencyIds(t)) {
      const arr = blockedBy.get(dep) ?? blockedBy.set(dep, []).get(dep)!;
      arr.push(t);
    }
    // Cron scanning is the one genuinely expensive field key; compute it once per
    // task here rather than once per comparison inside the sort.
    if (needsNextRun && normalizeTriggers(t.params).some((x) => x.kind === 'schedule'))
      nextRun.set(t.id, nextRunOf(t, ctx.now));
  }
  const askedOf = positiveForUsers(query, ctx).map((user) => ctx.attention?.get(user)).filter((asks): asks is Map<string, AttentionAsk> => !!asks);
  return { ...ctx, idToNum, blockedBy, nextRun, askedOf, series };
}

/**
 * `tasks` holds each logical task's principal and optionally its other attempts
 * (`otherAttempt`). Each logical task yields at most one row: its principal when
 * that matches, else the first of its other attempts that does.
 * Relations (dependencies, numbers, series) are between logical tasks, so they
 * are read from the principals alone.
 */
export function evaluateQuery(tasks: SearchTask[], query: TaskQuery, ctx: EvalContext): EvalResult {
  const ectx = enrichContext(tasks.filter((t) => !t.otherAttempt), ctx, query);
  const filters = query.filters ?? [];
  const matched = tasks.filter((t) => matchText(t, query.text ?? '') && filters.every((c) => matchClause(t, c, ectx)));
  const logical = (t: SearchTask) => t.intentId ?? t.id;
  const principalMatched = new Set(matched.filter((t) => !t.otherAttempt).map(logical));
  const shown = new Set<string>();
  let out = matched.filter((t) => {
    const key = logical(t);
    if (shown.has(key) || (t.otherAttempt && principalMatched.has(key))) return false;
    shown.add(key);
    return true;
  });

  const asked = positiveForUsers(query, ctx);
  const sort = query.sort?.length ? query.sort : asked.length ? FOR_SORT : DEFAULT_SORT;
  out = sortTasks(out, sort, ectx);

  let groups: TaskGroup[] | undefined;
  const groupField = query.group ? fieldByKey(query.group) : undefined;
  if (query.group) groups = groupTasks(out, query.group, ectx);

  let reasons: Record<string, string[]> | undefined;
  let pullRequestAsks: Record<string, Array<{ checkout: string; kind: string }>> | undefined;
  let updated: Record<string, number> | undefined;
  let urgency: Record<string, Urgency> | undefined;
  if (asked.length) {
    reasons = {};
    updated = {};
    urgency = {};
    for (const t of out) {
      const why = [...new Set(asked.flatMap((u) => attentionReasons(t, u, ctx)))];
      if (why.length) reasons[t.id] = why;
      updated[t.id] = updatedFor(t, ectx);
      const rank = urgencyFor(t, ectx);
      // A draft asks nothing: it has no urgency, and lists after every ask.
      if (rank >= 0) urgency[t.id] = URGENCY_LEVELS[rank] ?? 'normal';
      const byPullRequest = asked.flatMap((u) => ctx.attention?.get(u)?.get(t.id)?.pullRequests ?? []);
      if (byPullRequest.length) (pullRequestAsks ??= {})[t.id] = byPullRequest
        .filter((ask, i) => byPullRequest.findIndex((other) => other.checkout === ask.checkout && other.kind === ask.kind) === i);
    }
  }
  const callerAsks = ctx.userId ? ctx.attention?.get(ctx.userId) : undefined;
  let mine: Record<string, string[]> | undefined;
  if (callerAsks) {
    mine = {};
    for (const t of out) {
      const asks = [callerAsks.get(t.id), t.intentId && t.intentId !== t.id ? callerAsks.get(t.intentId) : undefined];
      const kinds = [...new Set(asks.flatMap((ask) => (ask?.kinds ?? [])
        .filter((kind) => !ask?.pullRequests?.some((pr) => pr.kind === kind))))];
      if (kinds.length) mine[t.id] = kinds;
    }
  }
  return { tasks: out, groups, ...(groupField?.type === 'tag' ? { hierarchical: true } : {}), ...(reasons ? { reasons, updated, urgency } : {}),
    ...(pullRequestAsks ? { pullRequestAsks } : {}), ...(mine ? { mine } : {}), total: out.length };
}

/** Every value of every `for:` clause (negated ones too) — what the API resolves. */
export function forClauseValues(query: TaskQuery): string[] {
  return (query.filters ?? []).filter((c) => fieldByKey(c.field)?.key === 'for').flatMap((c) => c.values);
}

/** The users the query's positive `for:` clauses name. */
function positiveForUsers(query: TaskQuery, ctx: EvalContext): string[] {
  const users = (query.filters ?? []).filter((c) => !c.negate && fieldByKey(c.field)?.key === 'for')
    .flatMap((c) => c.values.map((v) => personFor(v, ctx)));
  return [...new Set(users.filter((u): u is string => !!u))];
}

/**
 * The task ids a store may narrow its read to for this query, or undefined when
 * every task is needed. A positive `for:` clause ANDs with the rest, so only
 * tasks with an ask for one of its people can match; the store also reads every
 * draft (a person's own drafts, and stopped automations, are `for:` them). Relational fields need the full project index.
 */
export function attentionCandidates(query: TaskQuery, ctx: EvalContext): Set<string> | undefined {
  const keys = [...(query.filters ?? []).map((c) => c.field), ...(query.sort ?? []).map((c) => c.field), query.group]
    .map((key) => (key ? fieldByKey(key)?.key : undefined));
  if (keys.includes('dependsOn') || keys.includes('blocks')) return undefined;
  const clause = (query.filters ?? []).find((c) => !c.negate && fieldByKey(c.field)?.key === 'for');
  if (!clause) return undefined;
  const out = new Set<string>();
  for (const value of clause.values) {
    const user = personFor(value, ctx);
    for (const id of (user && ctx.attention?.get(user)?.keys()) || []) out.add(id);
  }
  return out;
}

function sortTasks(tasks: SearchTask[], sort: SortClause[], ctx: FieldContext): SearchTask[] {
  const withIdx = tasks.map((t, i) => ({ t, i, ceo: isCeo(t, ctx) }));
  withIdx.sort((A, B) => {
    if (A.ceo !== B.ceo) return A.ceo ? -1 : 1; // CEOs lead, whatever the sort
    for (const s of sort) {
      const f = fieldByKey(s.field);
      if (!f?.sortKey) continue;
      const ka = f.sortKey(A.t, ctx);
      const kb = f.sortKey(B.t, ctx);
      let c = ka < kb ? -1 : ka > kb ? 1 : 0;
      if (s.dir === 'desc') c = -c;
      if (c) return c;
    }
    return A.i - B.i; // stable
  });
  return withIdx.map((x) => x.t);
}

function groupTasks(tasks: SearchTask[], groupKey: string, ctx: FieldContext): TaskGroup[] {
  const field = fieldByKey(groupKey);
  if (!field) return [{ key: '', label: 'All', count: tasks.length, tasks }];
  if (field.type === 'tag') return groupTasksByTagHierarchy(tasks, field, ctx);
  const buckets = new Map<string, SearchTask[]>();
  const order: string[] = [];
  const push = (key: string, t: SearchTask) => {
    if (!buckets.has(key)) { buckets.set(key, []); order.push(key); }
    buckets.get(key)!.push(t);
  };
  for (const t of tasks) {
    const v = field.get(t, ctx);
    push(v === undefined || v === '' ? '__none__' : String(v), t);
  }
  const labelFor = (key: string): string => {
    if (key === '__none__') return 'None';
    if (field.options) return field.options.find((o) => o.value === key)?.label ?? key;
    return key;
  };
  const groups = order.map((key) => ({ key, label: labelFor(key), count: buckets.get(key)!.length, tasks: buckets.get(key)! }));
  // Order groups by the field's natural option order where one exists; else by label.
  if (field.options) {
    const rank = (k: string) => { const i = field.options!.findIndex((o) => o.value === k); return i < 0 ? 1e9 : i; };
    groups.sort((a, b) => rank(a.key) - rank(b.key) || a.label.localeCompare(b.label));
  } else {
    groups.sort((a, b) => a.label.localeCompare(b.label));
  }
  return groups;
}

/**
 * Build a pruned tag forest. A task belongs to the section(s) for its explicitly
 * assigned tags; ancestor tags become structural headings, even when no task is
 * assigned directly to them. Counts cover each whole subtree (deduplicated), so a
 * parent heading accurately summarizes all work nested below it.
 */
function groupTasksByTagHierarchy(tasks: SearchTask[], field: FieldDef, ctx: FieldContext): TaskGroup[] {
  // A kind-scoped field (`tag-type`/`tag-topic`) sections by only that kind's tags; a
  // task's other-kind or stale ids are then simply ignored rather than surfaced.
  const kind = field.tagKind;
  const tags = kind ? (ctx.tags ?? []).filter((t) => t.kind === kind) : (ctx.tags ?? []);
  const byId = new Map(tags.map((t) => [t.id, t]));
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const direct = new Map<string, SearchTask[]>();
  const untagged: SearchTask[] = [];
  const unknown = new Set<string>();
  for (const task of tasks) {
    let ids = (field.get(task, ctx) as string[]) ?? [];
    if (kind) ids = ids.filter((id) => byId.has(id));
    if (!ids.length) {
      untagged.push(task);
      continue;
    }
    for (const id of ids) {
      (direct.get(id) ?? direct.set(id, []).get(id)!).push(task);
      if (!byId.has(id)) unknown.add(id);
    }
  }

  const children = new Map<string | undefined, Tag[]>();
  for (const tag of tags) {
    const parent = tag.parentId && byId.has(tag.parentId) ? tag.parentId : undefined;
    (children.get(parent) ?? children.set(parent, []).get(parent)!).push(tag);
  }
  for (const siblings of children.values()) siblings.sort((a, b) => a.name.localeCompare(b.name));

  const build = (tag: Tag): { group?: TaskGroup; ids: Set<string> } => {
    const childGroups: TaskGroup[] = [];
    const subtreeTasks = new Map<string, SearchTask>();
    for (const task of direct.get(tag.id) ?? []) subtreeTasks.set(task.id, task);
    for (const child of children.get(tag.id) ?? []) {
      const built = build(child);
      if (built.group) childGroups.push(built.group);
      for (const id of built.ids) {
        const task = taskById.get(id);
        if (task) subtreeTasks.set(id, task);
      }
    }
    if (!subtreeTasks.size) return { ids: new Set() };
    return {
      ids: new Set(subtreeTasks.keys()),
      group: {
        key: tag.id,
        label: tag.name,
        path: tagPath(tag, byId),
        description: tag.description,
        count: subtreeTasks.size,
        tasks: direct.get(tag.id) ?? [],
        children: childGroups,
      },
    };
  };

  const groups = (children.get(undefined) ?? []).flatMap((tag) => {
    const group = build(tag).group;
    return group ? [group] : [];
  });
  // Preserve assignments to stale/unknown ids as visible root sections rather
  // than silently dropping their tasks from a grouped result.
  for (const id of [...unknown].sort()) {
    const groupTasks = direct.get(id) ?? [];
    groups.push({ key: id, label: id, path: id, count: groupTasks.length, tasks: groupTasks, children: [] });
  }
  if (untagged.length) groups.push({ key: '__untagged__', label: 'Untagged', count: untagged.length, tasks: untagged, children: [] });
  return groups;
}

/** A compact descriptor of the field registry the UI consumes to build its menus. */
export function fieldCatalogue() {
  return FIELDS.map((f) => ({ key: f.key, label: f.label, type: f.type, aliases: f.aliases, options: f.options, groupable: !!f.groupable, groupOnly: !!f.groupOnly, sortable: !!f.sortable }));
}
