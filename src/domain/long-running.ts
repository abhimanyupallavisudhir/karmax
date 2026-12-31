import type { Message } from './types.js';
import { BRAND } from './brand.js';
import { MAIN_AGENT, agentSelector, conversationAgentKeys, isParticipantKey, participantLabel, participantLabels, participantRole } from './participants.js';

/**
 * Long-running mode (wiki features/long-running): a task's agent works from a
 * durable memory — its Notes and the task's Status card — instead of
 * one endless session. At a turn boundary, once its session has grown large or
 * sat idle past the prompt cache, the next turn starts a fresh session given a
 * compact briefing; otherwise the same session is resumed (cheap with caching).
 *
 * Pure: the activity (runAgentTurn) reads the store and decides with these.
 */

/** The largest Notes may be: they are in every fresh session's context. */
export const NOTES_MAX_CHARS = 64_000;
/** Past this the agent is told, on every turn, how large its Notes are and
 *  what to drop: half the cap, well before the refusal at the cap (mid-turn,
 *  the worst moment to restructure). Notes only grow otherwise: ceo #2's went
 *  from 33.5k to 42.5k characters in a day, two thirds of its open threads
 *  finished, while the upkeep step (skipped when a turn wrote the Notes) never ran. */
export const NOTES_PRUNE_CHARS = NOTES_MAX_CHARS / 2;

/** The one line that asks a long-running agent to prune its Notes: on every
 *  resumed turn and in a fresh session's briefing, once they pass
 *  NOTES_PRUNE_CHARS. Paid on every turn: keep it short. */
export function notesSizeText(chars: number | undefined): string {
  if (chars === undefined || chars < NOTES_PRUNE_CHARS) return '';
  return `Your working memory is ${Math.floor(chars / 1000)}k of ${NOTES_MAX_CHARS / 1000}k characters: drop finished threads and their detail (search_history finds them).`;
}

/**
 * A task's Notes are an ordinary page of its project's wiki, written straight
 * to the main wiki (no pull request; its history is the wiki's Git history):
 * `tasks/<num>/notes`, labelled `task-<num>` like every other page written
 * for that task, so `[[proj:tag:task-<num>]]` inlines them all and
 * `[[proj:tasks/<num>/notes]]` just the Notes. Never `default`.
 */
export const notesPath = (task: string | number, agent?: string) => `tasks/${task}/notes${agent && agent !== MAIN_AGENT ? `-${agent}` : ''}`;
export const taskLabel = (task: string | number) => `task-${task}`;

/**
 * Whose Notes a page is. Each agent that works on a task — the main one and
 * every agent called in with @ (`agent-N`) — keeps its own page: concurrent
 * agents never contend on one revision, and each fresh session is pinned only
 * its own memory. A called-in agent's page sits beside the main one
 * (`tasks/<num>/notes-agent-1`), never under it: in the wiki a folder holding
 * a page is a leaf, and anything inside it is that page's attached file.
 * The Responder and Reviewers keep none. Undefined: not an agent with Notes.
 */
export function notesAgent(key: string | undefined): string | undefined {
  if (!key || key === MAIN_AGENT || key === 'main') return MAIN_AGENT;
  return isParticipantKey(key) && participantRole(key) === 'agent' ? key : undefined;
}

/** Is `role` one of the agents that work from Notes in long-running mode:
 *  the main agent and those called in (not the Responder or Reviewers)? */
export const keepsNotes = (role: string | undefined) => role === 'do' || role === 'agent';

/** The agent whose Notes a page path is (`tasks/<num>/notes[-agent-N]`). */
export function notesPageAgent(path: string): string | undefined {
  const m = /^tasks\/[^/]+\/notes(?:-(agent-[1-9][0-9]{0,2}))?$/.exec(path);
  return m ? (m[1] ?? MAIN_AGENT) : undefined;
}

/** The page a task's Notes are: frontmatter tavya keeps (labels a person
 *  added stay, `default` never), then the agent's markdown. */
