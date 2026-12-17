/**
 * tavya's OpenCode plugin: OpenCode must not wait or loop on a model that
 * never moves the turn on. Two guards, each ending the turn with a plain
 * message the adapter reads from KARMAX_OPENCODE_STALL_FILE (acp.ts):
 *
 * 1. A request the provider never answers ends the turn after one retry,
 * instead of after OpenCode's five (task #1243). OpenCode 1.18 aborts a
 * request whose provider sends nothing at all, neither headers nor a byte of
 * the stream, for its `headerTimeout` or `chunkTimeout` (tavya sets both:
 * acp.ts openCodeTimeouts), and retries it up to five times. A keep-alive or a
 * thinking delta is a byte, so a request that is thinking, however long, never
 * times out. Five retries of a silent provider kept a turn waiting half an hour
 * before it failed with OpenCode's own words for it. Here the second timeout in
 * a row (the request and its one retry) stops the session's request. Any other
 * answer between two timeouts starts the count again.
 *
 * 2. A response lost before any of it ran reaches the model (task #1337).
 * OpenRouter ends a response Gemini could not finish (its
 * MALFORMED_FUNCTION_CALL: a tool call whose arguments it failed to write) with
 * `finish_reason: "error"`, no usage and no error object; OpenCode records that
 * as finish `unknown` and asks the model again with nothing new, so it planned
 * the same call 741 times over 15 hours. A response cut off at the output cap
 * (`length`) ends the turn silently instead. Before each model call, a note
 * after the latest lost responses says what happened and what to do instead
 * (lostResponseNote), and the earlier lost ones are left out; when
 * LOST_RESPONSES_LIMIT came in a row anyway, the session's request is stopped.
 *
 * 3. A provider that fails requests (its stream dropped, a 5xx or a 429) is
 * told apart from a model that answers with nothing (so-arena#6: OpenRouter
 * dropped every request of a ~600K-token Gemini conversation after ~2.5
 * minutes of thinking, and each try read as an empty response). Each such
 * retry is counted in KARMAX_OPENCODE_PROVIDER_FILE (providerTrace), with the
 * conversation's size and the steps finished since, for the adapter to read.
 * When the turn continues a conversation the provider already failed at this
 * size (KARMAX_OPENCODE_STUCK_CONTEXT) and nothing has finished since, the
 * first new failure stops the session (record `stuck`) instead of retrying.
 *
 * Dependency-free: it runs from the world's injection directory in a sandbox,
 * as the attachments plugin does. Its only export is the plugin (OpenCode may
 * load every export of a plugin module as one); the rules it applies hang off
 * it, for tests.
 */
import fs from 'node:fs';
import path from 'node:path';

/** OpenCode's messages for a request the provider left silent: no response
 * headers within `headerTimeout`, no stream bytes within `chunkTimeout`. */
const SILENT = /Provider response headers timed out|SSE read timed out/i;

/** Timeouts in a row that stop the request: the request, then its one retry. */
const STALLED_ATTEMPTS = 2;

/** Parts that only a provider's answer makes. A `step-start` is not one: a
 * stream that sends its headers and then nothing makes it too. */
const ANSWER_PARTS = new Set(['text', 'reasoning', 'tool']);

/** The record the adapter reads once a session's request is stalled, else
 * undefined. `seen` holds each session's timeouts in a row; `event` is one of
 * OpenCode's bus events: `session.status` (`{ type: 'retry', attempt, message }`
 * before each retry) counts a timeout; anything the provider answered
 * (`message.part.delta`, a text, reasoning or tool part) or the session going
 * idle starts the count again. */
