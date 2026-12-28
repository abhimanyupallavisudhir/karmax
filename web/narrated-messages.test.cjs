// Dictated messages marked for agents (wiki features/push-and-voice § Marked for
// agents): what a person sends from a box tavya's dictation wrote into reaches
// agents headed `[narrated:] ` (after a reply's head, once); typed text is not
// marked, nor anything once the person turns Mark dictated messages off; a
// recording's transcript in a form's answer is marked on its own line; a
// dictated reply still reads as a form's answer; people see a mic, not the mark.
// The browser journey is tests/push-and-voice.browser.test.ts.
// Run: node web/narrated-messages.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

require('./markdown.js');
const { parseForm } = globalThis.KarmaxMarkdown;
const src = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
function block(head) {
  const start = src.indexOf(head);
  if (start < 0) throw new Error(`${head} not found`);
  if (!head.startsWith('function')) return src.slice(start, src.indexOf(';\n', start) + 1);
  const open = src.indexOf(') {', start) + 2;
  for (let i = open, depth = 0; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${head}`);
}
const storage = new Map();
const ctx = vm.createContext({
  S: { user: { id: 'u1' }, preferences: { dismissed: [] } },
  DRAFT_MAX_AGE_MS: 30 * 24 * 3600_000,
  localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
});
vm.runInContext(['const NARRATED_MARK', 'const MARK_DICTATED_OFF', 'const DICTATED_STORE', 'const REPLY_HEAD',
  'function markDictatedEnabled', 'function dictatedNotes', 'function saveDictatedNotes', 'function noteDictated', 'function forgetDictated',
  'function dictatedInto', 'function narrated', 'function spokenText', 'function sentAsSaid', 'function dictatedSend',
  'function formAnswerFolder', 'const formAnswerPath', 'function formatClock', 'function messageFormAnswer', 'function answersForm'].map(block).join('\n')
  + '\nObject.assign(globalThis, { NARRATED_MARK, MARK_DICTATED_OFF, narrated, noteDictated, forgetDictated, dictatedInto, dictatedSend, sentAsSaid, spokenText, messageFormAnswer, answersForm });', ctx);

test('a reply\'s head stays first; the mark heads what was said, once', () => {
  assert.equal(ctx.narrated('Use Postgres'), '[narrated:] Use Postgres');
  assert.equal(ctx.narrated('[narrated:] Use Postgres'), '[narrated:] Use Postgres', 'never twice');
  assert.equal(ctx.narrated('> Re: Question · form:a1:0\n\nUse Postgres'), '> Re: Question · form:a1:0\n\n[narrated:] Use Postgres');
  assert.equal(ctx.narrated('> Re: Status · answers · q-db — Which database?\n> We picked\n\nPostgres it is'),
    '> Re: Status · answers · q-db — Which database?\n> We picked\n\n[narrated:] Postgres it is');
  assert.equal(ctx.narrated('> a quote of mine\n\nand more'), '[narrated:] > a quote of mine\n\nand more', 'only tavya\'s own heads');
  assert.equal(ctx.narrated(''), '', 'nothing said, nothing marked');
});

test('a dictated box sends marked; a typed one, another draft\'s text, or marking off does not', () => {
  // Typed: no note.
  assert.equal(ctx.dictatedSend('followup:t1/do', 'Ship it'), 'Ship it');
  // Dictated, then edited (input keeps the note current): marked.
  ctx.noteDictated('followup:t1/do', 'implement the impregnation');
  ctx.noteDictated('followup:t1/do', 'implement the impregnation today ');
  assert.equal(ctx.dictatedSend('followup:t1/do', 'implement the impregnation today'), '[narrated:] implement the impregnation today');
  // What is sent can differ from what the box shows (a recipient chip as a mention).
  assert.equal(ctx.dictatedSend('followup:t1/do', 'implement the impregnation today', '@Reviewer implement the impregnation today'),
    '[narrated:] @Reviewer implement the impregnation today');
  // Kept across a reload (per person in this browser).
  ctx.S.dictatedNotes = null;
  assert.equal(ctx.dictatedInto('followup:t1/do', 'implement the impregnation today'), true);
  // The box now holds other text (another draft in the task form): not marked.
  assert.equal(ctx.dictatedSend('followup:t1/do', 'Something typed elsewhere'), 'Something typed elsewhere');
  // Mark dictated messages off (Profile): never marked.
  ctx.S.preferences = { dismissed: [ctx.MARK_DICTATED_OFF] };
  assert.equal(ctx.dictatedSend('followup:t1/do', 'implement the impregnation today'), 'implement the impregnation today');
  ctx.S.preferences = { dismissed: [] };
  // Sent: forgotten, so the next typed message is not marked.
  ctx.forgetDictated('followup:t1/do');
  assert.equal(ctx.dictatedSend('followup:t1/do', 'implement the impregnation today'), 'implement the impregnation today');
  assert.equal(storage.has('tavya.dictated.u1'), false, 'no notes left behind');
});

test('a form\'s recording: its transcript is marked on its own line, and the answer still reads as the form\'s', () => {
  const form = parseForm(JSON.stringify({ fields: [{ name: 'why', label: 'Why', type: 'voice' }, { name: 'when', label: 'When' }] })).form;
  const values = { why: { ref: { name: 'voice.webm' }, seconds: 12, transcript: 'the log in page brakes' }, when: 'Friday' };
  const said = ctx.messageFormAnswer({ ...form, askId: 'form:a1:0' }, values, null, 'form:a1:0', new Set(['why']));
  assert.match(said, /^> Re: Question · form:a1:0\n\n- Why: \[narrated:\] “the log in page brakes” \(.+, 0:12\)\n- When: Friday$/);
  assert.equal(ctx.answersForm(form, said), true);
  const typed = ctx.messageFormAnswer({ ...form, askId: 'form:a1:0' }, values, null, 'form:a1:0');
  assert.doesNotMatch(typed, /narrated/, 'a transcript typed, not dictated');
  const quick = parseForm(JSON.stringify({ label: 'Which database?', options: ['Postgres', 'SQLite'] })).form;
  assert.equal(ctx.answersForm(quick, '[narrated:] postgres'), true, 'a dictated one-word reply answers a quick form');
});

test('people read a dictated message without its marks', () => {
  ctx.ICON = { mic: '<svg/>' };
  ctx.messageOrigin = (m) => (m.role === 'agent' ? 'agent' : m.id?.startsWith('n') ? 'platform' : 'person');
  const person = { role: 'user', id: 'm1' };
  assert.deepEqual({ ...ctx.spokenText(person, '[narrated:] Use Postgres') }, { text: 'Use Postgres', mic: '<span class="narrated-mark" title="Dictated" aria-label="Dictated" role="img"><svg/></span>' });
  assert.equal(ctx.spokenText(person, '- Why: [narrated:] “it brakes”').text, '- Why: “it brakes”');
  assert.deepEqual({ ...ctx.spokenText(person, 'Typed') }, { text: 'Typed', mic: '' });
  assert.equal(ctx.spokenText({ role: 'agent', id: 'a1' }, '[narrated:] quoted by an agent').mic, '', 'only a person\'s own message');
});
