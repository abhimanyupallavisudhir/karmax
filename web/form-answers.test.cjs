// A form's answer names the form it answers (wiki features/message-forms § Answers): what the
// console sends for each kind of form, how the conversation pairs answers with forms, and how
// a person's answer shows its question. The server writes the head whole
// (src/domain/task-asks.ts withFormAnswerRef, tests/form-answers.test.ts); the browser journey
// is web/message-forms.browser.test.cjs. Run: node web/form-answers.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

require('./markdown.js');
const { parseForm } = globalThis.KarmaxMarkdown;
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
const ctx = vm.createContext({ KarmaxMarkdown: globalThis.KarmaxMarkdown, ICON: { reply: '<svg/>' },
  esc: (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
  messageOrigin: (m) => (m.role === 'agent' ? 'agent' : m.author ? 'person' : 'platform') });
vm.runInContext(['formAnswerFolder', 'messageFormAnswer', 'formAnswerRef', 'formAnswerRefHtml', 'hasMessageForm', 'agentEntryText', 'personMessageText',
  'messageFormsIn', 'answersForm', 'messageFormStates'].map(fn).join('\n'), ctx);

const form = (spec) => parseForm(JSON.stringify(spec)).form;
const fence = (spec) => `\`\`\`form\n${JSON.stringify(spec)}\n\`\`\``;

test('every kind of form: its answer is headed by the form it answers', () => {
  const hosting = form({ label: 'Hosting: what next?', options: ['Add a prompt line', 'Nothing for now'] });
  assert.equal(ctx.messageFormAnswer({ ...hosting, askId: 'form:a1160:0' }, { answer: 'Nothing for now' }, null),
    '> Re: Question · form:a1160:0\n\nNothing for now', 'one click');
  const deploy = form({ title: 'Deploy', fields: [{ name: 'region', label: 'Region', options: [{ value: 'us-east-1', label: 'US East' }] },
    { name: 'notes', label: 'Notes', type: 'paragraph', optional: true }] });
  assert.equal(ctx.messageFormAnswer({ ...deploy, askId: 'form:a2:0' }, { region: 'us-east-1', notes: 'Line one\nLine two' }, null),
    '> Re: Question · form:a2:0\n\n- Region: US East (us-east-1)\n- Notes:\n\n  Line one\n  Line two', 'several fields');
  const prefs = form({ fields: [{ name: 'alerts', label: 'Email alerts', type: 'toggle' },
    { name: 'days', label: 'Days', type: 'choice', multiple: true, options: ['Mon', 'Tue', 'Wed'] }] });
  assert.equal(ctx.messageFormAnswer({ ...prefs, askId: 'form:a3:1' }, { alerts: false, days: ['Mon', 'Wed'] }, null),
    '> Re: Question · form:a3:1\n\n- Email alerts: No\n- Days: Mon, Wed', 'toggles and several choices');
  // Its question replaced meanwhile by a copy it fits: the answer names the current copy.
  assert.equal(ctx.messageFormAnswer({ ...hosting, askId: 'form:a1160:0' }, { answer: 'Add a prompt line' }, null, 'form:a1170:0'),
    '> Re: Question · form:a1170:0\n\nAdd a prompt line');
  // A form drawn from a wait alone has no id here: the server finds it from the answer's words.
  assert.equal(ctx.messageFormAnswer(hosting, { answer: 'Nothing for now' }, null), 'Nothing for now');
});

test('a secure form: named, and only "saved" — never the secret', () => {
  const secure = form({ title: 'OpenAI key', fields: [{ name: 'key', label: 'OpenAI API key', type: 'secret' }],
    save: { method: 'POST', path: '/api/projects/p/secrets', body: { name: 'OPENAI_API_KEY', value: '{{key}}' } } });
  const text = ctx.messageFormAnswer({ ...secure, askId: 'form:a4:0' }, { key: 'sk-live-0123456789' }, { label: 'Project secrets' });
  assert.equal(text, '> Re: Question · form:a4:0\n\n- OpenAI API key: saved\n\nSaved to Project secrets.');
  assert.ok(!text.includes('sk-live'));
});

test('the conversation pairs an answer with the form its head names, else the latest it fits', () => {
  const first = { type: 'message', message: { id: 'a1', role: 'agent', text: fence({ label: 'Ship the docs?', options: ['Yes', 'No'] }) } };
  const second = { type: 'message', message: { id: 'a2', role: 'agent', text: fence({ label: 'Ship the app?', options: ['Yes', 'No'] }) } };
  const said = (text) => ({ type: 'message', message: { id: 'u', role: 'user', author: 'user:u', text } });
  const answered = (entries) => entries.filter((e) => e.message.role === 'agent').map((e) => [...ctx.messageFormStates(entries).get(e).answered]);
  assert.deepEqual(answered([first, second, said('> Re: Question · form:a1:0 · asked 16 Dec 08:01 UTC — Ship the docs?\n\nYes')]), [[0], []]);
  assert.deepEqual(answered([first, second, said('Yes')]), [[], [0]], 'typed: the latest it fits');
  assert.deepEqual(answered([first, second, said('> Ship the docs?\n\nYes')]), [[], [0]], 'answers from before heads still read as answers');
});

test('a person sees "Re: <what it asked>", opening the question; the id and time are not in their way', () => {
  const ref = ctx.formAnswerRef('> Re: Question · form:a1160:0 · asked 16 Dec 08:01 UTC — Hosting: <what> next?\n\nNothing for now');
  assert.deepEqual({ ...ref }, { id: 'form:a1160:0', asked: '16 Dec 08:01 UTC', subject: 'Hosting: <what> next?', rest: 'Nothing for now' });
  assert.equal(ctx.formAnswerRefHtml(ref, true), '<button type="button" class="status-quote form-answer-ref" data-reveal-message="a1160" title="Asked 16 Dec 08:01 UTC">'
    + '<span class="status-quote-head"><svg/><span class="status-quote-ref">Re:</span><span class="status-quote-title">Hosting: &lt;what> next?</span></span></button>');
  assert.match(ctx.formAnswerRefHtml(ref, false), /^<div class="status-quote form-answer-ref"/, 'in a fork\'s inherited part: not a link');
  assert.match(ctx.formAnswerRefHtml(ctx.formAnswerRef('> Re: Question · form:wait:0\n\nx'), true), /^<div [^>]*title="The question this answers"/, 'a wait\'s form has no message to open');
  assert.equal(ctx.formAnswerRef('> Re: Status · answers · q — t\n\nx'), null);
  assert.equal(ctx.formAnswerRef('Hi\n> Re: Question · form:a1:0'), null, 'only at the head');
});
