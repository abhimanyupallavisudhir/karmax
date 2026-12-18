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
}

/** A turn stopped because its model kept answering without doing anything.
 * Classified `agent-stalled` (core.ts classifyTurnError): the task stops for a
 * person, without a Resolve turn, and Retry continues the session. */
export class AgentMadeNoProgress extends Error {
  constructor(readonly responses: number, readonly idleMs: number, readonly detail?: string) {
    super(detail ?? noProgressMessage(responses, idleMs));
    this.name = 'AgentMadeNoProgress';
  }
}

/** What a person reads: what happened, that nothing ran, what Retry does. */
export function noProgressMessage(responses: number, idleMs: number): string {
  const minutes = Math.max(1, Math.round(idleMs / 60_000));
  return `The agent made no progress for ${minutes} minutes: ${responses} model responses in a row finished no tool call `
    + `and said nothing, so ${BRAND} stopped its turn. Retry continues where it left off; if it happens again, choose another model.`;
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
  return {
    observe(activity, at = Date.now()) {
      if (isProgress(activity)) {
        const journaled = responses >= JOURNAL_FROM;
        since = at;
        responses = 0;
        return journaled ? { save: true } : {};
      }
      if (!isEmptyResponse(activity)) return {};
      responses++;
      if (responses >= maxResponses && at - since >= maxMs) return { save: true, fired: new AgentMadeNoProgress(responses, at - since) };
      return responses >= JOURNAL_FROM ? { save: true } : {};
    },
    state: () => (responses > 0 ? { since, responses } : undefined),
  };
}

/** The first sentences of a stop because the model's provider keeps failing
 * the conversation at its size (so-arena#6); the console keys on them. */
export const PROVIDER_STUCK_HEADLINE = "The model provider keeps failing at this conversation's size.";
export const PROVIDER_STUCK_ADVICE = 'Choose another model, or start a new attempt.';

/** Two conversation sizes are the same when within 10% of the larger (the
 * plugin's own rule, opencode-stall-guard.mjs sameContext). */
export function sameContext(a: number | undefined, b: number | undefined): boolean {
  return !!a && !!b && a > 0 && b > 0 && Math.abs(a - b) <= 0.1 * Math.max(a, b);
}

/** What the provider did to an OpenCode turn's requests (opencode-stall-guard.mjs providerTrace). */
export interface ProviderTrace {
  /** Requests the provider failed (stream dropped, 5xx, 429), and since the last finished step. */
  drops: number;
  dropsSinceStep?: number;
  /** Steps that finished in the turn. */
  finished: number;
  /** The conversation's size, in tokens, when it was last sent. */
  context: number;
  /** The provider's last error, scrubbed. */
  error?: string;
}

/** A turn stopped because its model provider failed the conversation again at
 * the size it already failed it, with nothing finished since (so-arena#6):
 * waiting did not help, and Retry would send the same conversation. Like a
 * no-progress stop (agent-stalled), a person decides; the message leads with
 * choosing another model, its detail (provider, error, size) in parentheses. */
export class ProviderKeepsFailing extends AgentMadeNoProgress {
  constructor(readonly vendor: string, readonly trace: ProviderTrace) {
    super(trace.drops, 0, providerStuckMessage(vendor, trace));
    this.name = 'ProviderKeepsFailing';
  }
}

export function providerStuckMessage(vendor: string, trace: ProviderTrace): string {
  // One parenthesis: the console reads it as the detail (web/app.js stuckProviderStop).
  const detail = [trace.error ? `${vendor}: ${trace.error.replace(/[()]/g, '').replace(/[.\s]+$/, '')}` : vendor,
    trace.drops ? `${trace.drops} request${trace.drops === 1 ? '' : 's'} dropped` : '',
    trace.context ? `~${Math.round(trace.context / 1000).toLocaleString('en-US')}K tokens` : ''].filter(Boolean).join(' · ');
  return `${PROVIDER_STUCK_HEADLINE} ${PROVIDER_STUCK_ADVICE} (${detail})`;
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

const TRACE = Symbol.for('tavya.providerTrace');

/** Attach what the provider did to a turn's requests to the error the turn
 * fails with (acp.ts), for the activity to read (providerTraceOf). */
export function withProviderTrace<E>(error: E, trace: ProviderTrace | undefined): E {
  if (trace && error && typeof error === 'object') Object.defineProperty(error, TRACE, { value: trace, enumerable: false, configurable: true });
  return error;
}

/** The provider trace on an error or any of its causes, else undefined. */
export function providerTraceOf(error: unknown): ProviderTrace | undefined {
  for (let at = error, depth = 0; at && typeof at === 'object' && depth < 8; at = (at as { cause?: unknown }).cause, depth++) {
    const trace = (at as Record<symbol, unknown>)[TRACE] as ProviderTrace | undefined;
    if (trace) return trace;
    if (at instanceof ProviderKeepsFailing) return at.trace;
  }
  return undefined;
}
