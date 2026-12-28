// One conversation with several agents (software-dev ≥1.27): the thread shows
// each speaker, every agent's work items, and the composer's recipients.
// Run: node web/shared-conversation.test.cjs
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
require('./recipients.js'); // globalThis.TavyaRecipients, as the shell loads it

function extractFn(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0;
  const open = src.indexOf('{', start);
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}

global.esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
global.renderMessageImages = () => '';
global.messageShowTabHtml = () => ''; // Show tab: web/show-tab.browser.test.cjs
global.renderMessageFiles = () => '';
global.messageEvidenceHtml = () => '';
global.markdownEnabled = () => false;
global.mathjaxEnabled = () => false;
global.renderMessageBody = (t) => global.esc(t);
global.renderAgentMessageBody = (t) => global.esc(t);
global.messageCopyButton = () => '';
global.messageForkButton = () => '';
global.explainMessageAffordance = () => '';
global.conversationTimeHtml = () => '';
global.resourceReviewPlaceholder = () => '';
global.principalLabel = (p) => ({ 'user-2': 'Bea' }[p.userId] || p.userId);
global.S = {
  user: { id: 'user-1' },
  teams: [{ slug: 'qa', name: 'QA' }],
  meta: {},
  taskEvents: [
    { seq: 1, ts: 1710000001000, type: 'agent.activity', payload: { role: 'do', participant: 'do', turnId: 't1', id: 'cmd', kind: 'command', phase: 'completed', title: 'npm test' } },
    { seq: 2, ts: 1710000002000, type: 'agent.activity', payload: { role: 'responder', participant: 'responder', turnId: 't2', id: 'look', kind: 'command', phase: 'completed', title: 'cat README.md' } },
    { seq: 3, ts: 1710000003000, type: 'agent.activity', payload: { role: 'confirm', participant: 'confirm', turnId: 't3', id: 'diff', kind: 'command', phase: 'completed', title: 'git diff' } },
  ],
};
global.ICON = { stop: '<svg></svg>' };
for (const fn of ['defaultRecipientFor', 'conversationPartnerOf', 'mentionableAgents', 'typedAgentMentions', 'leadsWithAgentMention', 'boxMentions', 'followupNewAgents', 'typedMentions', 'mentionPeople', 'sharedConversation', 'hasCalledAgents', 'participantLabelOf', 'messageOrigin', 'messageSpeaker', 'recipientLabel', 'recipientsHtml', 'composeRecipients',
  'wikiMarkdownCodeRanges', 'wikiRefMatches', 'withWikiRefLinks', 'nextAgentKeyFor', 'locateMentions', 'taskTranscripts', 'conversationTextKey', 'unreadTurns', 'stepTurn', 'stepKey', 'conversationEntries', 'setupStep', 'setupEnded', 'setupGroupEntries', 'setupRunState', 'setupRestore', 'setupCause', 'setupOutput', 'setupWhatHtml', 'setupPhaseText', 'setupOwnsError', 'setupGroupHtml', 'setupFixesHtml', 'entryMessageId', 'bookmarkOf', 'bookmarkedBy', 'bookmarkMark', 'withRolePrompt', 'taskRecord', 'formEntryKey', 'formContext', 'messageLinkWriter', 'waitDismissHtml', 'todoDismissTip', 'statusBackLink', 'parseStatusQuote', 'statusSectionLabel', 'statusQuoteHtml', 'formAnswerRef', 'formAnswerRefHtml', 'spokenText', 'askDecision', 'renderConversationEntry',
  'activeAgentsHtml', 'waitingText', 'needsYou', 'waitingLabel', 'accountWaitReason', 'stoppableAgent', 'stopAgentButton', 'heldOnly', 'conversationPresence', 'liveSetup', 'liveSetupText', 'setupPhaseText',
  'concurrentAgents', 'workingAgents', 'addressedAgent', 'landingTip', 'landingMark', 'biggerComputerFix', 'fixesHtml', 'composerStopHtml', 'composerStopTarget', 'followupMentions',
  'conversationAgents', 'composerRecipient', 'followupHint']) eval(extractFn(fn));