function stallRecord(seen, event, now = Date.now()) {
  const props = event?.properties ?? {};
  if (event?.type === 'message.part.delta') { seen.delete(props.sessionID); return undefined; }
  if (event?.type === 'message.part.updated') {
    if (ANSWER_PARTS.has(props.part?.type)) seen.delete(props.part?.sessionID);
    return undefined;
  }
  if (event?.type !== 'session.status' || !props.sessionID || !props.status) return undefined;
  const { sessionID, status } = props;
  if (status.type === 'idle') { seen.delete(sessionID); return undefined; }
  if (status.type !== 'retry') return undefined;
  if (!SILENT.test(String(status.message ?? ''))) { seen.delete(sessionID); return undefined; }
  const count = (seen.get(sessionID) ?? 0) + 1;
  seen.set(sessionID, count);
  if (count < STALLED_ATTEMPTS) return undefined;
  seen.delete(sessionID);
  return { sessionID, attempts: count, message: String(status.message), at: now };
}

/** How a response ended when it did nothing: OpenCode's finish for a provider
 * finish it does not know (OpenRouter's "error"), and the output cap. */
const LOST_FINISHES = new Set(['unknown', 'other', 'error', 'length']);

/** Lost responses in a row, the model's last being lost, before the session's
 * request is stopped: the first, then three more each after a note. */
const LOST_RESPONSES_LIMIT = 4;

/** A response that ended before any of it ran: a finish above, no tool call,
 * no words, and no error (OpenCode's own failures end the turn). */
function isLost(message) {
  const info = message?.info;
  if (info?.role !== 'assistant' || info.error || !LOST_FINISHES.has(info.finish)) return false;
  return !(message.parts ?? []).some((part) => part.type === 'tool' || (part.type === 'text' && String(part.text ?? '').trim()));
}

/** Where the conversation's newest model responses end: before the messages
 * sent since (a person's, a new turn's prompt), which it has not answered yet. */
function answeredEnd(messages) {
  let end = messages.length;
  while (end > 0 && messages[end - 1]?.info?.role === 'user') end--;
  return end;
}

/** The lost responses the model's newest answers end with (oldest first), else []. */
function trailingLost(messages, end = answeredEnd(messages)) {
  let start = end;
  while (start > 0 && isLost(messages[start - 1])) start--;
  return messages.slice(start, end);
}

/** What the model reads after its lost responses: what happened, that nothing
 * ran, and what to do instead. */
function lostResponseNote(lost) {
  const last = lost.at(-1).info;
  if (last.finish === 'length') {
    const written = (Number(last.tokens?.output) || 0) + (Number(last.tokens?.reasoning) || 0);
    return `(tavya: your last response was cut off at ${written ? `${written.toLocaleString('en-US')} output tokens, ` : ''}`
      + 'the most one response may write here (thinking included), before it did or said anything: nothing from it ran. '
      + 'Think less before you act, and put long text in a file: write it with your write tool, then pass a short argument '
      + 'that names the file.)';
  }
  const count = lost.length > 1 ? `last ${lost.length} responses` : 'last response';
  return `(tavya: your ${count} ended before any of it ran: the model provider rejected what you were writing, `
    + `with no error you could see (finish reason "${last.finish}"). This is most often a tool call whose arguments `
    + 'were not valid: a key you cannot write (one holding a colon: write agent_do, not agent:do) or a very long text argument. '
    + 'Nothing from it ran: no tool was called. Do not repeat it as it was. '
    + 'Put long text (a brief, a prompt, a document) in a file first with your write tool, then make the call with short '
    + 'arguments that name the file: for create_sub_task, a short prompt that tells the sub-task to read it.)';
}

/** Add the note after the model's newest lost responses (leaving out all but
 * the last of them: they only repeat a plan that never ran), before anything
 * sent since, and say whether the session's request must stop: only when the
 * model is asked again with nothing new. Changes `messages` in place, which
 * OpenCode passes to the model and does not store. */
