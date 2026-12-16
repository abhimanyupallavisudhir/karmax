/**
 * The no-progress guard: a turn whose model keeps answering without doing
 * anything ends with a plain message for a person, instead of running on.
 *
 * Task #1337 (OpenCode, Gemini 4 Neon through OpenRouter, 2026-12-09) spent
 * 15 hours "about to call create_sub_task": 741 model responses in a row each
 * ended with OpenRouter's `finish_reason: "error"` (Gemini's
 * MALFORMED_FUNCTION_CALL), which OpenCode records as `unknown` and answers by
 * asking the model again, so nothing ran, nothing was said and nothing failed.
 * The stall guard (#1243) counts bytes, and bytes kept coming. The harness's
 * own guard (opencode-stall-guard.mjs) now tells the model and stops after a
 * few such responses; this one is the same promise for every harness and every
 * way a model can loop without effect (a provider failing every request after
 * minutes of thinking, a harness re-asking on any other finish).
 *
 * Progress is a tool call that finished (completed or failed: the model got a
 * result) or a reply with words. A model response without progress shows as a
 * `reasoning` activity, every harness's thinking. The guard fires when both
 * NO_PROGRESS_RESPONSES such responses came in a row and NO_PROGRESS_MS passed
 * since the last progress: the count alone would end a single long thought that
 * a harness splits into many blocks (Claude: 12 blocks in 80 s), the time alone
 * one slow, legitimate thought (Gemini thought 16 minutes per request).
 * Measured over 30 days of production turns (8,000; wiki
 * features/no-progress-guard): no turn that made progress reached 10 such
 * responses over 30 minutes; #1337 would have stopped after 34 minutes, two
 * Gemini turns whose every request failed after ~15 minutes of thought after
 * 33 and 61.
 *
 * Its state rides in the turn journal (TurnJournal.noProgress), so a retried
 * attempt (a worker restart: #1337 was resumed twice by deploys, each time
 * starting over) and a turn continued after a provider outage keep counting.
 * A person's Retry starts a new turn, and the count with it. Pure.
 */
import type { AgentActivity } from '../domain/types.js';
import { BRAND } from '../domain/brand.js';

/** Model responses in a row without progress before the guard may fire. */
export const NO_PROGRESS_RESPONSES = 10;
/** And no progress for this long. */
export const NO_PROGRESS_MS = 30 * 60_000;

/** The count is journaled from this many responses on: shorter runs are most
 * turns' ordinary rhythm (think, act), and losing one to a restart costs
 * nothing, while journaling each would write twice per tool call. */
const JOURNAL_FROM = 3;

/** What the guard has counted since the turn's last progress (in the turn journal). */
export interface NoProgressState {
  /** When the turn last made progress (or, with nothing recorded, when this attempt started). */
  since: number;
  /** Model responses since then that did nothing. */
  responses: number;
  /** Times since then that the model provider failed the turn, which the
   * workflow waited out and continued (providerFailed), and the last one's words. */
  failures?: number;
  failure?: string;
}

/** The longest provider's words kept in the journal and quoted. */
const FAILURE_WORDS = 160;

/** A turn stopped because its model kept answering without doing anything.
 * Classified `agent-stalled` (core.ts classifyTurnError): the task stops for a
 * person, without a Resolve turn, and Retry continues the session. */
export class AgentMadeNoProgress extends Error {
  constructor(readonly responses: number, readonly idleMs: number, readonly detail?: string,
    failures?: Pick<NoProgressState, 'failures' | 'failure'>) {
    super(detail ?? noProgressMessage(responses, idleMs, failures));
    this.name = 'AgentMadeNoProgress';
  }
}

const words = (text: string) => text.trim().replace(/[.\s]+$/, '');

/** What a person reads: what happened, that nothing ran, what Retry does. A
 * provider that failed the turn meanwhile is named: the responses that "said
 * nothing" were most likely its failed requests (tavya-error 11c5deeebf770b26). */
export function noProgressMessage(responses: number, idleMs: number, { failures, failure }: Pick<NoProgressState, 'failures' | 'failure'> = {}): string {
  const minutes = Math.max(1, Math.round(idleMs / 60_000));
  const provider = failures
    ? `, while its model provider failed ${failures} ${failures === 1 ? 'time' : 'times'}${failure && words(failure) ? ` (${words(failure)})` : ''}`
    : '';
  return `The agent made no progress for ${minutes} minutes: ${responses} model responses in a row finished no tool call `
    + `and said nothing${provider}, so ${BRAND} stopped its turn. Retry continues where it left off; if it happens again, choose another model.`;
}

/** The count once the model provider failed the turn, which the workflow waits
 * out and continues: undefined when the turn was moving (nothing journaled). */
