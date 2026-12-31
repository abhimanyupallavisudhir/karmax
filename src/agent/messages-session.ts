import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { karmaxHome } from '../config/paths.js';
import type { Message } from '../domain/types.js';
import { briefed } from './history.js';
import { anthropicUserContent } from './images.js';
import { SessionCutError, missingPoint } from './session-cut.js';
import type { TurnInput } from './types.js';

/**
 * The conversation of a Claude agent on an API key (the Messages API loop,
 * `ClaudeAdapter.runMessagesApi`), kept between its turns as Claude Code keeps
 * its own: every message as it was sent, content blocks and all (`tool_use`,
 * `tool_result`, `thinking` with its signature). Without it each turn rebuilt
 * the conversation from the task's text, and an agent read its own earlier
 * "done" with no trace of having done anything (#1252: it redid its work and
 * paused again, turn after turn). Wiki features/messages-api-sessions.
 *
 * A session is one append-only JSONL file on the host,
 * `$KARMAX_HOME/agent-sessions/claude-messages/<id>.jsonl`, beside OpenCode's
 * exports (wiki planned/host-local-state: bulky, append-mostly histories
 * belong with the other native histories, not in the database). Records:
 *
 * - `{t:'session', v, id, from?}` first: its identity (and, for a fork, where it came from).
 * - `{t:'m', m:{role, content}, ctx?}` a message; `ctx` on a reply is the
 *   conversation's size in tokens once it was written (its request's input,
 *   cache included, plus its output).
 * - `{t:'prefix', h}` the replies after it were written under this system
 *   prompt and tool set (a hash of both).
 * - `{t:'strip'}` every thinking block before it was dropped (see below).
 * - `{t:'end', id}` a turn ended here: the point a fork at its reply cuts at.
 *
 * Thinking blocks. A signature binds its block to the conversation before it,
 * the top-level `system` and the set of tools: replayed after any of them
 * changed, the API refuses it ("bound to a different conversation", #1220).
 * The history itself is only ever appended to. tavya's system prompt is
 * rebuilt every turn and may differ, so a request whose system prompt or tools
 * differ from the last one's first drops every thinking block before it (the
 * API's own documented recovery: removing all of them keeps the rest valid),
 * and the API refusing a signature anyway does the same once. The text and
 * tool calls stay; only the reasoning of earlier rounds goes.
 *
 * Identity. A fork never shares the file: a whole-session fork copies it under
 * a new id, a fork at a message copies it up to that turn's end
 * (`cutMessagesSession`), so nothing said later reaches the fork.
 */

export const MESSAGES_SESSION_PREFIX = 'messages-';
const ID = /^messages-[0-9a-f]{32}$/;

/** A session of the Messages API loop (never a Claude Code session id). */
export function isMessagesSession(id: string | undefined): id is string {
  return !!id && ID.test(id);
}

export function newMessagesSessionId(): string {
  return `${MESSAGES_SESSION_PREFIX}${crypto.randomBytes(16).toString('hex')}`;
}

export function messagesSessionFile(id: string): string {
  if (!isMessagesSession(id)) throw new Error('invalid Messages API session id');
  return path.join(karmaxHome(), 'agent-sessions', 'claude-messages', `${id}.jsonl`);
}

export function messagesSessionExists(id: string | undefined): boolean {
  return isMessagesSession(id) && fs.existsSync(messagesSessionFile(id));
}

/** A session past this size (tokens) is not resumed whole: the next turn
 * starts a fresh session from the conversation's text and a digest of the
 * tool calls (`toolCallDigest`). The loop compacts nothing itself; this is
 * about where Claude Code compacts (≈155k of a 200k window), below the
 * smallest window a Claude model has, and bounds what every request of a turn
 * rereads. Long-running mode replaces a session earlier still (120k). */
export const MESSAGES_SESSION_MAX_TOKENS = 150_000;

type ApiMessage = { role: 'user' | 'assistant'; content: string | any[] };
type SessionRecord =
  | { t: 'session'; v: 1; id: string; from?: { session: string; through?: string } }
  | { t: 'm'; m: ApiMessage; ctx?: number }
  | { t: 'prefix'; h: string }
  | { t: 'strip' }
  | { t: 'end'; id: string };