export function notesPageContent(args: { task: string | number; title?: string; body: string; labels?: string[]; agent?: string }): string {
  const labels = [taskLabel(args.task), ...(args.labels ?? []).filter((label) => label !== taskLabel(args.task) && label !== 'default')];
  const title = (args.title ?? '').replace(/[\r\n"]+/g, ' ').replace(/\s+/g, ' ').trim();
  const called = args.agent && args.agent !== MAIN_AGENT ? participantLabel(args.agent) : undefined;
  return ['---', `name: "Working memory${called ? ` of ${called}` : ''} — #${args.task}${title ? ` ${title.slice(0, 120)}` : ''}"`,
    called
      ? `description: "${called}'s working memory on task #${args.task} (an agent called into it: its plan, open threads, decisions, how-tos); read when working on or asking about #${args.task}."`
      : `description: "Task #${args.task}'s working memory (its agent's plan, open threads, decisions, how-tos); read when working on or asking about #${args.task}."`,
    `labels: [${labels.join(', ')}]`, '---', '', args.body.trim(), ''].join('\n');
}

/** A page's markdown without its frontmatter. */
export function pageBodyOf(content: string): string {
  const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(content);
  return (m ? content.slice(m[0].length) : content).trim();
}

/** A session this large (its last model request's input, cache included) is
 * replaced at the next turn: well below where Claude Code (about 155k of a
 * 200k window) or Codex compact, so the agent's own memory, not a lossy
 * summary, carries the work on; and every request of a resumed turn rereads
 * the whole session, so cost per turn grows with it. */
export const ROLL_CONTEXT_TOKENS = 120_000;
/** …or, for a model whose window is smaller than 200k, at three fifths of it:
 *  the same place relative to where its harness would compact (a 128k model
 *  rolls at about 77k, not at 120k, 94% of its window). */
export function rollContextTokens(windowTokens: number | undefined): number {
  return windowTokens && windowTokens > 0 ? Math.min(ROLL_CONTEXT_TOKENS, Math.floor(windowTokens * 0.6)) : ROLL_CONTEXT_TOKENS;
}
/** After the prompt cache has expired, resuming rereads the whole session at
 * full price: a session at least this large is replaced instead. Smaller ones
 * cost less to resume than an upkeep step plus a briefing. */
export const IDLE_ROLL_CONTEXT_TOKENS = 40_000;
/** How long a session's prompt cache lives: Anthropic's longest cache TTL (one
 * hour) and about OpenAI's longest retention. Within it a resume is cached. */
export const PROMPT_CACHE_TTL_MS = 60 * 60_000;
/** When a harness reports no size: turns a session may run (and after the
 *  cache expired), about what reaches the thresholds above in a busy task. */
export const ROLL_TURNS = 30;
export const IDLE_ROLL_TURNS = 10;

/** How many of the last messages with people the briefing quotes word for word. */
export const RECENT_EXCHANGE_MESSAGES = 6;
/** Their total size, and the most one quoted message may take. */
export const RECENT_EXCHANGE_CHARS = 24_000;
export const RECENT_MESSAGE_CHARS = 8_000;

/** Is a task in long-running mode? Its `longRunning` param when set; else on
 *  for a permanent co-ordinator (a CEO), off for everything else. */
export function longRunningOn(params: Record<string, unknown> | undefined): boolean {
  const chosen = params?.longRunning;
  if (typeof chosen === 'boolean') return chosen;
  const coordinator = params?.coordinator;
  return !!coordinator && coordinator !== false;
}

/** Where an agent's {@link SessionMeter} is kept. */
export const meterKey = (taskId: string, speaker: string) => `session-meter:${taskId}:${speaker}`;

/** What tavya knows of an agent's current session at the end of its last
 *  turn (kv `session-meter:<task>:<speaker>`). */
export interface SessionMeter {
  session: string;
  /** The login its last turn ran on (a coordinator account id): the quota
   *  scheduler keeps the next turn there while that login can take it. */
  login?: string;
  /** Input of its last main-loop model request: the session's size now. */
  contextTokens?: number;
  /** When its last turn began and ended. */
  turnStartedAt: number;
  endedAt: number;
  /** When this session began (its first turn's start). */
  startedAt: number;
  /** The harness compacted it during a turn (Claude Code's own summary). */
  compacted?: boolean;
  /** The model's context window as the harness reported it (tokens). */
  window?: number;
  /** Turns it has run. */
  turns: number;
  /** Which fresh session of the task this is (1 = its first). */
  number: number;
}

export type RolloverReason = 'size' | 'idle' | 'compacted';
/** Why a turn starts a fresh session: a rollover; the task just switched to
 *  the mode; or the session it had could not be resumed: refused, or made on
 *  another login and not carried over (a Claude Code transcript is; a Codex
 *  thread is not). */
export type RenewalReason = RolloverReason | 'switched' | 'lost' | 'refused';

/** Should the turn about to start replace `session` with a fresh one? Only
 *  ever at a turn boundary (the caller never asks mid-turn). No meter for this
 *  session (written before this mode, or by another harness) keeps it. */
export function rolloverReason(meter: SessionMeter | undefined, session: string | undefined, now: number,
  windowTokens?: number): RolloverReason | undefined {
  if (!session || !meter || meter.session !== session) return undefined;
  if (meter.compacted) return 'compacted';
  const tokens = meter.contextTokens;
  const idle = now - meter.endedAt >= PROMPT_CACHE_TTL_MS;
  // A harness that reports no size (OpenCode over ACP may not): its turns stand in.
  if (tokens === undefined) return meter.turns >= ROLL_TURNS ? 'size' : idle && meter.turns >= IDLE_ROLL_TURNS ? 'idle' : undefined;
  if (tokens >= rollContextTokens(meter.window ?? windowTokens)) return 'size';
  if (tokens >= IDLE_ROLL_CONTEXT_TOKENS && idle) return 'idle';
  return undefined;
}

/** Someone's message, as opposed to the platform's notices and the agent's own
 *  replies: a person, an Authorizer, a parent task, or the task's opening prompt. */
export function fromPerson(message: Message): boolean {
  if (message.role !== 'user') return false;
  if (message.author) return /^(user|avatar|task):/.test(message.author);
  return message.id === 'm0' || message.id.startsWith('u');
}

/** Bound one quoted message, keeping its start and end; the rest is one
 *  read_history away (of `task`, when it is another task's). */
export function clipped(text: string, max: number, ref: string, task?: string): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.7), tail = max - head;
  return `${text.slice(0, head)}\n[… ${text.length - head - tail} characters left out; read_history(${task ? `task: "${task}", ` : ''}around: "${ref}") reads it whole …]\n${text.slice(-tail)}`;
}

