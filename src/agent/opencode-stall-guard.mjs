/**
 * tavya's OpenCode plugin: a model request the provider never answers ends the
 * turn after one retry, instead of after OpenCode's five (task #1243).
 *
 * OpenCode 1.18 aborts a request whose provider sends nothing at all, neither
 * headers nor a byte of the stream, for its `headerTimeout` or `chunkTimeout`
 * (tavya sets both: acp.ts openCodeTimeouts), and retries it up to five times.
 * A keep-alive or a thinking delta is a byte, so a request that is thinking,
 * however long, never times out. Five retries of a silent provider kept a turn
 * waiting half an hour before it failed with OpenCode's own words for it.
 *
 * Here the second timeout in a row (the request and its one retry) stops the
 * session's request, and the plugin leaves a record at
 * KARMAX_OPENCODE_STALL_FILE for the adapter, which ends the turn with a plain
 * message (acp.ts `modelRequestStalled`). Any other answer between two
 * timeouts starts the count again. Dependency-free: it runs from the world's
 * injection directory in a sandbox, as the attachments plugin does. Its only
 * export is the plugin (OpenCode may load every export of a plugin module as
 * one); the rule it applies hangs off it, for tests.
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

const plugin = async (input) => {
  const client = input?.client;
  const seen = new Map();
  return {
    event: async ({ event }) => {
      const record = stallRecord(seen, event);
      if (!record) return;
      const file = process.env.KARMAX_OPENCODE_STALL_FILE;
      if (file) {
        try {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, JSON.stringify(record));
        } catch { /* the turn still ends; the adapter then says less */ }
      }
      await client?.session?.abort({ path: { id: record.sessionID } }).catch(() => undefined);
    },
  };
};

plugin.stallRecord = stallRecord;
plugin.STALLED_ATTEMPTS = STALLED_ATTEMPTS;
export default plugin;
