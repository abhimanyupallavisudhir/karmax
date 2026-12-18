// Whom a person's message in a task's conversation is for (wiki
// features/collaboration-model § One conversation). One file for the console,
// whose message box addresses and sends it, and the server
// (src/domain/recipients.ts imports it), which reads the same recipients from
// a message's text: the two cannot disagree. A plain script that sets
// `globalThis.TavyaRecipients`, without dependencies, as web/task-title.js:
// the console loads it from its shell and needs no build step.
(function (root) {
  const MAIN = 'agent:do';

  /**
   * The task's agents named in `text` as `@<label>`, in text order:
   * [{ selector, index, token }]. `agents` are the task's agents as
   * [{ key, label }] ("Agent 0", "Agent 1", "Responder"…); the main agent
   * also answers to `@Agent`, its name when it worked alone. A mention starts
   * the text or follows a space or an opening bracket, and ends where its
   * label does (not inside a longer word or number: `@Agent 10` is not
   * `@Agent 1`). Letter case does not matter.
   */
  function agentMentions(text, agents) {
    const names = [];
    for (const agent of agents || []) if (agent?.key && agent.label) names.push({ selector: `agent:${agent.key}`, name: agent.label });
    if ((agents || []).some((agent) => agent?.key === 'do')) names.push({ selector: MAIN, name: 'Agent', main: true });
    names.sort((a, b) => b.name.length - a.name.length);
    const source = String(text ?? '');
    const lower = source.toLowerCase();
    const out = [];
    for (let at = lower.indexOf('@'); at >= 0; at = lower.indexOf('@', at + 1)) {
      if (at > 0 && !/[\s([{]/.test(source[at - 1])) continue;
      for (const { selector, name, main } of names) {
        const end = at + 1 + name.length;
        if (lower.slice(at + 1, end) !== name.toLowerCase()) continue;
        const rest = source.slice(end);
        if (/^[\p{L}\p{N}_]/u.test(rest)) continue;
        // "@Agent 7" names Agent 7, even one this task does not have: never the main agent.
        if (main && /^[ \t]+\d/.test(rest)) continue;
        out.push({ selector, index: at, token: source.slice(at, end) });
        break;
      }
    }
    return out;
  }

  /**
   * The recipients of a composed message: `mentions` are [{ selector, index }]
   * where each stands in the text. Text before the first mention is spoken to
   * `defaultRecipient`, which then goes first; a message that starts with a
   * mention reaches only those mentioned, in order.
   */
  function composeRecipients(text, mentions, defaultRecipient = MAIN) {
    const ordered = [...(mentions || [])].sort((a, b) => a.index - b.index);
    const source = String(text ?? '');
    const first = ordered.length ? ordered[0].index : source.length;
    const out = [];
    if (!ordered.length || source.slice(0, first).trim()) out.push(defaultRecipient);
    for (const mention of ordered) if (!out.includes(mention.selector)) out.push(mention.selector);
    return out;
  }

  /**
   * The agents a message's text addresses by itself: when it starts with an
   * agent's mention, everyone it mentions, in order (composeRecipients);
   * otherwise undefined, and whoever sends it decides (the message box's
   * recipient chip). Such a leading mention always wins over the chip.
   */
  function textRecipients(text, agents) {
    const source = String(text ?? '');
    const mentions = agentMentions(source, agents);
    if (!mentions.length || source.slice(0, mentions[0].index).trim()) return undefined;
    return composeRecipients(source, mentions);
  }

  /**
   * Who a person is in conversation with now, by whichever happened last —
   * - an agent spoke to them (a helper answering or asking them; the main
   *   agent's own words, which name nobody, are for the task's people; a group
   *   such as @maintainers may include them): that agent, `spoke: true`;
   * - they spoke to an agent: the first agent their message addressed (a
   *   message with no recipients was for the main agent), `spoke: false`.
   * Else the main agent. `me` is their selector (`user:<id>`); a message with
   * no author is a person's own (as before authors were recorded) unless
   * `platform(m)` says it is tavya's notice (a pull request landed…), which
   * changes nobody's conversation. Other people's words change it neither.
   */
  function conversationPartner(messages, me, platform = () => false) {
    const list = messages || [];
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (!m) continue;
      if (m.role === 'user' && (m.author ? m.author === me : !platform(m))) {
        if (!m.to) return { selector: MAIN, spoke: false };
        const agent = m.to.find((selector) => typeof selector === 'string' && selector.startsWith('agent:'));
        if (agent) return { selector: agent, spoke: false };
        continue; // only people: keep looking
      }
      if (m.role !== 'agent') continue;
      const author = m.author || 'do';
      const toMe = m.to ? m.to.some((selector) => selector === me || String(selector).startsWith('@')) : author === 'do';
      if (toMe) return { selector: `agent:${author}`, spoke: true };
    }
    return { selector: MAIN, spoke: false };
  }

  /** Whom a person's unaddressed words go to: the agent they are in conversation with (conversationPartner). */
  function defaultRecipient(messages, me, platform) {
    return conversationPartner(messages, me, platform).selector;
  }

  root.TavyaRecipients = { MAIN, agentMentions, composeRecipients, textRecipients, conversationPartner, defaultRecipient };
})(typeof globalThis !== 'undefined' ? globalThis : this);