/** Is `m`, in agent `key`'s view of the conversation (participants.ts
 *  `conversationFor`), one of its exchanges: its own reply, another agent's
 *  message addressed to it (a called-in agent's report to its caller), or a
 *  person's words — every one for the main agent, as always; those addressed
 *  to it for an agent called in. The platform's notices and other agents'
 *  messages to others stay out (the new messages carry what changed). */
export function exchangeWith(message: Message, key: string = MAIN_AGENT): boolean {
  if (message.id === 'm0') return false;
  if (message.role === 'agent') return true;
  if (message.role !== 'user') return false;
  if (isParticipantKey(message.author)) return !!message.to?.includes(agentSelector(key));
  if (!fromPerson(message)) return false;
  return key === MAIN_AGENT || !!message.to?.includes(agentSelector(key));
}

/** The last exchanges of agent `key` before `boundary` (the messages the old
 *  session already held), word for word: its own replies and what was said
 *  to it (`exchangeWith`), the last few of them. Oldest first. */
export function recentExchanges(messages: readonly Message[], boundary: number, key: string = MAIN_AGENT,
  maxChars: number = RECENT_EXCHANGE_CHARS): Message[] {
  const before = messages.slice(0, Math.max(0, Math.min(boundary, messages.length)));
  const kept: Message[] = [];
  let chars = 0;
  for (let index = before.length - 1; index >= 0 && kept.length < RECENT_EXCHANGE_MESSAGES; index--) {
    const message = before[index]!;
    if (!exchangeWith(message, key)) continue;
    const size = Math.min(message.text.length, RECENT_MESSAGE_CHARS, maxChars);
    if (kept.length && chars + size > maxChars) break;
    kept.unshift(message);
    chars += size;
  }
  return kept;
}

/** The most the briefing quotes of the message that called an agent in. */
export const CALL_MESSAGE_CHARS = 4_000;

/** The message that first called agent `key` into the task (none for the
 *  main agent: the task's prompt is its call). */
export function firstCall(messages: readonly Message[], key: string): Message | undefined {
  if (key === MAIN_AGENT) return undefined;
  return messages.find((message) => message.role !== 'agent' && !!message.to?.includes(agentSelector(key)));
}

const when = (ts: number) => Number.isFinite(ts) && ts > 100_000_000_000 ? new Date(ts).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '';

/** How the briefing labels a quoted message. */
function speaker(message: Message, labelOf: (key: string) => string): string {
  if (message.role === 'agent') return 'You';
  const author: string | undefined = message.author;
  if (author && isParticipantKey(author)) return labelOf(author);
  return message.authorLabel ?? (author?.startsWith('task:') ? `Task ${author.slice(5)}` : 'Person');
}

/** A quoted message's words, without the speaker's label its view adds. */
function wordsOf(message: Message, labelOf: (key: string) => string): string {
  const label = message.role !== 'user' ? undefined
    : isParticipantKey(message.author) ? labelOf(message.author) : message.author ? message.authorLabel : undefined;
  return label && message.text.startsWith(`${label}: `) ? message.text.slice(label.length + 2) : message.text;
}

