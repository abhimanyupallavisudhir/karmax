// Concurrent agents in the console (wiki planned/concurrent-agents § 6): one
// live bubble per running turn, each with its own Stop; the agents' chips
// (working, waiting for memory or a slot, work ready to land, a conflict);
// the composer's Stop following whom the box addresses; and a view without
// `participants[].turn` exactly as before.
// Run: node web/concurrent-agents.test.cjs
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
global.ICON = { stop: '<svg class="stop"></svg>' };
global.taskUrl = (id, _ref, tab) => `/t/${id}/${tab}`;
global.waitingText = (w) => `Waiting for ${w.kind}`;
global.startingText = () => 'Starting agent';
global.humanAudienceOptions = () => []; // nobody to mention by hand here
global.S = { user: { id: 'user-1' }, liveOutput: {}, taskEvents: [] };
// The message renderer, as a marker: a bubble's text goes through it (pramana#231).
global.renderAgentMessageBody = (text) => `<p>${esc(text)}</p>`;
global.markdownEnabled = () => true;
global.mathjaxEnabled = () => false;
global.messageCopyButton = (text) => (text ? `<button class="msg-copy" data-copy-msg="${esc(text)}"></button>` : '');
for (const fn of ['liveOutputFor', 'liveOutputsFor', 'liveTextOf', 'turnStartSeq', 'liveSpeaker', 'supersedesLiveOutput', 'liveBubbleRole', 'liveBubblesHtml', 'liveBubbleInner', 'liveTextHtml', 'paintLiveText', 'typesetLiveMath',
  'sharedConversation', 'hasCalledAgents', 'participantLabelOf', 'stopAgentButton', 'activeAgentsHtml', 'landingTip', 'landingMark', 'biggerComputerFix', 'fixesHtml',
  'concurrentAgents', 'workingAgents', 'stoppableAgent', 'addressedAgent', 'composerStopTarget', 'composeRecipients', 'locateMentions', 'defaultRecipientFor', 'conversationPartnerOf', 'mentionableAgents', 'typedAgentMentions', 'leadsWithAgentMention', 'boxMentions', 'followupNewAgents', 'typedMentions', 'mentionPeople',
  'followupMentions', 'followupNewAgents', 'conversationAgents', 'recipientLabel', 'recipientChip', 'chippedText', 'composerStopHtml', 'heldOnly', 'conversationPresence', 'setupStep', 'setupEnded', 'setupCause', 'setupPhaseText', 'liveSetup', 'liveSetupText', 'wireStopAgents', 'updateLiveBubble', 'patchLifecycleView']) eval(extractFn(fn));

// ── Before the flag: one bubble, exactly as it always was ────────────────────
const single = { taskId: 't', status: 'active', agentTurn: { turnId: 'turn-a', role: 'do', state: 'running' } };
S.liveOutput = { do: { text: 'Fixing the loop', turnId: 'turn-a', seq: 5, role: 'do' } };
assert.deepStrictEqual(liveOutputsFor(single, 'do'), [liveOutputFor(single, 'do')]);
assert.strictEqual(liveBubblesHtml(single, liveOutputsFor(single, 'do')),
  '<div class="msg agent " id="live-bubble"><div class="msg-meta"><span class="role">agent · live</span><span class="msg-meta-gap"></span><button class="msg-copy" data-copy-msg="Fixing the loop"></button></div><div class="msg-text live-text md"><p>Fixing the loop</p></div></div>', 'one bubble, drawn as the message it becomes, with copy');
assert.strictEqual(liveBubblesHtml(single, []),
  '<div class="msg agent hidden" id="live-bubble"></div>', 'the hidden placeholder');
// A shared conversation whose agents have no turns of their own (flag off): the same one bubble, named.
const sharedOff = { ...single, participants: [{ key: 'do', label: 'Agent', state: 'running' }, { key: 'agent-1', label: 'Agent 1', state: 'idle' }] };
assert.strictEqual(liveBubblesHtml(sharedOff, liveOutputsFor(sharedOff, 'do')),
  '<div class="msg agent " id="live-bubble"><div class="msg-meta"><span class="role">Agent 0 · live</span><span class="msg-meta-gap"></span><button class="msg-copy" data-copy-msg="Fixing the loop"></button></div><div class="msg-text live-text md"><p>Fixing the loop</p></div></div>');
