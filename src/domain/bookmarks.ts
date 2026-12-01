/**
 * Bookmarks (wiki features/bookmarks): messages of a task's conversation that
 * someone pinned, for everyone who can read the task — like a chat app's
 * pins. Each is listed under Artifacts in the project's Files and can be
 * stepped through in the conversation (↑/↓, `b`/`B`).
 *
 * A bookmark names its message by the transcript it is in (`role`, `do` for a
 * shared conversation) and the message's id, which the workflow never
 * renumbers: a reply is spliced in before late follow-ups (so a message's
 * index may move by a few), never re-keyed, and folding or windowing steps
 * never touches transcript messages. It keeps a copy of what the message said
 * when it was pinned, so Files can show it without reading the task's whole
 * conversation, and so it outlives anything a later compaction does.
 *
 * Pure: rows live in the `task_bookmarks` table, outside any workflow (no
 * signal, no replay), so they work on running, parked and finished tasks.
 */

import type { Message } from './types.js';
import { messageOrigin } from './task-asks.js';

/** The largest copy a bookmark keeps of its message; longer ones are cut (and say so). */
export const BOOKMARK_TEXT_MAX = 200_000;
/** How long the excerpt Files shows is, at most. */
export const BOOKMARK_EXCERPT_MAX = 160;
/** At most this many per task: a list to step through, not a second transcript. */
export const BOOKMARKS_PER_TASK_MAX = 500;

export interface BookmarkRow {
  taskId: string;
  /** The transcript it is in: `do` (also a shared conversation's), or another agent's. */
  role: string;
  messageId: string;
  /** The message's own role. */
  messageRole: Message['role'];
  /** Who wrote it, as messages name speakers: `user:<id>`, `agent:<key>`, `tavya`. */
  author?: string;
  authorLabel: string;
  /** When the message was written (its `ts`; 0 when it never had a real one). */
  messageTs: number;
  /** What it said when it was pinned. */
  text: string;
  /** Who pinned it: `user:<id>`, `agent` (the task's own agent) or `task:<id>`. */
  createdBy: string;
  createdAt: number;
}

/** A bookmark as the API answers it. */
export interface BookmarkView {
  messageId: string;
  role: string;
  messageRole: Message['role'];
  author?: string;
  authorLabel: string;
  /** When the message was written. */
  at: number;
  excerpt: string;
  /** The message in full (omitted where only the excerpt is needed). */
  text?: string;
  createdBy: string;
  createdByLabel?: string;
  createdAt: number;
  /** Its place in its transcript now: the console loads up to it, and steps through them in this order. */
  index?: number;
  /** The caller pinned it. */
  mine?: true;
  /** Where the console shows it: the task's address at the message (API answers; the task view leaves it out). */
  path?: string;
}

/** The message `messageId` of `role`'s transcript in a view, and where it is. */
export function findBookmarkedMessage(view: { messages?: Message[]; transcripts?: { role: string; messages: Message[] }[] } | undefined,
  role: string, messageId: string): { message: Message; index: number } | undefined {
  const messages = transcriptOf(view, role);
  const index = messages.findIndex((message) => message.id === messageId);
  return index < 0 ? undefined : { message: messages[index]!, index };
}

/** `role`'s transcript (`do` is `messages`, as in every workflow). */
export function transcriptOf(view: { messages?: Message[]; transcripts?: { role: string; messages: Message[] }[] } | undefined, role: string): Message[] {
  if (!view) return [];
  if (role === 'do') return view.messages ?? view.transcripts?.find((t) => t.role === 'do')?.messages ?? [];
  return view.transcripts?.find((t) => t.role === role)?.messages ?? [];
}

/** Who wrote `message`, as a bookmark records it (web/app.js messageSpeaker reads the same). */
export function bookmarkAuthor(message: Message): { author?: string; origin: 'agent' | 'platform' | 'person' } {
  const origin = messageOrigin(message);
  if (origin === 'agent') return { author: `agent:${message.author || 'do'}`, origin };
  if (origin === 'platform') return { author: 'tavya', origin };
  return { ...(message.author ? { author: message.author } : {}), origin };
}

/** A line of what a message says: its markdown flattened, cut at a word near `max`. */
export function bookmarkExcerpt(text: string, max = BOOKMARK_EXCERPT_MAX): string {
  const flat = String(text ?? '')
    .replace(/```form[\s\S]*?```/g, ' ')
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+)/gm, '')
    .replace(/(\*\*|__|`|~~)/g, '')
    .replace(/(^|\W)[*_](\S)/g, '$1$2').replace(/(\S)[*_](?=\W|$)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.–—-]+$/, '')}…`;
}

/** Half of a surrogate pair standing alone: no character, and not UTF-8. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * `value` as every database stores it alike: PostgreSQL's `text` refuses
 * U+0000 (the insert fails) and half of a surrogate pair (as UTF-8 it is
 * U+FFFD), while SQLite keeps both; each becomes U+FFFD.
 */
export function storableText(value: string): string {
  return String(value ?? '').replace(/\u0000/g, '\uFFFD').replace(LONE_SURROGATE, '\uFFFD');
}

/** The copy a bookmark keeps of a message's text: storable, and cut between characters past {@link BOOKMARK_TEXT_MAX}. */
export function bookmarkText(text: string): string {
  const value = storableText(text);
  if (value.length <= BOOKMARK_TEXT_MAX) return value;
  const end = /[\uD800-\uDBFF]/.test(value[BOOKMARK_TEXT_MAX - 1]!) ? BOOKMARK_TEXT_MAX - 1 : BOOKMARK_TEXT_MAX;
  return `${value.slice(0, end)}\n\n…`;
}

/** Conversation order, as the console draws it: by when each message was
 *  written (a reply spliced in before a late follow-up still shows after it),
 *  then by its place in the transcript. */
export function sortBookmarks<T extends { index?: number; at: number; messageId: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => a.at - b.at || (a.index ?? Infinity) - (b.index ?? Infinity) || a.messageId.localeCompare(b.messageId));
}

/** A message id as a route carries it: no empty or outsized ones. */
export function validMessageId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f]/.test(value);
}

/** A transcript name: `do` or another agent's key. */
export function validRole(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value);
}

/** A task already keeps {@link BOOKMARKS_PER_TASK_MAX} bookmarks. */
export class BookmarkLimitError extends Error {
  /** As the platform's ConflictError: the gateway answers 409. */
  code = 'conflict';
  status = 409;
  constructor(readonly max: number) { super(`A task keeps at most ${max} bookmarks: remove one first.`); this.name = 'BookmarkLimitError'; }
}