export function providerFailed(state: NoProgressState | undefined, reason?: string): NoProgressState | undefined {
  if (!state) return undefined;
  const { failure: _previous, ...rest } = state;
  const failure = reason?.trim().slice(0, FAILURE_WORDS);
  return { ...rest, failures: (state.failures ?? 0) + 1, ...(failure ? { failure } : {}) };
}

/**
 * What the model reads first when its turn is continued after a provider
 * failure that came while its responses did nothing. Told only that the
 * provider "was unavailable", a model plans the very step whose requests keep
 * failing again (tavya-error 11c5deeebf770b26: OpenRouter dropped each Gemini
 * request ~150 s into planning one large script, five times a turn, for 35
 * minutes; pramana #227: ~16 minutes of thought per request). Shorter
 * responses are the one thing the model can change, and they succeeded in the
 * same session. Undefined when the turn was moving.
 */
export function providerFailureNote(state: NoProgressState | undefined, now = Date.now()): string | undefined {
  if (!state || state.responses <= 0) return undefined;
  const minutes = Math.max(1, Math.round((now - state.since) / 60_000));
  const failures = (state.failures ?? 0) > 1 ? ` and ${state.failures} provider failures` : '';
  return `Your last ${state.responses} responses, over ${minutes} minutes${failures}, ran no tool and said nothing before the provider failed, `
    + 'so none of what you planned has happened. The provider may be failing on long responses: do not plan it all again in one response. '
    + 'Think less before you act, and take one small step per response: a short command, or a long file written in parts '
    + '(create it with the first part, then add the rest).';
}

/** A tool call that finished, or words said: the turn moved. */
export function isProgress(activity: AgentActivity): boolean {
  if (activity.bySubagent) return false;
  if (['tool', 'command', 'search', 'file', 'subagent'].includes(activity.kind))
    return activity.phase === 'completed' || activity.phase === 'failed';
  return activity.kind === 'message' && activity.phase === 'completed' && !!(activity.title?.trim() || activity.detail?.trim());
}

/** A model response that did nothing (so far): its thinking, finished. */
const isEmptyResponse = (activity: AgentActivity) =>
  activity.kind === 'reasoning' && activity.phase === 'completed' && !activity.bySubagent;

export interface NoProgressGuard {
  /** Count one activity. `save`: the state changed in a way worth journaling;
   * `fired`: the turn must stop (the error to throw). */
  observe(activity: AgentActivity, now?: number): { save?: true; fired?: AgentMadeNoProgress };
  /** The state to journal; undefined once the turn moved again. */
  state(): NoProgressState | undefined;
}

export function noProgressGuard(restored: NoProgressState | undefined, now = Date.now(),
  limits: { responses?: number; ms?: number } = {}): NoProgressGuard {
  const maxResponses = limits.responses ?? NO_PROGRESS_RESPONSES;
  const maxMs = limits.ms ?? NO_PROGRESS_MS;
  let since = restored?.since ?? now;
  let responses = restored?.responses ?? 0;
  let failures = restored?.failures ?? 0;
  let failure = restored?.failure;
  return {
    observe(activity, at = Date.now()) {
      if (isProgress(activity)) {
        const journaled = responses >= JOURNAL_FROM;
        since = at;
        responses = 0;
        failures = 0;
        failure = undefined;
        return journaled ? { save: true } : {};
      }
      if (!isEmptyResponse(activity)) return {};
      responses++;
      if (responses >= maxResponses && at - since >= maxMs)
        return { save: true, fired: new AgentMadeNoProgress(responses, at - since, undefined, { failures, failure }) };
      return responses >= JOURNAL_FROM ? { save: true } : {};
    },
    state: () => (responses > 0 ? { since, responses, ...(failures ? { failures } : {}), ...(failure ? { failure } : {}) } : undefined),
  };
}

/** What a person reads when the model's last responses were all lost before
 * anything ran, even after it was told (OpenCode: opencode-stall-guard.mjs). */
export function lostResponsesMessage(record: { responses?: unknown; finish?: unknown; outputTokens?: unknown }): string {
  const responses = Math.max(1, Number(record.responses) || 1);
  const finish = typeof record.finish === 'string' ? record.finish : 'unknown';
  const tokens = Number(record.outputTokens) || 0;
  const how = finish === 'length'
    ? `each was cut off at the output limit${tokens ? ` (${tokens.toLocaleString('en-US')} tokens)` : ''} before it did anything`
    : `its provider rejected each before any of it ran (finish reason "${finish}": most often a tool call the model could not write validly)`;
  return `The model's last ${responses} responses were lost: ${how}, even after the agent was told, so ${BRAND} stopped its turn. `
    + 'Retry continues where it left off; if it happens again, choose another model.';
}