assert.ok(!concurrentAgents(sharedOff));
assert.strictEqual(stoppableAgent(sharedOff).key, 'do', 'the composer stops the working agent, as before');

// ── Two turns at once: two bubbles, in the order they started ────────────────
const both = { taskId: 't', status: 'active', messages: [], agentTurn: { turnId: 'turn-a', role: 'do', state: 'running' }, participants: [
  { key: 'do', label: 'Agent', role: 'do', state: 'running', turn: { turnId: 'turn-a', state: 'running' } },
  { key: 'agent-1', label: 'Agent 1', role: 'do', state: 'running', turn: { turnId: 'turn-b', state: 'running' } },
  { key: 'agent-2', label: 'Agent 2', role: 'do', state: 'idle' }] };
S.liveOutput = {
  do: { text: 'Updating the render loop', turnId: 'turn-a', seq: 20, role: 'do', participant: 'do' },
  'agent-1': { text: 'parser.ts: switching to a stream reader', turnId: 'turn-b', seq: 21, role: 'do', participant: 'agent-1' },
  // Agent 2's last words, from a turn that ended: never live again.
  'agent-2': { text: 'Done with the docs', turnId: 'turn-old', seq: 9, role: 'do', participant: 'agent-2' },
};
// Agent 1's turn started first.
S.taskEvents = [
  { seq: 3, type: 'agent.activity', payload: { participant: 'agent-1', turnId: 'turn-b', kind: 'command', phase: 'completed' } },
  { seq: 4, type: 'agent.activity', payload: { participant: 'do', turnId: 'turn-a', kind: 'command', phase: 'completed' } },
];
const lives = liveOutputsFor(both, 'do');
assert.deepStrictEqual(lives.map((l) => [l.speaker, l.turnId]), [['agent-1', 'turn-b'], ['do', 'turn-a']], 'one per running turn, in start order');
const html = liveBubblesHtml(both, lives);
assert.deepStrictEqual([...html.matchAll(/data-live-turn="([^"]+)"><div class="msg-meta"><span class="role">([^<]+)<\/span><span class="msg-meta-gap"><\/span><button[^>]*data-stop-agent="([^"]+)"/g)].map((m) => m.slice(1)),
  [['turn-b', 'Agent 1 · live', 'agent-1'], ['turn-a', 'Agent 0 · live', 'do']], 'each labelled, each with its own Stop');
assert.ok(html.includes('parser.ts: switching to a stream reader') && html.includes('Updating the render loop'));
assert.ok(!html.includes('Done with the docs'), 'a turn that ended shows no live text');
assert.ok(!html.includes('id="live-bubble"'));
// The main agent's turn ends: Agent 1's bubble alone stays, even though the task waits on people.
const mainEnded = { ...both, status: 'waiting', agentTurn: undefined, participants: [{ ...both.participants[0], state: 'idle', turn: undefined }, both.participants[1], both.participants[2]] };
assert.deepStrictEqual(liveOutputsFor(mainEnded, 'do').map((l) => l.speaker), ['agent-1']);
// Its message completed: no longer live.
S.taskEvents.push({ seq: 30, type: 'agent.activity', payload: { participant: 'agent-1', turnId: 'turn-b', kind: 'message', phase: 'completed' } });
assert.deepStrictEqual(liveOutputsFor(both, 'do').map((l) => l.speaker), ['do']);
S.taskEvents.pop();
// A finished task streams nothing.
assert.deepStrictEqual(liveOutputsFor({ ...both, status: 'done' }, 'do'), []);

// ── The stream patches each bubble; a turn starting or ending redraws ────────
let rendered = 0;
global.scheduleTaskPageRender = () => { rendered++; };
global.captureConversationScroll = () => null;
global.restoreConversationScroll = () => {};
global.paintConversationEnd = () => {};
// Drawn bubbles: their role, text and copy button, patched in place (each keeps its Stop's listener).
const bubble = (turnId, label) => { const text = { innerHTML: '' }, role = { textContent: label }, copy = { dataset: {} };
  return { dataset: { liveTurn: turnId }, querySelector: (sel) => ({ '.live-text': text, '.role': role, '.msg-copy': copy })[sel], text, copy }; };