function quote(message: Message, max: number, labelOf: (key: string) => string, task?: string): string {
  const stamp = when(message.ts);
  return `### ${speaker(message, labelOf)}${stamp ? ` · ${stamp}` : ''}\n${clipped(wordsOf(message, labelOf), max, `m:${message.id}`, task)}`;
}

export interface BriefingInput {
  /** The task's Status card as the agent reads it (update_status's answer, compact). */
  status?: string;
  /** The whole conversation as this agent reads it, and how much of it the old session held. */
  messages: Message[];
  boundary: number;
  /** Which fresh session this is, and why the last one ended. */
  number: number;
  reason: RenewalReason;
  /** The old session's size, when known. */
  previousTokens?: number;
  /** The Notes' length now (the fresh session's are pinned as they stand). */
  notesChars?: number;
  /** The agent it is for (participants.ts key); absent: the main agent. */
  agent?: string;
}

/** The conversation's marker where a fresh session began. */
export const SESSION_RENEWED_TITLES: Record<RenewalReason, string> = {
  size: 'New session — the last one had grown large',
  idle: 'New session — the last one sat idle',
  compacted: 'New session — the last one was compacted',
  switched: 'New session',
  lost: 'New session — the last one could not be resumed',
  refused: "New session — the last one outgrew the model's context window",
};

const REASONS: Record<BriefingInput['reason'], string> = {
  size: 'your last session had grown large',
  idle: 'your last session sat idle past its cache',
  compacted: 'your last session was compacted',
  switched: 'this task was just switched to long-running mode',
  lost: 'your last session could not be resumed (it was refused, or could not move to the login this turn runs on)',
  refused: "the model's provider refused your last session as larger than its context window, so this turn goes on in a fresh one (the work in the world is as you left it)",
};

/** The first message of a fresh session: its memory. Followed by the messages
 *  it has not read yet (what changed since its last turn, and what to answer).
 *  An agent called in also reads how it was called: the first message
 *  addressed to it, unless its last exchanges quote it already. */
export function briefingText(input: BriefingInput): string {
  const key = input.agent ?? MAIN_AGENT;
  const recent = recentExchanges(input.messages, input.boundary, key);
  const call = firstCall(input.messages.slice(0, Math.max(0, input.boundary)), key);
  // Its peers by the names the conversation gives them ("Agent 0" beside an Agent 1).
  const labelOf = participantLabels([key, ...conversationAgentKeys(input.messages)]);
  return [
    `(${BRAND}: this is fresh session ${input.number} of this long-running task — ${REASONS[input.reason]}. `
      + 'Your earlier sessions are not in your context; your working memory (in your instructions) and what follows are all you have of them. '
      + 'search_history and read_history find anything older: every message, your steps and tool output.'
      + `${notesSizeText(input.notesChars) ? ` ${notesSizeText(input.notesChars)}` : ''})`,
    call && !recent.includes(call) ? `## How you were called into this task\n${quote(call, CALL_MESSAGE_CHARS, labelOf)}` : '',
    `## The task's Status card\n${input.status?.trim() || '(empty)'}`,
    recent.length ? `## The last exchanges${key === MAIN_AGENT ? '' : ' addressed to you or from you'}, word for word\n${recent.map((message) => quote(message, RECENT_MESSAGE_CHARS, labelOf)).join('\n\n')}` : '',
    '## New since your last turn\nThe messages below this one: answer what is asked there.',
  ].filter(Boolean).join('\n\n');
}

/**
 * The most conversation text a session that starts this turn is handed (wiki
 * features/long-running § Every session starts bounded). About 80k tokens:
 * well inside a 200k window with the system prompt and the work.
 *
 * A fork of another task's agent (a forked Responder or Reviewer, fork_agent,
 * a task whose agent resumes from another's) that cannot take that agent's
 * session or whole conversation as they are starts the way the agent's own
 * next fresh session would (§ Forks): from its memory. Its whole conversation
 * replayed as text is bounded by this; past it (or whenever its source works
 * in long-running mode, whose memory is not its transcript) the fork is
 * briefed instead (#1802: a Responder forked from the CEO replayed 2,199
 * messages and was refused, "Prompt is too long").
 *
 * And whatever a starting session is handed after that — its own task's
 * conversation, after a fork's briefing or none — is held to it too
 * (`boundHanded`; tavya-error b5ad914ef9411687: a Reviewer, briefed from its
 * source, was then handed its own task's 601 messages, 2.3M characters).
 */
