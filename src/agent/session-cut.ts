import crypto from 'node:crypto';

/**
 * "Fork from here": an agent's native session as it was at the end of one of
 * its turns. The cut is made in a COPY, under a new id: the source is never
 * touched, and what came later never reaches the fork's computer, where its
 * agent could read it. The harness then forks the copy natively, as it forks a
 * whole session. (The harnesses' own cuts, Claude Code's `resumeSessionAt` and
 * Codex's `lastTurnId`, only hide the rest from the model.)
 *
 * A session is cut at turn ends only. `through` names a record the harness
 * wrote: with `exact`, the last one of the turn (`lastSessionPoint`, recorded
 * when the turn ended); without, anything the turn said, such as the message a
 * reply came from (`Message.sourceActivity`), which is extended to the turn's
 * end. That is how turns from before points were recorded are found. It stops
 * early rather than late: never past the next prompt.
 *
 * Codex is cut where its rollouts are already rewritten under a new identity:
 * `prepareCodexHistory`'s `through` (codex-history.ts).
 */
export class SessionCutError extends Error {
  constructor(message: string) { super(`Cannot cut the session: ${message}`); }
}

const missing = (point: string) => new SessionCutError(`it does not hold ${point}`);

/** The newest place `content` (or, for JSONL, its tail) could be cut at. */
export function lastSessionPoint(provider: string, content: Buffer): string | undefined {
  if (provider === 'opencode') {
    try { return JSON.parse(content.toString('utf8')).messages?.at(-1)?.info?.id; } catch { return undefined; }
  }
  if (provider !== 'claude' && provider !== 'codex') return undefined;
  for (let end = content.length; end > 0;) {
    const start = content.lastIndexOf(10, end - 1) + 1;
    const record = parse(content.subarray(start, end));
    const point = provider === 'claude'
      ? record?.uuid && !record.isSidechain ? record.uuid : undefined
      : codexTurnOf(record);
    if (typeof point === 'string') return point;
    end = start - 1;
  }
  return undefined;
}

function parse(line: Buffer): any {
  if (!line.length) return undefined;
  try { return JSON.parse(line.toString('utf8')); } catch { return undefined; }
}

export function codexTurnOf(record: any): string | undefined {
  return record?.type === 'event_msg' || record?.type === 'turn_context' ? record.payload?.turn_id : undefined;
}

/** How many of a rollout's records (after its metadata) a cut keeps: through
 * the end of the turn `through` names, by its id or by one of its items'. */
export function codexRecordsThrough(records: any[], through: string): number {
  const starts = (record: any) => record?.type === 'event_msg' && record.payload?.type === 'task_started';
  const at = records.findIndex((record) => codexTurnOf(record) === through
    || (record?.type === 'response_item' && record.payload?.id === through));
  if (at < 0) throw missing(through);
  for (let i = at; i < records.length; i++) {
    if (i > at && starts(records[i])) return i; // killed before it could say it ended
    if (records[i]?.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(records[i].payload?.type)) return i + 1;
  }
  return records.length;
}

/** Claude Code queues a prompt (`queue-operation`) before writing its entry. */
function startsClaudePrompt(record: any): boolean {
  if (record?.type === 'queue-operation') return record.operation === 'enqueue';
  if (record?.type !== 'user' || record.isSidechain) return false;
  const content = record.message?.content;
  return !Array.isArray(content) || !content.some((block: any) => block?.type === 'tool_result');
}

export function cutClaudeSession(content: Buffer,
  opts: { session: string; next: string; through: string; exact?: boolean }): Buffer {
  const lines = content.toString('utf8').split('\n').filter((line) => line.trim())
    .map((line) => ({ line, record: parse(Buffer.from(line)) }));
  let last = lines.findIndex(({ record }) => record?.uuid === opts.through);
  if (last < 0) throw missing(opts.through);
  if (!opts.exact) for (let i = last + 1; i < lines.length && !startsClaudePrompt(lines[i]!.record); i++)
    if (lines[i]!.record?.uuid && !lines[i]!.record.isSidechain) last = i;
  return Buffer.from(lines.slice(0, last + 1).map(({ line, record }) =>
    record?.sessionId === opts.session ? JSON.stringify({ ...record, sessionId: opts.next }) : line).join('\n') + '\n');
}

/** A new id, the same on every retry, for a session cut for `seed`. */
export function cutSessionId(...seed: string[]): string {
  const hex = crypto.createHash('sha256').update(JSON.stringify(['session-cut-v1', ...seed])).digest('hex').slice(0, 32).split('');
  hex[12] = '4';
  hex[16] = '8';
  const id = hex.join('');
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}

/** An `opencode export`, cut. OpenCode's ids are keys across its whole
 * database and `opencode import` skips one it already holds, so every id is
 * new; each keeps its leading type and time (`msg_` and 12 hex digits), which
 * is what puts records in order, and only its random tail changes. */
export function cutOpenCodeSession(content: Buffer,
  opts: { through: string; exact?: boolean; seed: string }): { session: string; content: Buffer } {
  let parsed: any;
  try { parsed = JSON.parse(content.toString('utf8')); } catch { throw new SessionCutError('its export is not readable'); }
  const all: any[] = Array.isArray(parsed?.messages) ? parsed.messages : [];
  let last = all.findIndex((message) => message.info?.id === opts.through);
  if (last < 0 || typeof parsed.info?.id !== 'string') throw missing(opts.through);
  if (!opts.exact) while (last + 1 < all.length && all[last + 1].info?.role !== 'user') last++;
  const messages = all.slice(0, last + 1);
  const until = Number(all[last + 1]?.info?.time?.created ?? Infinity);
  // Session state that describes its end, not the kept part.
  const { revert: _revert, share: _share, summary: _summary, ...info } = parsed.info;
  const ids = new Map<string, string>();
  const renew = (id: unknown) => {
    if (typeof id !== 'string') return;
    const order = id.match(/^[a-z]+_[0-9a-f]{12}/)?.[0] ?? id;
    ids.set(id, order + crypto.createHash('sha256').update(JSON.stringify([opts.seed, opts.through, id])).digest('hex').slice(0, 14));
  };
  renew(info.id);
  for (const message of messages) {
    renew(message.info.id);
    for (const part of message.parts ?? []) {
      renew(part.id);
      // Output OpenCode pruned from the model's view later was still in it then.
      if (Number(part.state?.time?.compacted) >= until) delete part.state.time.compacted;
    }
  }
  const replace = (value: any): any => typeof value === 'string' ? ids.get(value) ?? value
    : Array.isArray(value) ? value.map(replace)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, replace(inner)]))
        : value;
  const out = replace({ ...parsed, info, messages });
  return { session: out.info.id, content: Buffer.from(JSON.stringify(out)) };
}