const isThinking = (block: any) => block?.type === 'thinking' || block?.type === 'redacted_thinking';

const blocks = (content: string | any[]): any[] => (typeof content === 'string' ? (content ? [{ type: 'text', text: content }] : []) : content);

/** The conversation without its thinking blocks; a reply that only thought goes with them. */
function withoutThinking(messages: ApiMessage[]): ApiMessage[] {
  const out: ApiMessage[] = [];
  for (const message of messages) {
    const kept = Array.isArray(message.content) ? message.content.filter((block) => !isThinking(block)) : message.content;
    if (Array.isArray(kept) && !kept.length) continue;
    const previous = out.at(-1);
    // Two messages of one side, once the reply between them is gone, are one.
    if (previous?.role === message.role) out[out.length - 1] = { role: message.role, content: [...blocks(previous.content), ...blocks(kept)] };
    else out.push(kept === message.content ? message : { ...message, content: kept });
  }
  return out;
}

/** The hash a request's system prompt and tool set are bound by (tools as a
 * set: the API binds them sorted by name). */
export function requestPrefix(system: unknown, tools: ReadonlyArray<{ name: string }>): string {
  const sorted = [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return crypto.createHash('sha256').update(JSON.stringify([system, sorted])).digest('hex').slice(0, 32);
}

function readRecords(file: string): SessionRecord[] | undefined {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return undefined; }
  const records: SessionRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    // A torn last line (the host died mid-write) is what was never written.
    try { records.push(JSON.parse(line)); } catch { break; }
  }
  return records[0]?.t === 'session' ? records : undefined;
}

export class MessagesSession {
  /** The conversation exactly as the next request sends it. */
  readonly messages: ApiMessage[] = [];
  private prefix: string | undefined;
  /** The conversation's size at its newest reply (tokens), when known. */
  contextTokens: number | undefined;

  private constructor(readonly id: string, private readonly file: string) {}

  /** A session kept on this host, or undefined (never written, or not ours). */
  static open(id: string | undefined): MessagesSession | undefined {
    if (!isMessagesSession(id)) return undefined;
    const file = messagesSessionFile(id);
    const records = readRecords(file);
    if (!records || (records[0] as { id?: string }).id !== id) return undefined;
    const session = new MessagesSession(id, file);
    for (const record of records) session.apply(record);
    return session;
  }