export const HANDED_MAX_CHARS = 320_000;
export const FORK_REPLAY_MAX_CHARS = HANDED_MAX_CHARS;
/** Past the bound, the newest messages a starting session still reads word for word. */
export const HANDED_TAIL_CHARS = 160_000;
/** …and after the provider refused what it was handed anyway (tokens are not
 *  characters: scripts that take more tokens per character, pictures). */
export const REFUSED_TAIL_CHARS = 40_000;

/** Why a starting session is handed only the newest part of its conversation. */
export type HandedBoundReason = 'too-large' | 'refused';

/** The activity row a bounded session shows (one line). */
export const HANDED_BOUND_TITLES: Record<HandedBoundReason, string> = {
  'too-large': 'Started from the newest part of the conversation: all of it is too large to hand over',
  refused: "Started again from the newest part of the conversation: the provider refused all of it as too large",
};

export interface HandedBound {
  /** Where the newest messages it is handed whole begin (`deliveredMessages`). */
  tailStart: number;
  /** The newest message, clipped: alone it is larger than the tail. */
  last?: Message;
  /** What it would have been handed: messages after `from`, characters with what precedes them. */
  messages: number;
  chars: number;
}

/**
 * What of `messages[from..]` a session that starts this turn is handed, when
 * all of it (with `extra` characters ahead of it: a briefing) passes `max`:
 * the newest messages within `tail` characters, at least the newest one
 * (clipped if alone it passes `tail`). Undefined: it is handed all of it, or
 * there is nothing to leave out.
 */
export function boundHanded(messages: readonly Message[], from: number, limits: { max: number; tail: number; extra?: number }): HandedBound | undefined {
  const start = Math.min(Math.max(from, 0), messages.length);
  const count = messages.length - start;
  if (!count) return undefined;
  const chars = messages.slice(start).reduce((sum, message) => sum + message.text.length, limits.extra ?? 0);
  if (chars <= limits.max) return undefined;
  let tailStart = messages.length - 1;
  let used = messages[tailStart]!.text.length;
  while (tailStart > start && used + messages[tailStart - 1]!.text.length <= limits.tail) used += messages[--tailStart]!.text.length;
  const newest = messages[messages.length - 1]!;
  const last = newest.text.length > limits.tail ? { ...newest, text: clipped(newest.text, limits.tail, `m:${newest.id}`) } : undefined;
  if (tailStart === start && !last) return undefined;
  return { tailStart, ...(last ? { last } : {}), messages: count, chars };
}

/**
 * The first message (or, after a briefing, the next part of it) of a session
 * handed only the newest part of its conversation: the task's prompt when
 * that is left out, its Status card (unless a briefing ahead has it), the
 * agent's last exchanges among what is left out, word for word, and an
 * outline of everything else left out (`conversationDigest`); the newest
 * messages follow. At most `max` characters (default: as many as the parts'
 * own caps allow): each part is held to its share, so the whole is bounded by
 * construction, whatever the Status card or the conversation hold.
 */
