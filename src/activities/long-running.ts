import type { Store } from '../store/db.js';
import { readWikiPage, wikiRoot, pageRevision } from '../wiki/wiki.js';
import type { Message } from '../domain/types.js';
import { sortTodos, todoClosed, type TodoRow } from '../domain/todos.js';
import {
  WRITE_NOTES_NOW, briefingText, longRunningOn, longRunningSwitchedText, meterKey, meterText, notesPath, notesSizeText, pageBodyOf, rolloverReason, upkeepText,
  type OwnNotes, type RenewalReason, type SessionMeter,
} from '../domain/long-running.js';
import type { AdapterTurn, SessionContext } from '../agent/types.js';
import { MAIN_AGENT } from '../domain/participants.js';

/**
 * Long-running mode in the turn activity (wiki features/long-running). The
 * workflow never sees it: it passes the session it holds, and stores whatever
 * session the turn returns — a fresh one after a rollover — so nothing here
 * changes a recorded history.
 */

export { meterKey };
/** A kv key of one Notes page: the main agent's as it always was, a called-in
 *  agent's with its key after it (`notes-written:<task>:agent-1`). */
const pageKey = (base: string, agent?: string) => agent && agent !== MAIN_AGENT ? `${base}:${agent}` : base;
/** Running total of a task's model spend in USD, for the context meter. */
export const costKey = (taskId: string) => `task-model-cost:${taskId}`;
/** Someone other than its agent edited a Notes page since that agent last read it. */
export const notesNoticeKey = (taskId: string, agent?: string) => pageKey(`notes-notice:${taskId}`, agent);
/** When a Notes page was last written (any writer). */
export const notesWrittenKey = (taskId: string, agent?: string) => pageKey(`notes-written:${taskId}`, agent);
/** When an agent switched its task to the mode, reading how it works in
 *  long_running's answer: its session needs no note of it. */
export const longRunningToldKey = (taskId: string, agent?: string) => pageKey(`long-running-told:${taskId}`, agent);
/** The Notes text a session's system prompt carries: fixed for its lifetime. */
const pinKey = (taskId: string, speaker: string) => `notes-pinned:${taskId}:${speaker}`;

/** Where the pinned Notes go in the assembled system prompt (replaced before the call). */
export const NOTES_MARKER = '\u0000tavya-notes\u0000';

export interface NotesPin {
  path: string;
  /** Whose page it is (participants.ts key). */
  own: OwnNotes;
  /** The Notes on the main wiki now. */
  read(): Promise<{ body: string; revision: string } | undefined>;
  /** How the system prompt shows them. */
  section(notes: { body: string; revision: string } | undefined): string;
}

/** An agent's Notes page in a long-running task (the main agent's, or a
 *  called-in agent's own), read from the canonical (main) wiki. */
export async function notesPinFor(store: Pick<Store, 'taskPointerAsync'>, contentDir: string, taskId: string, projectId: string,
  agent: string = MAIN_AGENT): Promise<NotesPin> {
  const pointer = await store.taskPointerAsync(taskId);
  const key = pointer?.num != null ? String(pointer.num) : taskId;
  const path = notesPath(key, agent);
  return {
    path,
    own: { agent, path },
    async read() {
      const page = readWikiPage(wikiRoot(contentDir, 'project', projectId), path);
      return page ? { body: pageBodyOf(page.content), revision: page.revision ?? pageRevision(page.content) } : undefined;
    },
    section(notes) {
      return `## Your working memory (the Memory page ${path}${notes ? `, revision ${notes.revision}` : ''}, as it stood when this session began)\n`
        + (notes?.body || '(empty: write it with update_working_memory)');
    },
  };
}