  /** A new session, written with its first records at once (a retry of this
   * turn finds it by the id the turn reported). */
  static create(records: SessionRecord[] = [], from?: { session: string; through?: string }): MessagesSession {
    const id = newMessagesSessionId();
    const session = new MessagesSession(id, messagesSessionFile(id));
    const header: SessionRecord = { t: 'session', v: 1, id, ...(from ? { from } : {}) };
    fs.mkdirSync(path.dirname(session.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(session.file, [header, ...records].map((r) => `${JSON.stringify(r)}\n`).join(''), { mode: 0o600, flag: 'wx' });
    for (const record of records) session.apply(record);
    return session;
  }

  /** This session under a new identity: a copy, never the same file. */
  fork(): MessagesSession {
    const records = readRecords(this.file) ?? [];
    return MessagesSession.create(records.slice(1), { session: this.id });
  }

  private apply(record: SessionRecord): void {
    if (record.t === 'm') {
      const last = this.messages.at(-1);
      // Roles alternate: tavya's input after a turn that ended on its tool
      // results joins them (as the API would join them itself).
      if (last?.role === record.m.role)
        this.messages[this.messages.length - 1] = { role: last.role, content: [...blocks(last.content), ...blocks(record.m.content)] };
      else this.messages.push(record.m);
      if (record.ctx !== undefined) this.contextTokens = record.ctx;
    } else if (record.t === 'strip') {
      this.messages.splice(0, this.messages.length, ...withoutThinking(this.messages));
    } else if (record.t === 'prefix') this.prefix = record.h;
  }

  private write(record: SessionRecord): void {
    fs.appendFileSync(this.file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    this.apply(record);
  }

  /** Append a message (a reply with the conversation's size once written). */
  append(message: ApiMessage, contextTokens?: number): void {
    this.write({ t: 'm', m: message, ...(contextTokens !== undefined ? { ctx: contextTokens } : {}) });
  }


  /** Before a request under `prefix` (requestPrefix): if the system prompt or
   * tools changed since the last reply, drop every earlier thinking block. */
  bindTo(prefix: string): void {
    if (prefix === this.prefix) return;
    if (this.prefix !== undefined && this.hasThinking()) this.write({ t: 'strip' });
    this.write({ t: 'prefix', h: prefix });
  }

  hasThinking(): boolean {
    return this.messages.some((m) => Array.isArray(m.content) && m.content.some(isThinking));
  }

  /** The API refused a thinking block anyway: drop them all (once). */
  stripThinking(): void { this.write({ t: 'strip' }); }

  /** A reply whose tool calls never got results (the turn was interrupted
   * between them): say so, as their results, so the conversation is valid and
   * the agent knows they may or may not have run. */
  closeOpenToolCalls(): void {
    const last = this.messages.at(-1);
    if (last?.role !== 'assistant' || !Array.isArray(last.content)) return;
    const open = last.content.filter((block: any) => block?.type === 'tool_use');
    if (!open.length) return;
    this.write({ t: 'm', m: { role: 'user', content: open.map((use: any) => ({ type: 'tool_result', tool_use_id: use.id, is_error: true,
      content: 'The turn was interrupted before this call returned: it may or may not have run. Check before relying on it or repeating it.' })) } });
  }

  /** The turn ended: returns its point (what a fork at its reply cuts at). */
  endTurn(): string {
    const id = crypto.randomBytes(8).toString('hex');
    this.write({ t: 'end', id });
    return id;
  }
}

/** Where a session stands: its newest turn end. */
export function lastMessagesPoint(id: string): string | undefined {
  if (!isMessagesSession(id)) return undefined;
  const records = readRecords(messagesSessionFile(id)) ?? [];
  for (let i = records.length - 1; i >= 0; i--) if (records[i]!.t === 'end') return (records[i] as { id: string }).id;
  return undefined;
}

/** A copy of session `id` through the end of the turn `through` names, under
 * a new id the same on every retry for `seed` ("Fork from here"). Throws
 * SessionCutError when the session does not hold that point. */
export function cutMessagesSession(id: string, through: string, seed: string): string {
  const records = isMessagesSession(id) ? readRecords(messagesSessionFile(id)) : undefined;
  if (!records) throw new SessionCutError('its conversation is not kept on this host');
  const at = records.findIndex((record) => record.t === 'end' && record.id === through);
  if (at < 0) throw missingPoint(through);
  const next = `${MESSAGES_SESSION_PREFIX}${crypto.createHash('sha256').update(JSON.stringify(['messages-cut-v1', seed, id, through])).digest('hex').slice(0, 32)}`;
  const file = messagesSessionFile(next);
  if (!fs.existsSync(file)) {
    const header: SessionRecord = { t: 'session', v: 1, id: next, from: { session: id, through } };
    const content = [header, ...records.slice(1, at + 1)].map((r) => `${JSON.stringify(r)}\n`).join('');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(temporary, content, { mode: 0o600 });
    fs.renameSync(temporary, file);
  }
  return next;
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The tool calls of a conversation in a few lines, newest kept: what a fresh
 * session replaying only the text is told it did (`max` characters at most). */
export function toolCallDigest(messages: ReadonlyArray<ApiMessage>, max = 8_000): string | undefined {
  const failed = new Set<string>();
  for (const m of messages) if (m.role === 'user' && Array.isArray(m.content))
    for (const block of m.content) if (block?.type === 'tool_result' && block.is_error) failed.add(block.tool_use_id);
  const lines: string[] = [];
  for (const m of messages) if (m.role === 'assistant' && Array.isArray(m.content))
    for (const block of m.content) if (block?.type === 'tool_use') {
      const input = JSON.stringify(block.input ?? {});
      lines.push(`- ${block.name}(${clip(input === '{}' ? '' : input, 160)})${failed.has(block.id) ? ' ✗ failed' : ''}`);
    }
  if (!lines.length) return undefined;
  const kept: string[] = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0 && size + lines[i]!.length + 1 <= max; i--) { kept.unshift(lines[i]!); size += lines[i]!.length + 1; }
  const skipped = lines.length - kept.length;
  return `${skipped ? `(${skipped} earlier calls not shown)\n` : ''}${kept.join('\n')}`;
}

/** One of tavya's messages as the API takes it. */
function apiMessage(m: Message): ApiMessage {
  return m.role === 'agent' ? { role: 'assistant', content: m.text } : { role: 'user', content: anthropicUserContent(m) };
}

const visible = (messages: Message[]) => messages.filter((m) => m.role !== 'system');

/** A conversation's text and pictures only: its tool rounds and thinking gone. */
function textOnly(messages: ReadonlyArray<ApiMessage>): ApiMessage[] {
  const out: ApiMessage[] = [];
  for (const m of messages) {
    const kept = blocks(m.content).filter((block) => (block?.type === 'text' && block.text) || block?.type === 'image');
    if (!kept.length) continue;
    const previous = out.at(-1);
    if (previous?.role === m.role) previous.content = [...blocks(previous.content), ...kept];
    else out.push({ role: m.role, content: kept });
  }
  return out;
}

/**
 * The conversation a Messages API turn starts from, with what is new for it
 * appended (the session is written as it goes):
 * - its own session, resumed, then the messages it has not read
 *   (`deliveredMessages` on), as Claude Code resumes;
 * - a fork (`fork`): a copy of the session under a new id, then the fork's
 *   own messages;
 * - its session grown past MESSAGES_SESSION_MAX_TOKENS: a fresh session of
 *   that conversation's text, told in a digest which tool calls it made
 *   (not in long-running mode, whose own rules replace it earlier);
 * - no session, a long-running mode's fresh one (`briefing`), or one found
 *   nowhere (another host's, a Claude Code login's id): a fresh session of
 *   the task's conversation, as every turn was before (#1252).
 */
export function messagesConversation(input: Pick<TurnInput, 'session' | 'fork' | 'messages' | 'deliveredMessages' | 'briefing' | 'longRunning'>):
  { session: MessagesSession; renewed?: string } {
  const stored = MessagesSession.open(input.session);
  const delivered = Math.min(Math.max(input.deliveredMessages ?? 0, 0), input.messages.length);
  const add = (session: MessagesSession, messages: Message[]) => {
    for (const m of visible(messages)) session.append(apiMessage(m));
    // A turn always answers something: never end on the agent's own words (a prefill).
    if (session.messages.at(-1)?.role !== 'user')
      session.append({ role: 'user', content: session.messages.length ? 'Continue.' : 'Begin the task described in the instructions.' });
    return session;
  };
  if (stored && input.fork) {
    const fork = stored.fork();
    fork.closeOpenToolCalls();
    // A fork handed only the newest part of its own conversation reads its briefing first.
    return { session: add(fork, input.briefing !== undefined ? briefed(input) : input.messages) };
  }
  // Long-running mode replaces a session itself, at 120k and after an upkeep
  // step in it (wiki features/long-running): that step must read the session
  // it is asked about, not a text copy, so the bound below is the mode's.
  if (stored && !input.longRunning && (stored.contextTokens ?? 0) > MESSAGES_SESSION_MAX_TOKENS) {
    const digest = toolCallDigest(stored.messages);
    const fresh = MessagesSession.create(textOnly(stored.messages).map((m) => ({ t: 'm', m }) as SessionRecord), { session: stored.id });
    const thousands = Math.round(MESSAGES_SESSION_MAX_TOKENS / 1000);
    if (digest) fresh.append({ role: 'user', content: `(Your session grew past ${thousands}k tokens, so a fresh one continues from its text. `
      + `The tool calls you made in it, oldest first, are below; their results are not repeated, so check anything you rely on.\n${digest})` });
    return { session: add(fresh, input.messages.slice(delivered)),
      renewed: `The last session held about ${Math.round((stored.contextTokens ?? 0) / 1000)}k tokens (more than ${thousands}k): `
        + 'this one starts from its text, with a list of the tool calls it made.' };
  }
  if (stored) {
    stored.closeOpenToolCalls();
    return { session: add(stored, input.messages.slice(delivered)) };
  }
  return { session: add(MessagesSession.create(), !input.session && input.briefing !== undefined ? briefed(input) : input.messages) };
}

/** The API refused a thinking block of the conversation (#1220's 400). */
export function refusedThinking(body: string): boolean {
  return /signature/i.test(body) && /thinking/i.test(body);
}