export function handedBriefingText(input: { messages: readonly Message[]; from: number; bound: HandedBound; reason: HandedBoundReason;
  status?: string; key?: string; max?: number }): string {
  const key = input.key ?? MAIN_AGENT;
  const max = input.max ?? HANDED_BRIEFING_CHARS;
  const start = Math.min(Math.max(input.from, 0), input.messages.length);
  const left = input.messages.slice(start, input.bound.tailStart);
  const kept = input.messages.length - input.bound.tailStart;
  const labelOf = participantLabels([key, ...conversationAgentKeys(input.messages)]);
  // The task's own prompt, unless it is among what the session reads.
  const prompt = input.messages.slice(input.bound.tailStart).some((message) => message.id === 'm0') ? undefined
    : [...left].reverse().find((message) => message.id === 'm0');
  const promptChars = Math.min(FORK_PROMPT_CHARS, Math.floor(max * 0.15));
  const statusChars = Math.min(STATUS_BRIEFING_CHARS, Math.floor(max * 0.25));
  const recentChars = Math.min(RECENT_EXCHANGE_CHARS, Math.floor(max * 0.3));
  const digestChars = Math.min(DIGEST_CHARS, Math.floor(max * 0.2));
  const recent = recentExchanges(left, left.length, key, recentChars);
  const outlined = left.filter((message) => message.id !== 'm0' && !recent.includes(message));
  const digest = conversationDigest(outlined, digestChars, labelOf);
  const why = input.reason === 'refused' ? "the model's provider refused this conversation as too large" : 'this conversation is too large to hand you whole';
  const parts = [prompt ? "the task's prompt" : '', input.status !== undefined ? 'its Status card' : '', digest ? 'an outline of the rest' : '',
    recent.length ? 'your last exchanges before them' : ''].filter(Boolean);
  const newest = kept === 1 ? 'its newest message' : `its newest ${kept} messages`;
  return [
    `(${BRAND}: ${why} (${input.bound.messages} messages, about ${Math.round(input.bound.chars / 1000)}k characters), `
      + `so you get ${newest} word for word${input.bound.last ? ' (the newest one clipped)' : ''}${parts.length ? `, after ${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0]} below` : ''}. `
      + 'search_history and read_history find any of the rest: every message, step and tool output.)',
    prompt ? `## The task's prompt\n${clipped(prompt.text, promptChars, 'm:m0')}` : '',
    input.status !== undefined ? `## The task's Status card\n${clippedNote(input.status.trim() || '(empty)', statusChars, 'update_status with no items reads the whole card')}` : '',
    digest ? `## Outline of the earlier conversation (each message's first words; read_history(around: "m:<id>") reads one whole)\n${digest}` : '',
    recent.length ? `## Your last exchanges before them, word for word\n${recent.map((message) => quote(message, Math.min(RECENT_MESSAGE_CHARS, recentChars), labelOf)).join('\n\n')}` : '',
    `## The newest ${kept === 1 ? 'message' : 'messages'}\nThe ${kept === 1 ? 'message' : 'messages'} below this one: answer what is asked there.`,
  ].filter(Boolean).join('\n\n');
}

/** The most a handed briefing takes when nothing tighter is asked (characters). */
export const HANDED_BRIEFING_CHARS = 80_000;
/** …of which a Status card (a co-ordinator's grows past 100k). */
export const STATUS_BRIEFING_CHARS = 24_000;
/** …and the outline of what is left out. */
export const DIGEST_CHARS = 16_000;
/** One line of the outline: a message's first words. */
const DIGEST_LINE_CHARS = 160;

/**
 * An outline of messages a session is not handed: one line each — when, who,
 * its id for read_history, its first words — newest kept first when they do
 * not all fit in `max` characters, listed oldest first. Costs nothing to make
 * (no model reads it first) and points at every message it names.
 */
export function conversationDigest(messages: readonly Message[], max: number, labelOf: (key: string) => string = (key) => key): string {
  if (!messages.length || max < 200) return '';
  const lines: string[] = [];
  let used = 80; // the line that counts what is not listed
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    const words = wordsOf(message, labelOf).replace(/\s+/g, ' ').trim();
    const gist = words.length > DIGEST_LINE_CHARS ? `${words.slice(0, DIGEST_LINE_CHARS)}…` : words;
    const stamp = when(message.ts);
    const line = `- ${stamp ? `${stamp} · ` : ''}${speaker(message, labelOf)} [m:${message.id}]: ${gist || '(no text)'}`;
    if (used + line.length + 1 > max) break;
    lines.unshift(line);
    used += line.length + 1;
  }
  const unlisted = messages.length - lines.length;
  return [unlisted ? `(${unlisted} earlier ${unlisted === 1 ? 'message' : 'messages'} not listed: search_history finds them.)` : '', ...lines]
    .filter(Boolean).join('\n');
}

/** A text held to `max` characters, keeping its start and end, saying where the rest is. */
export function clippedNote(text: string, max: number, where: string): string {
  if (text.length <= max) return text;
  const room = Math.max(0, max - 80);
  const head = Math.floor(room * 0.8), tail = room - head;
  return `${text.slice(0, head)}\n[… ${text.length - head - tail} characters left out: ${where} …]\n${tail ? text.slice(-tail) : ''}`;
}

/**
 * A briefing held to `max` characters, by construction: its first paragraph
 * whole (why the session is fresh), then each `## ` section held to an equal
 * share of what is left, a section that needs less giving the rest to those
 * after it. Every briefing a starting session reads goes through it (a fork's,
 * a long-running renewal's, a handed one), so none outgrows the budget its
 * model's window allows, whatever a Status card or working memory hold.
 */
