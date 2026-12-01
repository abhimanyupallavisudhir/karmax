/**
 * One MCP tool call that may ask the person something (`elicitation/create`)
 * on the way (wiki features/mcp-elicitation). Shared by the gateway (app
 * connections) and the task's tool runner (Tools connections), so both give
 * the agent the same result. Imports only the SDK: the runner bundles it.
 *
 * The server's working time is bounded (`workMs`, extended by progress
 * notifications up to `maxWorkMs`), but the clock stops while a person is
 * being asked: their answer may take minutes. The call ends "not done yet"
 * for the agent — never as success — when nobody has answered in time, or
 * when the server gives up first (servers time out their own question, often
 * after a minute): then the question stops waiting too, so that a later
 * answer is kept for the repeat of the call instead of going to a call that
 * is over.
 */
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ElicitRequestSchema, ElicitationCompleteNotificationSchema, UrlElicitationRequiredError } from '@modelcontextprotocol/sdk/types.js';
import type { ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { statelessRequest } from './stateless.js';

/** What the person said, for the server; or "not done yet", for the agent. */
export type AskResult = { answer: { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> } } | { waiting: { id: string; text: string } };
/** Ask the person; `signal` aborts the wait (the call is over), which must then resolve "waiting". */
export type Ask = (params: unknown, binding: { tool: string; args: unknown } | undefined, signal: AbortSignal) => Promise<AskResult>;

/** The client capability tavya declares where a person can answer: both modes, end to end. */
export const ELICITATION_CAPABILITY = { elicitation: { form: {}, url: {} } } as const;

/** Marks a result that is tavya's, not the server's: the call did not complete. */
export const WAITING_META = 'io.tavya/elicitation';

export function waitingResult(waiting: { id: string; text: string }) {
  return { isError: true, content: [{ type: 'text' as const, text: waiting.text }], _meta: { [WAITING_META]: { id: waiting.id, status: 'waiting' } } };
}

type Pending = { stop: AbortController; done: Promise<AskResult> };
type Entry = {
  tool: string; args: unknown; controller: AbortController; clock: WorkClock;
  /** Questions to people pending for this call: stopped when the call ends first. */
  asking: Set<Pending>;
  waiting?: { id: string; text: string };
  onProgress?: (message?: string) => void;
};

/**
 * A session's elicitation handling: `install` before connecting (it declares
 * the handler; the capability goes in the client's options), then `call`.
 * A question is bound to the call it interrupts when only one is running.
 */
export class ElicitingCalls {
  private active = new Map<number, Entry>();
  private next = 0;
  constructor(private ask: Ask, private onComplete?: (elicitationId: string) => void) {}

  install(client: Client) {
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      const calls = [...this.active.values()];
      const call = calls.length === 1 ? calls[0] : undefined;
      const stop = new AbortController();
      for (const c of calls) c.clock.pause();
      // Whoever called us hears that the call is alive while a person decides (progress), so it does not give up.
      const beat = setInterval(() => { for (const c of calls) c.onProgress?.('Waiting for a person to answer the server'); }, 15_000);
      (beat as { unref?: () => void }).unref?.();
      const pending: Pending = { stop, done: this.ask(request.params, call ? { tool: call.tool, args: call.args } : undefined, stop.signal) };
      for (const c of calls) c.asking.add(pending);
      try {
        const outcome = await pending.done;
        if ('answer' in outcome) return outcome.answer as ElicitResult;
        // Nobody answered in time: the call stops here, and says why.
        for (const c of call ? [call] : calls) { c.waiting = outcome.waiting; c.controller.abort(); }
        return { action: 'cancel' };
      } finally {
        clearInterval(beat);
        for (const c of calls) { c.asking.delete(pending); c.clock.resume(); }
      }
    });
    if (this.onComplete) client.setNotificationHandler(ElicitationCompleteNotificationSchema, (notification) => {
      this.onComplete!(notification.params.elicitationId);
    });
  }

  /** `tools/call` with the person-aware clock; resolves to the server's result or tavya's "not done yet". */
  async call(client: Client, params: { name: string; arguments?: Record<string, unknown> },
    options: { workMs?: number; maxWorkMs?: number; signal?: AbortSignal; onProgress?: (message?: string) => void } = {}) {
    const controller = new AbortController();
    const clock = new WorkClock(options.workMs ?? 60_000, options.maxWorkMs ?? 180_000, () => controller.abort(new Error('The MCP server did not answer in time')));
    const id = this.next++;
    const entry: Entry = { tool: params.name, args: params.arguments ?? {}, controller, clock, asking: new Set(), onProgress: options.onProgress };
    this.active.set(id, entry);
    const relay = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', relay, { once: true });
    let result: Awaited<ReturnType<Client['callTool']>> | undefined;
    let failure: unknown;
    try {
      // The SDK's own timeout is out of the way: the work clock above decides.
      result = await client.callTool({ name: params.name, ...(params.arguments ? { arguments: params.arguments } : {}) }, undefined,
        { signal: controller.signal, timeout: 24 * 3600_000, onprogress: (progress) => { clock.bump(); options.onProgress?.(progress.message); } });
    } catch (error) { failure = error; }
    try {
      // The call is over while a person is still being asked (the server gave up on its question,
      // or the agent hung up): the question stops waiting, and its answer is kept for a repeat.
      for (const pending of entry.asking) {
        pending.stop.abort();
        const outcome = await pending.done.catch(() => undefined);
        if (outcome && 'waiting' in outcome) entry.waiting = outcome.waiting;
      }
      if (entry.waiting) return waitingResult(entry.waiting);
      if (failure instanceof UrlElicitationRequiredError) return await this.urlRequired(failure, params, options.signal);
      if (failure !== undefined) throw failure;
      return result!;
    } finally {
      clock.stop();
      this.active.delete(id);
      options.signal?.removeEventListener('abort', relay);
    }
  }

  /**
   * The same call in 2026-07-28 form (stateless.ts): the server's questions
   * come as `input_required` results; each is asked like any other, then the
   * call is made again with the answers and the server's `requestState`. A
   * server may ask again (another round), up to a few times.
   */
  async callStateless(http: { fetch: typeof fetch; url: string }, params: { name: string; arguments?: Record<string, unknown> },
    options: { workMs?: number; maxWorkMs?: number; signal?: AbortSignal; onProgress?: (message?: string) => void } = {}) {
    const controller = new AbortController();
    const clock = new WorkClock(options.workMs ?? 60_000, options.maxWorkMs ?? 180_000, () => controller.abort(new Error('The MCP server did not answer in time')));
    const relay = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', relay, { once: true });
    const binding = { tool: params.name, args: params.arguments ?? {} };
    let retry: Record<string, unknown> = {};
    try {
      for (let round = 0; round < 5; round++) {
        const result = await statelessRequest('tools/call', { name: params.name, arguments: params.arguments ?? {}, ...retry },
          { ...http, capabilities: { ...ELICITATION_CAPABILITY }, signal: controller.signal, onProgress: (message) => { clock.bump(); options.onProgress?.(message); } });
        if (result.resultType !== 'input_required') { const { resultType: _complete, ...complete } = result; return complete as Awaited<ReturnType<Client['callTool']>>; }
        const answers: Record<string, unknown> = {};
        clock.pause();
        const beat = setInterval(() => options.onProgress?.('Waiting for a person to answer the server'), 15_000);
        (beat as { unref?: () => void }).unref?.();
        try {
          for (const [key, request] of Object.entries((result.inputRequests ?? {}) as Record<string, { method?: string; params?: unknown }>)) {
            // Only questions to the person were declared; anything else is left unanswered.
            if (request?.method !== 'elicitation/create') continue;
            const outcome = await this.ask(request.params, binding, controller.signal);
            if ('waiting' in outcome) return waitingResult(outcome.waiting);
            answers[key] = outcome.answer;
          }
        } finally { clearInterval(beat); clock.resume(); }
        retry = { inputResponses: answers, ...(result.requestState !== undefined ? { requestState: result.requestState } : {}) };
      }
      return { isError: true, content: [{ type: 'text' as const, text: 'Not done: the server kept asking for more after five answers.' }] };
    } finally {
      clock.stop();
      options.signal?.removeEventListener('abort', relay);
    }
  }

  /** The server needs the person on its own page(s) first (-32042): each page becomes a card. */
  private async urlRequired(error: UrlElicitationRequiredError, params: { name: string; arguments?: Record<string, unknown> }, signal?: AbortSignal) {
    for (const elicitation of error.elicitations) {
      const outcome = await this.ask({ ...elicitation, mode: 'url' }, { tool: params.name, args: params.arguments ?? {} }, signal ?? new AbortController().signal);
      if ('waiting' in outcome) return waitingResult(outcome.waiting);
      if (outcome.answer.action !== 'accept') return { isError: true, content: [{ type: 'text' as const,
        text: `Not done: the person ${outcome.answer.action === 'decline' ? 'declined' : 'dismissed'} the server's request to open ${hostOf(elicitation.url)} (“${elicitation.message}”).` }] };
    }
    return { isError: true, content: [{ type: 'text' as const,
      text: `Not done yet: the person opened ${error.elicitations.map((e) => hostOf(e.url)).join(', ')} for this server. Once they have finished there, make the same call again.` }] };
  }
}

const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };

/** A budget of server working time that stops while someone is asked, and grows (to a cap) with progress. */
export class WorkClock {
  private timer?: ReturnType<typeof setTimeout>;
  private paused = 0;
  private startedAt = Date.now();
  private spent = 0;
  private deadline: number;
  constructor(private workMs: number, private maxWorkMs: number, private expire: () => void) {
    this.deadline = workMs;
    this.arm();
  }
  private arm() {
    clearTimeout(this.timer);
    this.startedAt = Date.now();
    this.timer = setTimeout(this.expire, Math.max(0, this.deadline - this.spent));
    (this.timer as { unref?: () => void }).unref?.();
  }
  pause() { if (this.paused++ === 0) { clearTimeout(this.timer); this.spent += Date.now() - this.startedAt; } }
  resume() { if (this.paused > 0 && --this.paused === 0) this.arm(); }
  /** Progress: the server is still working; another `workMs`, up to `maxWorkMs` in all. */
  bump() {
    if (this.paused) return;
    this.spent += Date.now() - this.startedAt;
    this.deadline = Math.min(this.maxWorkMs, this.spent + this.workMs);
    this.arm();
  }
  stop() { clearTimeout(this.timer); this.paused = 1; }
}