let bubbles = [bubble('turn-b', 'Agent 1 · live'), bubble('turn-a', 'Agent 0 · live')];
const thread = { dataset: { role: 'do' }, querySelectorAll: (sel) => (sel === '.live-bubble[data-live-turn]' ? bubbles : []) };
global.document = { getElementById: (id) => (id === 'ck-thread' ? thread : null) };
S.view = both;
S.liveOutput['agent-1'] = { ...S.liveOutput['agent-1'], text: 'parser.ts: done', seq: 22 };
updateLiveBubble();
assert.strictEqual(rendered, 0);
assert.deepStrictEqual(bubbles.map((b) => b.text.innerHTML), ['<p>parser.ts: done</p>', '<p>Updating the render loop</p>'], 'text patched in place, rendered');
assert.deepStrictEqual(bubbles.map((b) => b.copy.dataset.copyMsg), ['parser.ts: done', 'Updating the render loop'], 'copy takes the latest text');
S.view = mainEnded;
updateLiveBubble();
assert.strictEqual(rendered, 1, 'a turn that ended takes its bubble away');
bubbles = [];
S.view = single;
S.liveOutput = { do: { text: 'Fixing the loop', turnId: 'turn-a', seq: 5, role: 'do' } };
updateLiveBubble();
assert.strictEqual(rendered, 2, 'no #live-bubble yet: drawn');

