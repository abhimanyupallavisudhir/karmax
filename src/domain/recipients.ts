/**
 * Whom a person's message in a task's conversation is for (wiki
 * features/collaboration-model § One conversation). The rules live in
 * web/recipients.js, which the console's message box runs too, so the server
 * and the browser read the same recipients from the same text.
 */
import '../../web/recipients.js'; // sets globalThis.TavyaRecipients, as in the console
import type { Message } from './types.js';

/** An agent of the task as people name it: its key and its label ("Agent 1"). */
export interface NamedAgent { key: string; label: string }
/** A mention of an agent where it stands in a text. */
export interface AgentMention { selector: string; index: number; token: string }
interface Recipients {
  MAIN: string;
  agentMentions(text: string, agents: readonly NamedAgent[]): AgentMention[];
  composeRecipients(text: string, mentions: ReadonlyArray<{ selector: string; index: number }>, defaultRecipient?: string): string[];
  textRecipients(text: string, agents: readonly NamedAgent[]): string[] | undefined;
  defaultRecipient(messages: ReadonlyArray<Pick<Message, 'role' | 'author' | 'to'>>, me: string | undefined,
    platform?: (m: Pick<Message, 'role' | 'author' | 'to'>) => boolean): string;
  conversationPartner(messages: ReadonlyArray<Pick<Message, 'role' | 'author' | 'to'>>, me: string | undefined,
    platform?: (m: Pick<Message, 'role' | 'author' | 'to'>) => boolean): { selector: string; spoke: boolean };
}
const shared = (globalThis as unknown as { TavyaRecipients: Recipients }).TavyaRecipients;

/** Every `@<label>` of the task's agents in `text`, in order (the main agent also answers to `@Agent`). */
export const agentMentions = (text: string, agents: readonly NamedAgent[]): AgentMention[] => shared.agentMentions(text, agents);
/** The recipients of a composed message: text before the first mention goes to `defaultRecipient` too. */
export const composeRecipients = (text: string, mentions: ReadonlyArray<{ selector: string; index: number }>,
  defaultRecipient?: string): string[] => shared.composeRecipients(text, mentions, defaultRecipient);
/** The agents a text addresses by itself: those it mentions when it starts with an agent's mention, else undefined. */
export const textRecipients = (text: string, agents: readonly NamedAgent[]): string[] | undefined => shared.textRecipients(text, agents);
/** Whom a person's unaddressed words go to: the agent they are in conversation with now, else the main agent. */
export const defaultRecipient = (messages: ReadonlyArray<Pick<Message, 'role' | 'author' | 'to'>>, me: string | undefined,
  platform?: (m: Pick<Message, 'role' | 'author' | 'to'>) => boolean): string => shared.defaultRecipient(messages, me, platform);
/** Who a person is in conversation with now, and whether that agent spoke to them last (`spoke`) or they to it. */
export const conversationPartner = (messages: ReadonlyArray<Pick<Message, 'role' | 'author' | 'to'>>, me: string | undefined,
  platform?: (m: Pick<Message, 'role' | 'author' | 'to'>) => boolean): { selector: string; spoke: boolean } =>
  shared.conversationPartner(messages, me, platform);