/** The Notes text pinned for `session`, if this session has one. */
export async function pinnedNotes(store: Pick<Store, 'kvGet'>, taskId: string, speaker: string, session: string | undefined): Promise<string | undefined> {
  if (!session) return undefined;
  try {
    const pin = JSON.parse((await store.kvGet(pinKey(taskId, speaker))) ?? 'null') as { session?: string; text?: string } | null;
    return pin?.session === session ? pin.text : undefined;
  } catch { return undefined; }
}

export async function pinNotes(store: Pick<Store, 'kvSet'>, taskId: string, speaker: string, session: string, text: string): Promise<void> {
  await store.kvSet(pinKey(taskId, speaker), JSON.stringify({ session, text }));
}

export async function readMeter(store: Pick<Store, 'kvGet'>, taskId: string, speaker: string): Promise<SessionMeter | undefined> {
  try { return JSON.parse((await store.kvGet(meterKey(taskId, speaker))) ?? 'null') ?? undefined; }
  catch { return undefined; }
}

/** The Status card as a fresh session reads it: what is open, in full, with
 *  its section and work status; what is finished, counted (update_status with
 *  no items lists it). */
export function statusText(rows: readonly TodoRow[]): string {
  const sorted = sortTodos(rows.filter((row) => !row.deletedAt));
  const open = sorted.filter((row) => !todoClosed(row));
  const done = sorted.length - open.length;
  const line = (row: TodoRow) => {
    const body = row.body?.trim();
    const short = body && body.length > 600 ? `${body.slice(0, 600)}…` : body;
    const where = row.section === 'work' ? `work: ${row.status ?? 'todo'}` : row.section === 'you' ? 'needs you' : row.section;
    const note = row.note && ['blocked', 'dropped'].includes(row.status ?? '') ? ` — ${row.note}` : '';
    return `- [${where}] ${row.title}${note} (id ${row.id})${short ? `\n  ${short.replace(/\n/g, '\n  ')}` : ''}`;
  };
  return [open.length ? open.map(line).join('\n') : 'Nothing open.', done ? `${done} done (update_status with no items lists them).` : '']
    .filter(Boolean).join('\n');
}

export interface LongRunningPlan {
  /** Why this turn replaces its session; absent: it resumes it (or had none). */
  reason?: RenewalReason;
  /** The upkeep step the old session gets first (absent: Notes are current). */
  upkeep?: string;
  /** The fresh session's first message. */
  briefing?: string;
  /** The messages the old session held: the fresh one is sent what follows. */
  boundary: number;
  /** Which fresh session the turn starts. */
  number: number;
  /** The context meter, for the newest message this turn reads. */
  meter?: string;
  /** On a resumed turn: the Notes have grown past half their cap, and what to drop. */
  notes?: string;
}

export interface PlanArgs {
  taskId: string;
  speaker: string;
  params: Record<string, unknown> | undefined;
  /** The conversation as this agent reads it. */
  messages: Message[];
  session?: string;
  deliveredMessages?: number;
  now: number;
  /** The task's Notes are empty (none written yet). */
  notesEmpty: boolean;
  /** Their length now, in characters. */
  notesChars?: number;
  /** The agent taking the turn, when one was called in (`agent-N`); absent: the main agent. */
  agent?: string;
  /** The model's context window (tokens): a smaller one rolls earlier. */
  windowTokens?: number;
}

/**
 * What this turn does about its session. In long-running mode: resume it, or
 * replace it at this turn boundary (it grew large, idled past its cache or
 * was compacted), or — when the turn starts with no session but the task has
 * a history (a login switch, a refused session, the mode just switched on) —
 * start the fresh session from a briefing rather than the whole transcript.
 * Undefined: not long-running, or nothing to brief.
 */