const view = {
  taskId: 'task-1',
  participants: [
    { key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 2 },
    { key: 'responder', label: 'Responder', role: 'responder', state: 'idle', messages: 1 },
    { key: 'confirm', label: 'Reviewer', role: 'confirm', state: 'running', messages: 0 },
  ],
  messages: [
    { id: 'm0', role: 'user', text: 'Build X', ts: 1710000000000 },
    { id: 'm1', role: 'agent', text: 'Should X use Y?', ts: 1 },
    { id: 'm2', role: 'agent', author: 'responder', to: ['agent:do'], text: 'Yes, Y.', ts: 2 },
    { id: 'm3', role: 'user', author: 'user:user-2', to: ['agent:confirm', 'user:user-1'], text: '@Reviewer also check Z', ts: 1710000002500 },
  ],
  transcripts: [{ role: 'do', label: 'Do agent', messages: [] }, { role: 'responder', label: 'Responder agent', messages: [] }],
};
S.view = view;

// One conversation, not a transcript per role.
const transcripts = taskTranscripts(view);
assert.deepStrictEqual(transcripts.map((t) => t.role), ['do']);
assert.strictEqual(transcripts[0].shared, true);

// Every agent's work items are in the thread, each tagged with its speaker.
const entries = conversationEntries(transcripts[0]);
const activities = entries.filter((e) => e.type === 'activity');
assert.deepStrictEqual(activities.map((e) => [e.activity.title, e.speaker]), [['npm test', 'do'], ['cat README.md', 'responder'], ['git diff', 'confirm']]);

const html = entries.map((entry) => renderConversationEntry(entry, view)).join('\n');
assert.match(html, /<span class="role">Responder<\/span>/);
assert.match(html, /<span class="role">Bea<\/span><span class="msg-to" title="Addressed to">→ Reviewer, user-1<\/span>/);
assert.match(html, /<span class="role">You<\/span>/, 'the creator\'s own message is "You"');
assert.match(html, /class="activity-speaker">Reviewer<\/span><span class="activity-title">git diff/);
assert.doesNotMatch(html, /class="activity-speaker">Agent</, 'the main agent\'s work needs no tag');
assert.match(html, /class="msg agent other-agent"/);
// A plain follow-up to the main agent shows no recipients.
assert.strictEqual(recipientsHtml({ role: 'user', to: ['agent:do'] }, view), '');

// Composer recipients follow the mention order; text first also reaches the agent.
assert.deepStrictEqual(composeRecipients('Fix it, @Reviewer check', [{ selector: 'agent:confirm', index: 8 }]), ['agent:do', 'agent:confirm']);
assert.deepStrictEqual(composeRecipients('@Reviewer then @Bea', [{ selector: 'user:user-2', index: 15 }, { selector: 'agent:confirm', index: 0 }]),
  ['agent:confirm', 'user:user-2']);
assert.deepStrictEqual(composeRecipients('just text', []), ['agent:do']);
// A picked mention counts where it still stands, whole: a deleted @Agent is not
// found inside @Agent 1.
assert.deepStrictEqual(locateMentions('@Agent 1 check', [{ token: '@Agent', selector: 'agent:do' }, { token: '@Agent 1', selector: 'agent:agent-1' }]),
  [{ token: '@Agent 1', selector: 'agent:agent-1', index: 0 }]);
assert.deepStrictEqual(locateMentions('@Agent 1 and @Agent', [{ token: '@Agent', selector: 'agent:do' }, { token: '@Agent 1', selector: 'agent:agent-1' }])
  .map((m) => [m.selector, m.index]), [['agent:agent-1', 0], ['agent:do', 13]]);
assert.strictEqual(nextAgentKeyFor(['do', 'responder', 'confirm']), 'agent-3');
assert.strictEqual(participantLabelOf('agent-3', view), 'Agent 3');