// ── Stop one agent: its own route ────────────────────────────────────────────
const calls = [];
global.api = async (url, init) => { calls.push([url, init?.method]); return {}; };
global.refreshTask = () => {};
global.toast = () => {};
const buttons = ['agent-1', 'do'].map((key) => { const b = { dataset: { stopAgent: key }, addEventListener: (_t, fn) => { b.click = fn; } }; return b; });
global.$ = () => ({ querySelectorAll: () => buttons });
wireStopAgents(both);
(async () => {
  await buttons[0].click({ stopPropagation() {} });
  assert.deepStrictEqual(calls, [['/api/tasks/t/agents/agent-1/stop', 'POST']], 'Agent 1’s Stop stops Agent 1 only');
  await buttons[1].click({ stopPropagation() {} });
  assert.deepStrictEqual(calls[1], ['/api/tasks/t/agents/do/stop', 'POST']);

  // ── Chips ──────────────────────────────────────────────────────────────────
  const chipsView = { taskId: 't', messages: [], participants: [
    { key: 'do', label: 'Agent', state: 'running', turn: { turnId: 'turn-a', state: 'running' } },
    { key: 'agent-1', label: 'Agent 1', state: 'running', turn: { turnId: 'turn-b', state: 'running' } },
    { key: 'agent-2', label: 'Agent 2', state: 'waiting', turn: { turnId: 'turn-c', state: 'waiting-memory' } },
    { key: 'agent-3', label: 'Agent 3', state: 'idle', landing: { state: 'ready', files: 3, after: 'Agent' } },
    { key: 'agent-4', label: 'Agent 4', state: 'queued', turn: { turnId: 'turn-d', state: 'waiting-slot' } },
    { key: 'agent-5', label: 'Agent 5', state: 'running', turn: { turnId: 'turn-e', state: 'running' }, landing: { state: 'conflict', files: 1 } },
    { key: 'agent-6', label: 'Agent 6', state: 'idle' }] };
  const chips = activeAgentsHtml(chipsView).split('</span><span class="conversation-presence').map((c) => c.trim());
  assert.strictEqual(chips.length, 6, 'idle agents with nothing to land are not listed');
  assert.match(chips[0], /ck-agent working[^]*presence-dot[^]*Agent[^]*data-stop-agent="do"/);
  assert.match(chips[1], /ck-agent working[^]*Agent 1[^]*data-stop-agent="agent-1"/);
  assert.match(chips[2], /ck-agent queued[^]*Agent 2<span class="presence-wait">Waiting for memory<\/span>/, 'waiting for memory');
  assert.match(chips[2], /<a class="btn sm setup-fix ghost" data-spa href="\/t\/t\/parameters" title="Give this task a computer with more memory">Bigger computer<\/a>/, 'one click to a bigger computer');
  assert.match(chips[2], /data-stop-agent="agent-2"/);
  assert.match(chips[3], /ck-agent landing" title="3 files · lands when Agent&#39;s turn ends"/);
  assert.match(chips[3], /<span class="landing-mark"[^>]*>↧<\/span>Agent 3<span class="presence-wait">lands after Agent<\/span>/);
  assert.ok(!chips[3].includes('data-stop-agent'), 'nothing to stop');
  assert.match(chips[4], /ck-agent queued[^]*Waiting for a free slot/);
  assert.ok(!chips[4].includes('Bigger computer'));
  assert.match(chips[5], /ck-agent working[^]*Agent 5<span class="landing-mark conflict" title="Conflict handed back to it"[^>]*>!<\/span>/, 'a conflict handed back');
  assert.strictEqual(landingTip({ state: 'ready', files: 1 }), '1 file · ready to land');

  // ── Several working: the summary names them all ────────────────────────────
  assert.deepStrictEqual(conversationPresence(both, { shared: true, role: 'do' }), { label: 'Agent 0, Agent 1 working', tone: 'working' });
  assert.deepStrictEqual(conversationPresence(mainEnded, { shared: true, role: 'do' }), { label: 'Agent 1 working', tone: 'working' });

  // ── The composer's Stop: the agent the box addresses, else the main agent ──
  const key = 't/do';
  S.followupMentions = {};
  assert.strictEqual(composerStopTarget(both, 'go on', key).key, 'do', 'unaddressed: the main agent');
  followupMentions(key).push({ token: '@Agent 1', selector: 'agent:agent-1' });
  assert.strictEqual(addressedAgent(both, { text: '@Agent 1 stop there', mentions: followupMentions(key) }, key), 'agent-1');
  S.followupMentions = {};
  // Typed by hand (not picked from the menu), the name addresses it all the same.
  assert.strictEqual(addressedAgent(both, { text: '@Agent 1 stop there', mentions: [] }, key), 'agent-1');
  assert.strictEqual(composerStopTarget(both, '@Agent 1 stop there', key).key, 'agent-1');
  // The recipient chip is the box's leading mention: it says whom the box addresses.
  S.followupMentions = {};
  S.recipientChips = { [key]: { selector: 'agent:agent-1' } };
  assert.match(composerStopHtml(both, 'stop there', key), /class="btn followup-stop" data-stop-agent="agent-1" title="Stop Agent 1"/);
  delete S.recipientChips[key];
  assert.match(composerStopHtml(both, 'stop there', key), /data-stop-agent="do" title="Stop Agent 0"/);
  // The main agent idle while Agent 1 works: nothing of the box's to stop, but the button stays for typing.
  assert.strictEqual(composerStopHtml(mainEnded, 'go on', 'x/do'), '<button type="button" class="btn followup-stop" data-stop-agent="" hidden></button>');
  // Before the flag: the composer stops the one working, whoever is addressed.
  assert.match(composerStopHtml(sharedOff, '@Agent 1 hi', key), /data-stop-agent="do"/);

  // ── The task list's compact patch keeps the agents' own turns ──────────────
  global.pendingCancellationView = (v) => v;
  global.listState = (v) => `${v.stage}|${v.status}`;
  const record = { id: 't', lastView: { stage: 'do', status: 'active', agentTurn: { turnId: 'turn-a', role: 'do', state: 'running' }, participants: both.participants } };
  patchLifecycleView(record, { taskId: 't', payload: { stage: 'do', status: 'active', agentTurn: null, waitingFor: null } });
  assert.strictEqual(record.lastView.agentTurn, undefined);
  assert.strictEqual(record.lastView.participants[1].turn.turnId, 'turn-b', 'the main turn ending leaves Agent 1’s');

  console.log('concurrent-agents: ok');
})().catch((error) => { console.error(error); process.exit(1); });
