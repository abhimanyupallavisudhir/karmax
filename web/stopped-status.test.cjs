// A task whose turn stopped reads "Stopped" (never "Working": no turn runs),
// its footer offers the action its message names, and a model whose provider
// keeps failing at the conversation's size leads with "Change model"
// (so-arena#6, tavya #1535). Run: node web/stopped-status.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const src = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
function fn(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  const open = src.indexOf('{', start);
  for (let i = open, depth = 0; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}
const ctx = vm.createContext({
  esc: (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
  ACCOUNT_PROVIDER_LABELS: {}, setupFixHtml: () => '', fixesHtml: () => '', addLoginFix: () => ({}),
  siteName: () => 'tavya', stagingProgress: () => undefined, biggerDiskButton: () => '', hasOpenPullRequest: () => false,
  accountRechecks: new Map(), ICON: { stop: '<svg></svg>' }, S: {}, landingTip: () => '', landingMark: () => '',
  biggerComputerFix: () => ({}),
});
vm.runInContext([src.match(/const PARKED_WAITS = [^\n]*/)[0],
  src.match(/const ACCEPTED_ACTION_LABELS = [^\n]*/)[0],
  ...['stoppedHold', 'taskStatus', 'holdWords', 'agentsAtWork', 'resumesTip', 'accountWaitReason', 'waitingLabel', 'waitDeadline', 'waitingText', 'stageLabel', 'landingResolve', 'needsYou', 'statusTone',
    'statusHtml', 'waitTitle', 'needsLabel', 'heldOnly', 'taskLabel', 'viewStatusHtml', 'plainError', 'storageFull', 'toolsDidNotStart', 'stuckProviderStop', 'plainTaskError',
    'offersAccountRecheck', 'taskActionLabel', 'taskActionTip', 'taskActions', 'participantLabelOf', 'stopAgentButton', 'activeAgentsHtml'].map(fn)].join('\n'), ctx);
const label = (html) => [...html.matchAll(/class="status-label">([^<]*)</g)].map((m) => m[1]);

const NO_PROGRESS = 'Activity task failed → The agent made no progress for 35 minutes: 11 model responses in a row finished no tool call '
  + 'and said nothing, so tavya stopped its turn. Retry continues where it left off; if it happens again, choose another model.';
const STUCK = "The model provider keeps failing at this conversation's size. Choose another model, or start a new attempt."
  + ' (OpenRouter: 502 Network connection lost · 7 requests dropped · ~600K tokens)';
const actions = (...names) => names.map((name) => ({ name, kind: 'signal', label: name === 'retry' ? 'Retry' : name === 'openPr' ? 'Review anyway' : name, enabled: true }));
const stopped = (error, extra = {}) => ({ taskId: 't', stage: 'do', status: 'blocked', error,
  waitingFor: { kind: 'human', reason: 'error', detail: error, ...extra }, actions: actions('retry', 'cancel') });

test('one label and tone for each state, from one place', () => {
  const s = (v) => ({ ...ctx.taskStatus(v) });
  assert.deepEqual(s({ stage: 'do', status: 'active' }), { label: 'Working', tone: 'working' }, 'running');
  assert.deepEqual(s(stopped(NO_PROGRESS)), { label: 'Stopped', tone: 'failed' }, 'a stopped turn is not Working');
  assert.deepEqual(s(stopped('Agent 1 stopped: x', { participant: 'agent-1' })), { label: 'Stopped', tone: 'failed' }, 'a called-in agent stopped');
  assert.deepEqual(s({ stage: 'do', status: 'blocked', waitingFor: { kind: 'human' } }), { label: 'Needs you: an answer', tone: 'human' }, 'another hold says what it waits on');
  assert.deepEqual(s({ stage: 'do', status: 'waiting', waitingFor: { kind: 'human' } }), { label: 'Needs you: an answer', tone: 'human' }, 'waiting on a person');
  assert.deepEqual(s({ stage: 'review', status: 'waiting', waitingFor: { kind: 'confirm' } }), { label: 'Review', tone: 'human' }, 'Review');
  assert.deepEqual(s({ stage: 'escalated', status: 'blocked' }), { label: 'Needs you', tone: 'human' }, 'an escalation needs you');
  // A co-ordinator's error retries by itself: not a stop.
  assert.equal(s({ stage: 'do', status: 'blocked', waitingFor: { kind: 'human', reason: 'error', until: Date.UTC(2026, 11, 17, 9) } }).tone, 'human');
  // The list, header and attempts all read it through viewStatusHtml/taskStatus.
  assert.deepEqual(label(ctx.viewStatusHtml(stopped(NO_PROGRESS))), ['Stopped']);
  for (const call of ['viewStatusHtml(v, needs)', 'const status = taskStatus(v, needs);', 'const { label, tone } = taskStatus(v);', 'if (!moves.length) return viewStatusHtml(v);'])
    assert.ok(src.includes(call), call);
});

test('the no-progress stop shows the Retry its message names', () => {
  const html = ctx.taskActions(stopped(NO_PROGRESS));
  assert.match(NO_PROGRESS, /\bRetry\b/);
  assert.match(html, /<button class="btn " data-act="retry" data-label="Retry"[^>]*\s>Retry/, 'an enabled Retry');
  assert.doesNotMatch(html, /data-change-model/, 'no model hint for an empty-response stall');
});

test('a provider stuck at the conversation size: Change model first, Retry second, detail on hover', () => {
  for (const error of [STUCK, `Activity task failed → ${STUCK}`]) {
    const v = stopped(error);
    const html = ctx.taskActions(v);
    const change = html.indexOf('data-change-model'), retry = html.indexOf('data-act="retry"');
    assert.ok(change > 0 && retry > change, html);
    assert.match(html, /title="OpenRouter: 502 Network connection lost · 7 requests dropped · ~600K tokens"/, 'the evidence is the tooltip');
    const plain = ctx.plainTaskError(error);
    assert.equal(plain.summary, "The model provider keeps failing at this conversation's size. Choose another model, or start a new attempt.");
    assert.equal(plain.generic, false);
  }
  const agent = ctx.plainTaskError(`Agent 1 stopped: ${STUCK}`);
  assert.equal(agent.summary, "Agent 1 stopped: The model provider keeps failing at this conversation's size. Choose another model, or start a new attempt.");
  assert.equal(ctx.stuckProviderStop(NO_PROGRESS), undefined);
});

test('a called-in agent that stopped shows Stopped until it runs again', () => {
  const v = { taskId: 't', participants: [
    { key: 'do', label: 'Agent 0', state: 'idle' },
    { key: 'agent-1', label: 'Agent 1', state: 'idle', stopped: { error: `Agent 1 stopped: ${STUCK}`, at: 1 } }] };
  const chip = ctx.activeAgentsHtml(v);
  assert.match(chip, /class="conversation-presence ck-agent failed" title="Agent 1 stopped: The model provider keeps failing/);
  assert.match(chip, /<span class="presence-wait">Stopped<\/span>/);
  assert.doesNotMatch(chip, /data-stop-agent/, 'nothing to stop');
  v.participants[1] = { key: 'agent-1', label: 'Agent 1', state: 'running', turn: { turnId: 'x', state: 'running' } };
  assert.doesNotMatch(ctx.activeAgentsHtml(v), /Stopped/, 'running again clears it');
  v.participants[1] = { key: 'agent-1', label: 'Agent 1', state: 'idle' };
  assert.equal(ctx.activeAgentsHtml(v), '', 'idle without a stop shows nothing');
});

test('an Agent N stop holding Review offers Retry, then Review anyway', () => {
  const v = { ...stopped('Agent 1 stopped: x', { participant: 'agent-1' }), actions: actions('retry', 'openPr', 'cancel') };
  const html = ctx.taskActions(v);
  assert.match(html, />Review anyway</, 'the hold names what Open PR does');
  assert.ok(html.indexOf('data-act="retry"') < html.indexOf('data-act="openPr"'), html);
});