function noteLostResponses(messages, now = Date.now()) {
  const end = answeredEnd(messages);
  const lost = trailingLost(messages, end);
  if (!lost.length) return undefined;
  const last = lost.at(-1);
  const info = last.info;
  const id = `${info.id}-tavya-lost`;
  const note = {
    info: { id, sessionID: info.sessionID, role: 'user', time: { created: (info.time?.completed ?? info.time?.created ?? now) + 1 },
      agent: info.agent ?? info.mode ?? 'build', model: { providerID: info.providerID, modelID: info.modelID } },
    parts: [{ id: `${id}-text`, sessionID: info.sessionID, messageID: id, type: 'text', text: lostResponseNote(lost), synthetic: true }],
  };
  const nothingNew = end === messages.length;
  messages.splice(end - lost.length, lost.length, last, note);
  if (!nothingNew || lost.length < LOST_RESPONSES_LIMIT) return undefined;
  return { sessionID: info.sessionID, kind: 'lost', responses: lost.length, finish: info.finish,
    outputTokens: (Number(info.tokens?.output) || 0) + (Number(info.tokens?.reasoning) || 0), at: now };
}

/** A retry OpenCode makes because its provider failed the request: the
 * stream dropped, a 5xx, a 429, or a request left silent (SILENT). Not a
 * response the model finished with nothing in it (those are `lost`, above). */
const PROVIDER_FAILURE = /\b(?:5\d\d|429)\b|network connection lost|connection (?:reset|closed|lost|terminated)|provider_unavailable|overloaded|too many requests|rate.?limit|stream (?:error|ended|closed|terminated)|ECONNRESET|socket hang up|other side closed|\bterminated\b|SSE read timed out|headers timed out|ProviderResponseStreamError/i;

/** Two conversation sizes are the same when within this share of the larger. */
const SAME_CONTEXT = 0.1;
function sameContext(a, b) {
  return Number(a) > 0 && Number(b) > 0 && Math.abs(a - b) <= SAME_CONTEXT * Math.max(a, b);
}

/** A provider's error as people may read it: no keys, tokens or long opaque strings, at most 200 characters. */
function scrub(text) {
  return String(text ?? '')
    .replace(/\b(?:sk|pk|rk|ak)-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]')
    .replace(/(\b(?:(?:api[_-]?)?key|token|secret|password|authorization)["']?\s*[:=]\s*["']?)[^\s"',}&]+/gi, '$1[redacted]')
    .replace(/[A-Za-z0-9+/_=-]{40,}/g, '[redacted]')
    .replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** The tokens a finished step sent: the conversation's size when it was asked. */
function stepContext(tokens) {
  const size = (Number(tokens?.input) || 0) + (Number(tokens?.cache?.read) || 0);
  return size > 0 ? size : 0;
}

/** The conversation's size from the messages OpenCode is about to send: its newest finished step's. */
function messagesContext(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const info = messages[i]?.info;
    if (info?.role === 'assistant' && info.finish && stepContext(info.tokens)) return stepContext(info.tokens);
  }
  return 0;
}

function newTrace(sessionID) {
  return { sessionID, drops: 0, dropsSinceStep: 0, finished: 0, context: 0, error: '', at: 0 };
}

/** What the provider did to a session's requests in this process: updated by
 * one of OpenCode's bus events, returned when it changed, else undefined.
 * A finished step (`step-finish`) resets the drops since one and sets the
 * conversation's size; a provider failure's retry (`session.status`
 * `retry`) counts one drop, with its error. `traces` holds each session's. */
function providerTrace(traces, event, now = Date.now()) {
  const props = event?.properties ?? {};
  if (event?.type === 'message.part.updated' && props.part?.type === 'step-finish') {
    const part = props.part;
    const trace = traces.get(part.sessionID) ?? newTrace(part.sessionID);
    trace.steps ??= new Set();
    if (trace.steps.has(part.id)) return undefined;
    trace.steps.add(part.id);
    trace.finished++;
    trace.dropsSinceStep = 0;
    trace.context = stepContext(part.tokens) || trace.context;
    traces.set(part.sessionID, trace);
    return trace;
  }
  if (event?.type !== 'session.status' || !props.sessionID || props.status?.type !== 'retry') return undefined;
  const message = String(props.status.message ?? '');
  if (!PROVIDER_FAILURE.test(message)) return undefined;
  const trace = traces.get(props.sessionID) ?? newTrace(props.sessionID);
  trace.drops++;
  trace.dropsSinceStep++;
  trace.error = scrub(message);
  trace.at = now;
  traces.set(props.sessionID, trace);
  return trace;
}