// Historical tasks keep their per-role transcripts.
const legacy = { taskId: 't', messages: [], transcripts: [{ role: 'do', label: 'Do agent', messages: [] }, { role: 'confirm', label: 'Confirm agent', messages: [] }] };
assert.deepStrictEqual(taskTranscripts(legacy).map((t) => t.role), ['do', 'confirm']);

// Unaddressed text replies to the helper that asked you, until you speak to another agent.
const asked = { participants: view.participants, messages: [
  { id: 'q', role: 'agent', author: 'agent-3', to: ['user:user-1'], text: 'Which region?', ts: 1 }] };
assert.strictEqual(defaultRecipientFor(asked), 'agent:agent-3');
asked.messages.push({ id: 'r', role: 'user', author: 'user:user-1', text: 'EU', ts: 2 });
assert.strictEqual(defaultRecipientFor(asked), 'agent:do');
assert.deepStrictEqual(composeRecipients('EU', [], 'agent:agent-3'), ['agent:agent-3']);
// Words you addressed to it keep you talking to it: your next ones go there too (so-arena#6).
assert.strictEqual(defaultRecipientFor({ messages: [...asked.messages, { id: 'r1', role: 'user', author: 'user:user-1', to: ['agent:agent-3'], text: 'EU', ts: 2 }] }), 'agent:agent-3');
// Another person speaking changes nothing for you.
assert.strictEqual(defaultRecipientFor({ messages: [...asked.messages, { id: 'r1', role: 'user', author: 'user:user-1', to: ['agent:agent-3'], text: 'EU', ts: 2 },
  { id: 'r2', role: 'user', author: 'user:user-2', to: ['agent:do'], text: 'Bea here', ts: 3 }] }), 'agent:agent-3');
// A helper asking whoever created the task (escalate_to_human's default) or a
// group asks you too.
asked.messages.push({ id: 'q2', role: 'agent', author: 'agent-3', to: ['@creator'], text: 'Which zone?', ts: 3 });
assert.strictEqual(defaultRecipientFor(asked), 'agent:agent-3');
// The main agent speaking to you after it takes the reply back.
asked.messages.push({ id: 'm', role: 'agent', text: 'Done; ready for review.', ts: 4 });
assert.strictEqual(defaultRecipientFor(asked), 'agent:do');
// A helper's answer to another agent is not for you.
asked.messages.push({ id: 'h', role: 'agent', author: 'agent-3', to: ['agent:do'], text: 'Looks fine.', ts: 5 });
assert.strictEqual(defaultRecipientFor(asked), 'agent:do');
// Nor is a helper asking someone else.
asked.messages.push({ id: 'b', role: 'agent', author: 'agent-3', to: ['user:user-2'], text: 'Bea, which zone?', ts: 6 });
assert.strictEqual(defaultRecipientFor(asked), 'agent:do');

