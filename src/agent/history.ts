import { ImageRef, Message } from '../domain/types.js';
import type { TurnInput } from './types.js';

/**
 * The messages an adapter should actually deliver to the provider this turn.
 *
 * A stateful provider session (Claude Agent SDK, Codex thread/response) already
 * holds the whole prior conversation server-side. So when we RESUME one, the only
 * thing new to say is the messages added since it last advanced — NOT the entire
 * transcript. The two historical bugs this guards against:
 *   • Re-sending everything (the old Claude Agent-SDK path) wastes tokens every
 *     turn and folds the agent's OWN past replies back in as if they were fresh
 *     user input — a follow-up became "here is the whole conversation again".
 *   • Sending only the single latest message (the old Codex path) silently DROPS
 *     any others queued since the last turn — e.g. a human follow-up plus a
 *     drained sub-task event both arriving before the agent's next turn.
 *
 * `deliveredMessages` is how many leading `messages` the resumed session already
 * contains (the workflow sets it to the count sent on prior turns); everything
 * after that boundary is the delta to send now.
 *
 * On a FRESH session — or a fork, which branches from a *different* session's
 * history — we send the full transcript so the new session is seeded with the
 * entire conversation. Stateless paths (the Anthropic Messages API) must likewise
 * rebuild the full history every call and so do NOT use this helper.
 */
export function messagesToDeliver(input: TurnInput): Message[] {
  const resuming = !!input.session && !input.fork;
  // A fresh session of a long-running task: its memory, then what is new.
  if (!resuming && input.briefing !== undefined) return briefed(input);
  if (!resuming) return input.messages;
  const delivered = Math.min(Math.max(input.deliveredMessages ?? 0, 0), input.messages.length);
  return input.messages.slice(delivered);
}

/**
 * Serialize delivered messages into ONE prompt string, for provider inputs that
 * only accept a single user string (the Claude Agent SDK's `prompt`, `codex exec`).
 *
 * Agent turns are attributed with an `assistant:` label so that when a full
 * transcript is replayed — a fork, or a resume whose provider session couldn't be
 * reattached (login switch) — the agent's OWN prior replies are not folded back in
 * as if the human had typed them. A bare `messages.map(m => m.text).join()` loses
 * the role and produces exactly that bug (an assistant's answer masquerading as a
 * user instruction). On the common single-follow-up delta there's no agent message,
 * so the output is byte-for-byte the user's text — unchanged.
 */
export function conversationToPromptText(messages: Message[]): string {
  return messages.map((m) => (m.role === 'agent' ? `assistant: ${m.text}` : m.text)).join('\n\n');
}

/** A fresh long-running session's transcript: its briefing as the first
 *  message, then the messages the old session never held. The workflow's
 *  `delivered` indices still count `input.messages`, which is unchanged. */
export function briefed(input: Pick<TurnInput, 'messages' | 'deliveredMessages' | 'briefing'>): Message[] {
  const delivered = Math.min(Math.max(input.deliveredMessages ?? 0, 0), input.messages.length);
  return [{ id: 'briefing', role: 'user', text: input.briefing ?? '', ts: Date.now() }, ...input.messages.slice(delivered)];
}

/**
 * The delivered messages as the pieces of ONE prompt, in order: a run of text
 * (as {@link conversationToPromptText} writes it), then the images of the
 * message that ends the run. Each image stays right after its own message, so
 * a fresh session's replay (a login change, an overflow, a lost sandbox) shows
 * an earlier message's pictures where they were sent, never gathered after the
 * newest message as if it carried them (ceo #2, 2026-12: four old screenshots
 * arrived on every message once its turns began starting fresh sessions).
 * Joining the texts with a blank line gives conversationToPromptText's text
 * (framed: `empty` stands in for no text at all, `before` goes ahead of it).
 */
export function promptSegments(messages: Message[], frame: { before?: string; empty?: string } = {}): { text: string; images: ImageRef[] }[] {
  const segments: { text: string; images: ImageRef[] }[] = [];
  let text: string[] = [];
  for (const m of messages) {
    text.push(m.role === 'agent' ? `assistant: ${m.text}` : m.text);
    if (m.role !== 'system' && m.images?.length) {
      segments.push({ text: text.join('\n\n'), images: [...m.images] });
      text = [];
    }
  }
  if (text.length || !segments.length) segments.push({ text: text.join('\n\n'), images: [] });
  // `empty`: the text when the messages have none; `before`: what goes ahead of it.
  const first = segments[0]!;
  if (frame.empty !== undefined && !segments.some((s) => s.text)) first.text = frame.empty;
  if (frame.before) first.text = first.text ? `${frame.before}\n\n${first.text}` : frame.before;
  return segments;
}