/** The record that stops a session at its first provider failure since it
 * continued, at the size the provider already failed it, with nothing
 * finished since; else undefined. `stuck`: that size (KARMAX_OPENCODE_STUCK_CONTEXT). */
function stuckRecord(trace, stuck, now = Date.now()) {
  if (!trace?.dropsSinceStep || trace.finished || !sameContext(trace.context, Number(stuck))) return undefined;
  return { sessionID: trace.sessionID, kind: 'stuck', drops: trace.drops, context: trace.context, error: trace.error, at: now };
}

/** The trace as the adapter reads it (no step ids). */
function traceRecord(trace) {
  const { steps: _steps, ...record } = trace;
  return record;
}

/** Leave the adapter what it reads (a missing file only says less). */
function writeFile(file, record) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(record));
    fs.renameSync(`${file}.tmp`, file);
  } catch { /* the turn still ends; the adapter then says less */ }
}

/** Leave the adapter the record of why the turn stopped (a missing file only says less). */
function writeRecord(record) {
  const file = process.env.KARMAX_OPENCODE_STALL_FILE;
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(record));
  } catch { /* the turn still ends; the adapter then says less */ }
}

const plugin = async (input) => {
  const client = input?.client;
  const seen = new Map();
  const traces = new Map();
  const stuck = Number(process.env.KARMAX_OPENCODE_STUCK_CONTEXT) || 0;
  let stopped = false;
  return {
    event: async ({ event }) => {
      const trace = providerTrace(traces, event);
      if (trace) {
        writeFile(process.env.KARMAX_OPENCODE_PROVIDER_FILE, traceRecord(trace));
        const record = stopped ? undefined : stuckRecord(trace, stuck);
        if (record) {
          stopped = true;
          writeRecord(record);
          await client?.session?.abort({ path: { id: record.sessionID } }).catch(() => undefined);
          return;
        }
      }
      const record = stallRecord(seen, event);
      if (!record || stopped) return;
      writeRecord(record);
      await client?.session?.abort({ path: { id: record.sessionID } }).catch(() => undefined);
    },
    'experimental.chat.messages.transform': async (_input, output) => {
      if (!Array.isArray(output?.messages)) return;
      // The size of the conversation about to be sent, before any step of this process finished.
      const sessionID = output.messages.at(-1)?.info?.sessionID;
      if (sessionID) {
        const trace = traces.get(sessionID) ?? newTrace(sessionID);
        if (!trace.finished) trace.context = messagesContext(output.messages) || trace.context;
        traces.set(sessionID, trace);
      }
      const record = noteLostResponses(output.messages);
      if (!record) return;
      writeRecord(record);
      // Not awaited: this hook runs inside the session's loop, which the abort ends.
      void client?.session?.abort({ path: { id: record.sessionID } })?.catch?.(() => undefined);
    },
  };
};

plugin.stallRecord = stallRecord;
plugin.STALLED_ATTEMPTS = STALLED_ATTEMPTS;
plugin.noteLostResponses = noteLostResponses;
plugin.lostResponseNote = lostResponseNote;
plugin.LOST_RESPONSES_LIMIT = LOST_RESPONSES_LIMIT;
plugin.providerTrace = providerTrace;
plugin.stuckRecord = stuckRecord;
plugin.scrub = scrub;
plugin.sameContext = sameContext;
plugin.messagesContext = messagesContext;
export default plugin;