// The message box names whom unaddressed text goes to, by the thread's name,
// once the conversation has more than one agent; with one, "the agent".
{
  const shared = { shared: true, role: 'do' };
  const main = { key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 1 };
  const helper = { key: 'agent-1', label: 'Agent 1', role: 'agent', state: 'idle', messages: 1 };
  const placeholder = (participants, messages) => composerRecipient({ participants, messages }, shared);
  // One agent: today's words, also with a Responder and Reviewer the route lists but that never ran.
  assert.strictEqual(placeholder([main], [{ id: 'a', role: 'agent', text: 'Hi', ts: 1 }]), 'Message the agent');
  assert.strictEqual(placeholder([main, { key: 'responder', label: 'Responder', state: 'idle', messages: 0 },
    { key: 'confirm', label: 'Reviewer', state: 'idle', messages: 0 }], []), 'Message the agent');
  // Two agents, default the main agent: its name, "Agent 0" beside Agent 1.
  assert.strictEqual(placeholder([main, helper], [{ id: 'u', role: 'user', author: 'user:user-1', text: 'Go', ts: 1 }]), 'Message Agent 0');
  // An agent called in but not yet spoken (queued, working) is in the conversation too.
  assert.strictEqual(placeholder([main, { ...helper, messages: 0, state: 'queued' }], []), 'Message Agent 0');
  assert.strictEqual(placeholder([main, { ...helper, messages: 0, state: 'running' }], []), 'Message Agent 0');
  // A helper asked you: reply to it; once you answer, you are still talking to it (so-arena#6).
  const msgs = [{ id: 'q', role: 'agent', author: 'agent-1', to: ['user:user-1'], text: 'Which region?', ts: 1 }];
  assert.strictEqual(placeholder([main, helper], msgs), 'Reply to Agent 1');
  msgs.push({ id: 'r', role: 'user', author: 'user:user-1', to: ['agent:agent-1'], text: 'EU', ts: 2 });
  assert.strictEqual(placeholder([main, helper], msgs), 'Message Agent 1');
  // Asked through a group (@creator) too; the main agent speaking takes it back.
  msgs.push({ id: 'q2', role: 'agent', author: 'agent-1', to: ['@creator'], text: 'Which zone?', ts: 3 });
  assert.strictEqual(placeholder([main, helper], msgs), 'Reply to Agent 1');
  msgs.push({ id: 'm', role: 'agent', text: 'Done.', ts: 4 });
  assert.strictEqual(placeholder([main, helper], msgs), 'Message Agent 0');
  // A helper talking to another agent, or asking someone else, does not change it.
  msgs.push({ id: 'h', role: 'agent', author: 'agent-1', to: ['agent:do'], text: 'Looks fine.', ts: 5 },
    { id: 'b', role: 'agent', author: 'agent-1', to: ['user:user-2'], text: 'Bea, which zone?', ts: 6 });
  assert.strictEqual(placeholder([main, helper], msgs), 'Message Agent 0');
  // A Responder that asked you is replied to by its name.
  assert.strictEqual(placeholder([main, { key: 'responder', label: 'Responder', state: 'idle', messages: 1 }],
    [{ id: 'q', role: 'agent', author: 'responder', to: ['user:user-1'], text: 'Which?', ts: 1 }]), 'Reply to Responder');
  // A historical per-role transcript keeps its own wording.
  assert.strictEqual(composerRecipient({}, { role: 'do', label: 'Do agent' }), 'Message the agent');
  assert.strictEqual(composerRecipient({}, { role: 'confirm', label: 'Confirm agent' }), 'Message Confirm agent');
  // How to address someone else is a tooltip, not visible text.
  assert.strictEqual(followupHint(shared), '@ to message someone else · [[ to add a Memory page');
  assert.strictEqual(followupHint({ role: 'do' }), '[[ to add a Memory page');
}

// Stop (like Ctrl+C): every agent that is not idle shows, with its Stop, over the
// conversation; the composer's Stop stops the one working now, else the one stuck waiting.
const busy = { taskId: 't', participants: [
  { key: 'do', label: 'Agent', state: 'waiting' },
  { key: 'agent-1', label: 'Agent 1', state: 'waiting' },
  { key: 'agent-2', label: 'Agent 2', state: 'queued' },
  { key: 'confirm', label: 'Reviewer', state: 'idle' }], waitingFor: { kind: 'account' }, messages: [] };
const list = activeAgentsHtml(busy);
assert.deepStrictEqual([...list.matchAll(/data-stop-agent="([^"]+)" title="([^"]+)"/g)].map((m) => [m[1], m[2]]),
  [['do', 'Stop Agent 0'], ['agent-1', 'Stop Agent 1'], ['agent-2', 'Stop Agent 2']]);
