import { createHash } from 'node:crypto';
import type { Message, TaskView } from '../domain/types.js';

// The console's task page reads the newest messages of a conversation, and
// earlier ones only as the reader asks for them (wiki ops/performance-history,
// "Task page with a long conversation"). A month-long task (pramana#137: 940
// messages) made every open and every refresh carry 2.3 MB, the Do transcript
// twice, and made the page redraw every message on every event.

/** The most messages one read returns. */
export const CONVERSATION_WINDOW_MAX = 1000;
/** The most a `chars` budget may name (the console asks for far less). */
export const CONVERSATION_CHARS_MAX = 10_000_000;

type Transcript = { role: string; label: string; messages: Message[] };
type Conversation = { messages?: Message[]; transcripts?: Transcript[] };

export interface ConversationWindow {
  /** Changes whenever a message of the window changes or one is added. */
  revision: string;
  /** Per transcript (`do` is `messages`): the index of the first message read, and how many there are. */
  roles: Record<string, { from: number; total: number }>;
  /** The caller's `known` revision is still current: `messages` and `transcripts` are left out. */
  unchanged?: true;
}

export type WindowedConversation<T extends Conversation> = Omit<T, 'messages' | 'transcripts'> & {
  messages?: Message[];
  /** The Do transcript is `messages` itself, so it says so instead of repeating them. */
  transcripts?: ({ role: string; label: string } & ({ messages: Message[] } | { sameAsMessages: true }))[];
  conversationWindow: ConversationWindow;
};

/** How much of a message a `chars` budget counts: what the page draws of it. */
const messageChars = (message: Message) => (message.text?.length ?? 0) + ((message.images?.length ?? 0) + (message.files?.length ?? 0)) * 200;
/** Where the messages before `end` (from `from` at most) start once they fit in `chars`: at least one. */
function fitChars(all: Message[], from: number, end: number, chars: number): number {
  let used = 0, start = end;
  while (start > from && (start === end || used + messageChars(all[start - 1]!) <= chars)) used += messageChars(all[--start]!);
  return start;
}

/** `view` with only the newest `size` messages of each transcript. `known`: the
 * revision the caller holds; when it is current the messages are left out.
 * `chars`: fewer still, as many of the newest as fit in that many characters
 * of text, and at least one, so a conversation of long messages draws its
 * latest at once and reads the rest as the reader scrolls up (pramana#335: 54
 * messages of 200 KB, all read and drawn before any of them showed). */
export function windowedConversation<T extends Conversation>(view: T, size: number, known?: string, chars?: number): WindowedConversation<T> {
  const { messages = [], transcripts, ...rest } = view;
  const roles: ConversationWindow['roles'] = {};
  const tail = (role: string, all: Message[]) => {
    const newest = Math.max(0, all.length - size);
    const from = chars ? fitChars(all, newest, all.length, chars) : newest;
    roles[role] = { from, total: all.length };
    return all.slice(from);
  };
  const windowMessages = tail('do', messages);
  // In every workflow the Do transcript is `messages` (TaskView.transcripts).
  const windowTranscripts = transcripts?.map(({ role, label, messages: own }) => role === 'do'
    ? { role, label, sameAsMessages: true as const }
    : { role, label, messages: tail(role, own) });
  const revision = createHash('sha256')
    .update(JSON.stringify([size, chars ?? 0, roles, windowMessages, windowTranscripts]))
    .digest('base64url').slice(0, 22);
  if (known === revision) return { ...rest, conversationWindow: { revision, unchanged: true, roles } };
  return { ...rest, messages: windowMessages, ...(windowTranscripts ? { transcripts: windowTranscripts } : {}),
    conversationWindow: { revision, roles } };
}

type Readable = Pick<TaskView, 'messages' | 'transcripts'>;
const transcript = (view: Readable, role: string): Message[] =>
  role === 'do' ? view.messages ?? [] : view.transcripts?.find((t) => t.role === role)?.messages ?? [];

/** The `limit` messages of `role`'s transcript before index `before`; with
 * `chars`, only as many of them as fit in that many characters (at least one). */
export function conversationSlice(view: Readable, role: string, before: number, limit: number, chars?: number)
  : { role: string; from: number; total: number; messages: Message[] } {
  const all = transcript(view, role);
  const end = Math.max(0, Math.min(before, all.length));
  const from = chars ? fitChars(all, Math.max(0, end - limit), end, chars) : Math.max(0, end - limit);
  return { role, from, total: all.length, messages: all.slice(from, end) };
}

/** The `limit` messages of `role`'s transcript from index `after` on: a gap the
 * page left, filled downward. */
export function conversationAfter(view: Readable, role: string, after: number, limit: number)
  : { role: string; from: number; total: number; messages: Message[] } {
  const all = transcript(view, role);
  const from = Math.max(0, Math.min(after, all.length));
  return { role, from, total: all.length, messages: all.slice(from, from + limit) };
}

/** Message `messageId` of `role`'s transcript with up to `limit` before and
 * after it (`index` is where it is): a page jumping to a message far back reads
 * this, never what lies between it and what the page holds (wiki
 * features/bookmarks). Undefined when the transcript has no such message. */
export function conversationAround(view: Readable, role: string, messageId: string, limit: number)
  : { role: string; from: number; total: number; index: number; messages: Message[] } | undefined {
  const all = transcript(view, role);
  const index = all.findIndex((message) => message.id === messageId);
  if (index < 0) return undefined;
  const from = Math.max(0, index - limit);
  return { role, from, total: all.length, index, messages: all.slice(from, index + limit + 1) };
}

/** A `messages`/`limit` query value: 0 when absent, null when it is not a
 * whole number from 1 to CONVERSATION_WINDOW_MAX. */
export function conversationWindowSize(raw: string | null): number | null {
  if (raw === null || raw === '') return 0;
  const size = Number(raw);
  return Number.isSafeInteger(size) && size >= 1 && size <= CONVERSATION_WINDOW_MAX ? size : null;
}

/** A `chars` query value: 0 when absent, null when it is not a whole number
 * from 1 to CONVERSATION_CHARS_MAX. */
export function conversationWindowChars(raw: string | null): number | null {
  if (raw === null || raw === '') return 0;
  const chars = Number(raw);
  return Number.isSafeInteger(chars) && chars >= 1 && chars <= CONVERSATION_CHARS_MAX ? chars : null;
}