export function clampBriefing(text: string, max: number): string {
  if (text.length <= max) return text;
  const [head = '', ...sections] = text.split(/\n\n(?=## )/);
  let room = Math.max(0, max - Math.min(head.length, Math.floor(max / 4)));
  const out = [clippedNote(head, Math.floor(max / 4), 'read_history reads the conversation')];
  sections.forEach((section, index) => {
    const share = Math.floor(room / (sections.length - index));
    const headingEnd = section.indexOf('\n');
    const heading = headingEnd < 0 ? section : section.slice(0, headingEnd);
    const body = headingEnd < 0 ? '' : section.slice(headingEnd + 1);
    const kept = section.length <= share ? section
      : `${heading}\n${clippedNote(body, Math.max(0, share - heading.length - 1), 'read_history, read_working_memory and update_status read it whole')}`;
    room -= kept.length + 2;
    out.push(kept);
  });
  return out.join('\n\n');
}

/** The most a fork's briefing quotes of its source task's prompt (its role). */
export const FORK_PROMPT_CHARS = 8_000;

/** Why a fork starts from its source's memory: the source's own next turn
 *  would start a fresh session (a rollover), its session or conversation
 *  could not be carried, or the provider refused what was. */
export type ForkBriefReason = RolloverReason | 'long-running' | 'too-large' | 'refused';

const FORK_REASONS: Record<ForkBriefReason, string> = {
  size: 'its session had grown large, so its own next turn starts a fresh one too',
  idle: 'its session sat idle past its cache, so its own next turn starts a fresh one too',
  compacted: 'its session was compacted, so its own next turn starts a fresh one too',
  'long-running': 'it works in long-running mode, where what it remembers lives in its working memory and Status card rather than in its whole conversation',
  'too-large': 'its whole conversation is too large to carry over',
  refused: "the model's provider refused its whole conversation as too large",
};

/** The activity row a briefed fork shows (one line). */
export const FORK_BRIEFED_TITLES: Record<ForkBriefReason, string> = {
  size: "Started from the source agent's working memory: its session had grown large",
  idle: "Started from the source agent's working memory: its session sat idle",
  compacted: "Started from the source agent's working memory: its session was compacted",
  'long-running': "Started from the source agent's working memory, as its own fresh sessions do",
  'too-large': "Started from the source agent's working memory: its whole conversation is too large to carry over",
  refused: "Started again from the source agent's working memory: the provider refused its whole conversation",
};

export interface ForkBriefingInput {
  /** The source task as people name it (`#12`), and its agent's label. */
  source: string;
  agent: string;
  reason: ForkBriefReason;
  /** The source task's prompt (for a co-ordinator, its role). */
  prompt?: string;
  /** The source agent's working memory (long-running), and the source task's Status card. */
  notes?: string;
  status?: string;
  /** The source agent's conversation as it read it (participants.ts `conversationFor`). */
  messages: Message[];
  /** Its key in that conversation; absent: the main agent. */
  key?: string;
}

/** The first message of a briefed fork: its source agent's memory, then this
 *  task's own messages (what it is asked here) follow. */
export function forkBriefingText(input: ForkBriefingInput): string {
  const key = input.key ?? MAIN_AGENT;
  const recent = recentExchanges(input.messages, input.messages.length, key);
  const labelOf = participantLabels([key, ...conversationAgentKeys(input.messages)]);
  const prompt = input.prompt?.trim();
  return [
    `(${BRAND}: you are a fork of task ${input.source}'s ${input.agent}, and ${FORK_REASONS[input.reason]}. `
      + 'So you start from what that agent keeps of its work: its working memory, its Status card and its last exchanges, below. '
      + `The rest of its conversation is not in your context: search_history and read_history with task: "${input.source}" find any of it, every message and step.)`,
    prompt ? `## Task ${input.source}'s prompt\n${clipped(prompt, FORK_PROMPT_CHARS, 'm:m0', input.source)}` : '',
    input.notes !== undefined ? `## Its working memory\n${input.notes.trim() || '(empty)'}` : '',
    input.status !== undefined ? `## Its Status card\n${input.status.trim() || '(empty)'}` : '',
    recent.length ? `## Its last exchanges, word for word\n${recent.map((message) => quote(message, RECENT_MESSAGE_CHARS, labelOf, input.source)).join('\n\n')}` : '',
    '## Here\nThe messages below this one are this task\'s own: answer what is asked there.',
  ].filter(Boolean).join('\n\n');
}

/** What a fresh session of agent `agent` sees (the guide and the upkeep step say it). */
function freshSees(agent?: string): string {
  return agent && agent !== MAIN_AGENT
    ? 'your role and task prompt, how you were called, your working memory, the Status card, the last few exchanges addressed to you or from you and the new messages'
    : 'your role and task prompt, your working memory, the Status card, the last few exchanges with people and the new messages';
}

/** The one short step an old session gets before it is replaced. An agent
 *  called in keeps its Notes only: the Status card has one keeper, the main agent. */
export function upkeepText(reason: RenewalReason, notesEmpty: boolean, agent?: string): string {
  const called = !!agent && agent !== MAIN_AGENT;
  return `(${BRAND}: this session is about to be replaced — ${REASONS[reason]}. Your next turn starts a fresh session that sees only `
    + `${freshSees(agent)}. `
    + (notesEmpty
      ? 'Your working memory is empty: write it now with update_working_memory, as Long-running mode in your instructions says. If you keep such a plan elsewhere (a Memory page), move its content into your working memory. '
      : 'Bring your working memory up to date now with update_working_memory, as Long-running mode in your instructions says; drop what is finished. ')
    + (called ? '' : 'Bring the Status card up to date with update_status. ')
    + 'Do nothing else in this step (no other tools, no messages to anyone), and reply only "Saved.")';
}

/** The context meter on a long-running turn: how big its session is and what
 *  the task has cost, so the agent can keep its own context lean. */
export function meterText(contextTokens: number | undefined, costUsd: number | undefined): string {
  const parts: string[] = [];
  if (contextTokens !== undefined) parts.push(`this session holds about ${Math.round(contextTokens / 1000)}k tokens (a fresh session starts past ${ROLL_CONTEXT_TOKENS / 1000}k)`);
  if (costUsd !== undefined) parts.push(`this task has used about $${costUsd < 10 ? costUsd.toFixed(2) : Math.round(costUsd)} of model tokens so far`);
  return parts.length ? `Context: ${parts.join('; ')}.` : '';
}

/** How a long-running agent works: what a fresh session sees, and so what
 *  its Notes must hold. Paid on every turn of every long-running task: keep
 *  it short. The system prompt carries it; a session that began outside the
 *  mode is handed it once (`longRunningSwitchedText`). */
function guideText(own?: OwnNotes): string {
  const called = !!own && own.agent !== MAIN_AGENT;
  const memory = called
    ? `your working memory (update_working_memory; your own page, ${own!.path}: the main agent's and other agents' working memory are theirs, read_working_memory(agent) reads them) and the Status card (the main agent keeps it)`
    : 'your working memory (update_working_memory) and the Status card';
  return `Long-running mode: what you remember lives in ${memory}, not in this session. Any turn may start a fresh session: when this one grows large or idles, and with no warning when it is lost. A fresh session sees only ${freshSees(own?.agent)}. All else is gone from its context: search_history and read_history find it only if you know to look.
So before ending every turn that changed anything, put in your working memory what would otherwise be lost:
- standing instructions and preferences people gave in conversation (who, when);
- promises you made to people${called ? ' and to the agent that called you' : ''};
- facts you need to act: ids, accounts, paths, how to check things;
- the plan, each open thread with its task and why it waits, decisions (who, when), how-tos.
Leave out finished work's detail and what the repo, Memory or the Status card holds. Keep your working memory lean (at most 64k characters): it is not a transcript or a report.`;
}

/** Whose Notes an agent keeps: an agent called in (`agent-N`) names its own page. */
export interface OwnNotes { agent: string; path: string }

/** The standing instruction of a long-running task's main agent (system prompt). */
export const LONG_RUNNING_GUIDE = `\n\n${guideText()}`;

/** The same for any agent: one called in reads its own page's name. */
export const longRunningGuide = (own?: OwnNotes): string => `\n\n${guideText(own)}`;

/** Said once to an agent whose Notes are empty while its context holds the
 *  work: a session switched to the mode, or a fork's inherited conversation. */
export const WRITE_NOTES_NOW = 'Your working memory is empty: write it now from everything in this conversation.';

/** What a session that began outside long-running mode is told once, when it
 *  is switched on (its system prompt may never say: a Codex thread keeps the
 *  instructions it started with): the long_running tool's answer, or a note
 *  on its next turn when someone else switched it — or, for an agent called
 *  in, when its session predates the mode reaching called-in agents. */
export function longRunningSwitchedText(notesEmpty: boolean, own?: OwnNotes): string {
  return `${BRAND}: this task is now in long-running mode. ${guideText(own)}${notesEmpty ? `\n${WRITE_NOTES_NOW}` : ''}`;
}

/** The instruction every other Do agent gets: when to switch. */
export const LONG_RUNNING_HINT = `

Long-running work: when this task's work spans days or many turns, or your context has been compacted, switch it to long-running mode with long_running(enabled: true, working_memory): you then work from a working memory you keep (your plan, open threads, decisions, how-tos) and fresh sessions instead of one ever-growing one.`;