assert.strictEqual(stoppableAgent(busy).key, 'agent-1', 'the innermost waiting agent');
assert.deepStrictEqual(conversationPresence(busy, { shared: true, role: 'do' }), { label: 'Agent 1 · Waiting for a model login', tone: 'waiting' });
busy.participants[2].state = 'running';
assert.strictEqual(stoppableAgent(busy).key, 'agent-2');
assert.strictEqual(stoppableAgent({ participants: [{ key: 'do', state: 'idle' }, { key: 'agent-1', state: 'queued' }] }), undefined);
assert.ok(!list.includes('Reviewer'), 'an idle agent is not listed');
// pramana#231: "@Agent 1 > …" (a mention right before a Markdown quote) goes to
// Agent 1 alone; while the Agent works on an earlier message, the saved view
// (software-dev-called-agent-shown-v1) lists Agent 1 queued, and the page says so.
{
  const text = '@Agent 1 > The BenjaminIndology additions encoded "JUB 4.6.1: Bhagīratha ↔ Dhṛtarāṣṭra" as one Vedic meeting. JUB 4.6.1 actually puts Bhagīratha Aikṣvāka with Baka Dālbhya. Dhṛtarāṣṭra only enters through another text, KS 10.6, where Vaka Dālbhya disputes with him.\n\nInteresting! So this *is* a Vedic placement of Bhagīratha right? Why doesn\'t Bhagiratha appear in the explorer?';
  const picked = [{ token: '@Agent', selector: 'agent:do' }, { token: '@Agent 1', selector: 'agent:agent-1' }];
  assert.deepStrictEqual(composeRecipients(text, locateMentions(text, picked)), ['agent:agent-1']);
  const waiting = { taskId: 't', messages: [], participants: [
    { key: 'do', label: 'Agent', state: 'running' }, { key: 'agent-1', label: 'Agent 1', state: 'queued' }] };
  const chip = activeAgentsHtml(waiting);
  assert.match(chip, /class="conversation-presence ck-agent queued" title="Called — runs when the current turn ends">\s*<span class="presence-dot"><\/span>Agent 1/, chip);
  // What the page showed before: the saved view still said idle, and nothing named Agent 1.
  assert.ok(!activeAgentsHtml({ ...waiting, participants: [waiting.participants[0], { ...waiting.participants[1], state: 'idle' }] }).includes('Agent 1'));
}
assert.strictEqual(activeAgentsHtml({ participants: [{ key: 'do', label: 'Agent', state: 'running' }] }), '', 'a lone agent’s state is the header’s');

// Agents waiting on their own pause (software-dev-participant-waits-v1): each
// says what it waits on; the composer's Stop prefers one waiting in the task's turn.
global.waitDeadline = () => '2:05 PM';
global.agentParticipantLabel = (key) => (/^agent-(\d+)$/.exec(key) ? `Agent ${key.slice(6)}` : key === 'confirm' ? 'Reviewer' : 'Agent');
const paused = { taskId: 't', messages: [], waitingFor: { kind: 'job', summary: 'build', until: 1 }, participants: [
  { key: 'do', label: 'Agent', state: 'waiting' },
  { key: 'agent-1', label: 'Agent 1', state: 'waiting', waitingFor: { kind: 'job', summary: 'fit', until: 1, jobs: ['job-1'], participant: 'agent-1' } },
  { key: 'agent-2', label: 'Agent 2', state: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'], participant: 'agent-2' } }] };
const chips = activeAgentsHtml(paused);
assert.ok(chips.includes('<span class="presence-wait">Waiting for fit until 2:05 PM</span>'), chips);
assert.ok(chips.includes('<span class="presence-wait">Needs you: an answer</span>'), chips);
assert.ok(!/Agent 1 · /.test(chips), 'its chip already names it');
assert.strictEqual(stoppableAgent(paused).key, 'do', 'the one waiting in the task\'s turn');
assert.deepStrictEqual(conversationPresence({ ...paused, participants: paused.participants.slice(1) }, { shared: true, role: 'do' }),
  { label: 'Agent 2 · Needs you: an answer', tone: 'waiting' });
// Nobody waiting or working: no presence from the shared branch, and no throw.
global.liveRoleFor = () => 'do';
assert.strictEqual(conversationPresence({ participants: [{ key: 'do', label: 'Agent', state: 'idle' }] }, { shared: true, role: 'do' }).tone, 'idle');
// The task waits on another agent's own wait (a main turn ended while it waits): whose it is.
assert.strictEqual(waitingText({ kind: 'job', summary: 'fit', until: 1, participant: 'agent-1' }), 'Agent 1 · Waiting for fit until 2:05 PM');

console.log('shared-conversation: ok');
