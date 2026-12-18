// Whom a person's message is for: one set of rules (web/recipients.js) for the
// console's message box and the server (so-arena#6: the box sent a follow-up
// to Agent 0 right after its writer had addressed Agent 1).
import { describe, expect, it } from 'vitest';
import { agentMentions, composeRecipients, conversationPartner, defaultRecipient, textRecipients } from '../src/domain/recipients.js';
import type { Message } from '../src/domain/types.js';

const agents = [{ key: 'do', label: 'Agent 0' }, { key: 'agent-1', label: 'Agent 1' }, { key: 'agent-10', label: 'Agent 10' },
  { key: 'responder', label: 'Responder' }];
const me = 'user:ann';
const said = (m: Partial<Message> & Pick<Message, 'role'>): Message => ({ id: 'x', ts: 0, text: '', ...m });

describe('recipients', () => {
  it('finds agents mentioned by their names', () => {
    expect(agentMentions('@Agent 1 do it; (@agent 10) and @Agent 0 too', agents).map((m) => [m.selector, m.index, m.token]))
      .toEqual([['agent:agent-1', 0, '@Agent 1'], ['agent:agent-10', 17, '@agent 10'], ['agent:do', 32, '@Agent 0']]);
    // The main agent by its old name; never a number it does not have, a longer word or a mid-word @.
    expect(agentMentions('@Agent see this', agents).map((m) => m.selector)).toEqual(['agent:do']);
    expect(agentMentions('@Agent 7 and @Agents and a@Agent 1 and @Agent 1x', agents)).toEqual([]);
    expect(agentMentions('@Responder?', agents).map((m) => m.selector)).toEqual(['agent:responder']);
  });

  it('a text that starts with an agent mention addresses those it mentions', () => {
    expect(textRecipients('@Agent 1 take over', agents)).toEqual(['agent:agent-1']);
    expect(textRecipients('  @Agent 1 and @Agent 0, compare', agents)).toEqual(['agent:agent-1', 'agent:do']);
    expect(textRecipients('Agent 1 should do this, @Agent 1', agents)).toBeUndefined();
    expect(textRecipients('plain words', agents)).toBeUndefined();
  });

  it('composes recipients around a default', () => {
    expect(composeRecipients('Fix it. @Reviewer check', [{ selector: 'agent:confirm', index: 8 }])).toEqual(['agent:do', 'agent:confirm']);
    expect(composeRecipients('  @Agent 3 look', [{ selector: 'agent:agent-3', index: 2 }])).toEqual(['agent:agent-3']);
    expect(composeRecipients('plain follow-up', [], 'agent:agent-1')).toEqual(['agent:agent-1']);
  });

  it('the default is whoever you are in conversation with: the last agent you addressed or that spoke to you', () => {
    // You addressed Agent 1 (so-arena#6): your next words go to Agent 1 too, not back to the main agent.
    const toAgent1 = said({ role: 'user', author: me, to: ['agent:agent-1'] });
    expect(defaultRecipient([said({ role: 'user', author: me }), said({ role: 'agent' }), toAgent1], me)).toBe('agent:agent-1');
    // …while it works, other agents talk among themselves, and another person speaks.
    expect(defaultRecipient([toAgent1, said({ role: 'agent', author: 'agent-1', to: ['agent:do'] }), said({ role: 'system', to: ['agent:agent-1'] }),
      said({ role: 'user', author: 'user:bob', to: ['agent:do'] })], me)).toBe('agent:agent-1');
    // An agent speaking to you since takes over; the main agent's own words are for the task's people.
    expect(defaultRecipient([toAgent1, said({ role: 'agent', author: 'agent-2', to: [me] })], me)).toBe('agent:agent-2');
    expect(defaultRecipient([toAgent1, said({ role: 'agent', author: 'agent-2', to: ['@maintainers'] })], me)).toBe('agent:agent-2');
    expect(defaultRecipient([toAgent1, said({ role: 'agent' })], me)).toBe('agent:do');
    // You addressed the main agent (or nobody, before recipients existed); only people: keep looking.
    expect(defaultRecipient([toAgent1, said({ role: 'user', author: me, to: ['agent:do', 'agent:agent-1'] })], me)).toBe('agent:do');
    expect(defaultRecipient([toAgent1, said({ role: 'user', author: me })], me)).toBe('agent:do');
    expect(defaultRecipient([toAgent1, said({ role: 'user', author: me, to: ['user:bob'] })], me)).toBe('agent:agent-1');
    // tavya's notices (no author) change nobody's conversation, when the caller can tell them.
    expect(defaultRecipient([toAgent1, said({ role: 'user', id: 'prn-4' })], me, (m) => !(m as Message).author && (m as Message).id === 'prn-4'))
      .toBe('agent:agent-1');
    expect(defaultRecipient([], me)).toBe('agent:do');
  });
});

describe('conversation partner', () => {
  it('says whether the agent spoke to you last, or you to it', () => {
    const toAgent1 = said({ role: 'user', author: me, to: ['agent:agent-1'] });
    expect(conversationPartner([toAgent1], me)).toEqual({ selector: 'agent:agent-1', spoke: false });
    expect(conversationPartner([toAgent1, said({ role: 'agent', author: 'agent-1', to: [me] })], me)).toEqual({ selector: 'agent:agent-1', spoke: true });
    expect(conversationPartner([], me)).toEqual({ selector: 'agent:do', spoke: false });
  });
});