export async function planLongRunningTurn(store: Store, args: PlanArgs): Promise<LongRunningPlan | undefined> {
  if (!longRunningOn(args.params)) return undefined;
  const meter = await readMeter(store, args.taskId, args.speaker);
  const reason = rolloverReason(meter, args.session, args.now, args.windowTokens);
  const cost = await readCost(store, args.taskId);
  const meterNote = meterText(args.session && meter?.session === args.session ? meter.contextTokens : undefined, cost);
  const answered = lastAgentIndex(args.messages);
  // A session it resumes as it is.
  const notesNote = notesSizeText(args.notesChars);
  if (args.session && !reason) return { boundary: args.deliveredMessages ?? 0, number: meter?.number ?? 1, ...(meterNote ? { meter: meterNote } : {}),
    ...(notesNote ? { notes: notesNote } : {}) };
  // No session and nothing the agent ever said: an ordinary first turn.
  if (!args.session && answered < 0) return undefined;
  // An agent called in, with no session to give an upkeep step and nothing to
  // brief from — never metered under the mode (its task ran before this
  // release), or no Notes yet — is handed the whole conversation as before
  // rather than lose it; that turn writes its Notes (sessionModeNote).
  const called = !!args.agent && args.agent !== MAIN_AGENT;
  if (called && !args.session && (!meter || args.notesEmpty)) return undefined;
  const boundary = args.session ? Math.min(args.deliveredMessages ?? 0, args.messages.length)
    : args.deliveredMessages ? Math.min(args.deliveredMessages, args.messages.length) : answered + 1;
  const written = Number(await store.kvGet(notesWrittenKey(args.taskId, args.agent)).catch(() => undefined)) || 0;
  // The old session gets one step to bring Notes and the Status card up to
  // date — unless it already wrote Notes during its last turn.
  const upkeep = args.session && reason && !(meter && !args.notesEmpty && written >= meter.turnStartedAt)
    ? upkeepText(reason, args.notesEmpty, args.agent) : undefined;
  // No session although it had one (a meter): lost, e.g. to another login.
  return { reason: reason ?? (meter ? 'lost' : 'switched'), ...(upkeep ? { upkeep } : {}), boundary, number: (meter?.number ?? 0) + 1,
    ...(meterNote ? { meter: meterNote } : {}) };
}

/**
 * What a long-running turn that keeps its session (or a fork's first turn)
 * must hear about the mode, once. A session that began outside it — switched
 * on since, or forked — may never have read how it works (a Codex thread keeps
 * the instructions it started with): it is told, unless its agent switched it
 * on itself during its last turn and read it in long_running's answer. A
 * session it began in has its Notes pinned. And Notes still empty while the
 * session holds the work (a fork's inherited conversation): write them now,
 * since no fresh session will see that conversation.
 */
export function sessionModeNote(args: { session?: string; pinned: boolean; meter?: SessionMeter; toldAt: number;
  inheritsConversation: boolean; notesEmpty: boolean; own?: OwnNotes }): string | undefined {
  const toldThisSession = !!args.meter && args.meter.session === args.session && args.toldAt >= args.meter.turnStartedAt;
  if (args.session && !args.pinned && !toldThisSession) return longRunningSwitchedText(args.notesEmpty, args.own);
  return args.inheritsConversation && args.notesEmpty ? WRITE_NOTES_NOW : undefined;
}

/** The briefing, read after the upkeep step so it holds what that wrote (its
 *  Notes are in the system prompt's inlined wiki pages, pinned for the session). */
export async function briefingFor(store: Store, args: { taskId: string; messages: Message[]; plan: LongRunningPlan; previousTokens?: number;
  notesChars?: number; agent?: string }): Promise<string> {
  const rows = await store.todoRows(args.taskId);
  // Nothing left for the agent to hear about the Notes: the fresh session has them.
  await store.kvDelete(notesNoticeKey(args.taskId, args.agent)).catch(() => undefined);
  return briefingText({ status: statusText(rows), messages: args.messages, boundary: args.plan.boundary,
    number: args.plan.number, reason: args.plan.reason ?? 'switched', ...(args.agent ? { agent: args.agent } : {}),
    ...(args.previousTokens !== undefined ? { previousTokens: args.previousTokens } : {}),
    ...(args.notesChars !== undefined ? { notesChars: args.notesChars } : {}) });
}

const lastAgentIndex = (messages: readonly Message[]) => {
  for (let index = messages.length - 1; index >= 0; index--) if (messages[index]!.role === 'agent') return index;
  return -1;
};

/** After every turn of an agent that keeps Notes (the main one and those
 *  called in): what its session is now, for the next turn's choice. */
export async function recordMeter(store: Store, args: { taskId: string; speaker: string; session?: string; previous?: SessionMeter;
  context?: SessionContext; turnStartedAt: number; now: number; renewed?: boolean; login?: string }): Promise<SessionMeter | undefined> {
  if (!args.session) return undefined;
  const same = !args.renewed && args.previous?.session === args.session;
  const meter: SessionMeter = {
    session: args.session,
    ...(args.login ? { login: args.login } : {}),
    ...(args.context?.tokens ? { contextTokens: args.context.tokens } : {}),
    ...(args.context?.compacted ? { compacted: true } : {}),
    ...(args.context?.window ? { window: args.context.window } : same && args.previous?.window ? { window: args.previous.window } : {}),
    turnStartedAt: args.turnStartedAt,
    endedAt: args.now,
    startedAt: same ? args.previous!.startedAt : args.turnStartedAt,
    turns: same ? args.previous!.turns + 1 : 1,
    number: same ? args.previous!.number : (args.previous?.number ?? 0) + 1,
  };
  await store.kvSet(meterKey(args.taskId, args.speaker), JSON.stringify(meter));
  return meter;
}

/** The task's model spend so far, kept as a running total: the first read
 *  adds up its usage rows once, every turn after adds its own. */
export async function readCost(store: Store, taskId: string): Promise<number | undefined> {
  const kept = await store.kvGet(costKey(taskId)).catch(() => undefined);
  if (kept !== undefined) return Number(kept) || 0;
  const usd = await store.taskModelSpendUsd(taskId).catch(() => undefined);
  if (usd === undefined) return undefined;
  await store.kvSet(costKey(taskId), String(usd)).catch(() => undefined);
  return usd;
}

export async function addCost(store: Store, taskId: string, usd: number): Promise<void> {
  const kept = await store.kvGet(costKey(taskId)).catch(() => undefined);
  if (kept === undefined) return; // seeded from the usage rows (which include this turn) when first read
  await store.kvSet(costKey(taskId), String((Number(kept) || 0) + usd));
}

/** Two turns' usage as one (the upkeep step and the turn it preceded). */
export function addUsage(a: AdapterTurn['usage'], b: AdapterTurn['usage']): AdapterTurn['usage'] {
  if (!a) return b;
  if (!b) return a;
  const sum = (x?: number, y?: number) => x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0);
  const models = { ...a.models };
  for (const [name, c] of Object.entries(b.models ?? {})) {
    const prev = models[name];
    models[name] = prev ? { inputTokens: prev.inputTokens + c.inputTokens, outputTokens: prev.outputTokens + c.outputTokens,
      ...(sum(prev.cacheReadTokens, c.cacheReadTokens) !== undefined ? { cacheReadTokens: sum(prev.cacheReadTokens, c.cacheReadTokens) } : {}),
      ...(sum(prev.cacheWriteTokens, c.cacheWriteTokens) !== undefined ? { cacheWriteTokens: sum(prev.cacheWriteTokens, c.cacheWriteTokens) } : {}) } : c;
  }
  const out: NonNullable<AdapterTurn['usage']> = { inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens };
  for (const key of ['cacheReadTokens', 'cacheWriteTokens', 'totalTokens'] as const) {
    const value = sum(a[key], b[key]);
    if (value !== undefined) out[key] = value;
  }
  if (a.inputTokensIncludeCacheRead !== undefined) out.inputTokensIncludeCacheRead = a.inputTokensIncludeCacheRead;
  if (Object.keys(models).length) out.models = models;
  return out;
}
