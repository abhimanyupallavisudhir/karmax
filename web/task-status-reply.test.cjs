// Reply on a Status item (wiki features/task-status § Reply): what the message
// says to the agent, what it quotes of the item, when Reply is offered.
// The browser journeys: web/task-status-reply.browser.test.cjs and
// tests/task-status-reply.browser.test.ts. Run: node web/task-status-reply.test.cjs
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
const line = (pattern) => src.match(pattern)[0];
const ctx = vm.createContext({ S: {}, ICON: { reply: '<svg/>' }, commandHint: (label) => `${label} (r)`, esc: (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;') });
vm.runInContext([line(/^const STATUS_SECTIONS = .*$/m), line(/^const itemSection = .*$/m), line(/^const STATUS_QUOTE_EXCERPT_MAX = .*$/m), line(/^const oneLine = .*$/m),
  ...['statusQuoteExcerpt', 'statusQuoteOf', 'statusQuoteText', 'withStatusQuote', 'parseStatusQuote', 'statusReplyState', 'statusReplyButton'].map(fn)].join('\n'), ctx);

test('the message names the item for the agent, then quotes a line of it', () => {
  const quote = ctx.statusQuoteOf({ id: 'q-pramana-230', section: 'answers', title: 'Which  database\nfor staging?', body: 'Postgres.\n\nMore detail later.' });
  assert.deepEqual({ ...quote }, { section: 'answers', id: 'q-pramana-230', title: 'Which database for staging?', excerpt: 'Postgres. More detail later.' });
  assert.equal(ctx.withStatusQuote('Use SQLite instead.', quote),
    '> Re: Status · answers · q-pramana-230 — Which database for staging?\n> Postgres. More detail later.\n\nUse SQLite instead.');
  // No body: the title alone. An old item without a section is read as the card reads it.
  assert.equal(ctx.statusQuoteText(ctx.statusQuoteOf({ id: 'dns', owner: 'you', title: 'Add the DNS record' })), '> Re: Status · you · dns — Add the DNS record');
  assert.equal(ctx.statusQuoteOf({ id: 'w1', title: 'x' }).section, 'work');
});

test('a reply reads back as its item and the words after it', () => {
  for (const item of [
    { id: 'form:ask-12:0', section: 'you', title: 'Which region?' },
    { id: 'q.1_a-b', section: 'info', title: 'Trade-off — speed vs. cost', body: 'Speed wins.' },
    { id: 'card', section: 'work', title: 'Reply on Status items', body: 'x'.repeat(400) },
  ]) {
    const quote = ctx.statusQuoteOf(item);
    const parsed = ctx.parseStatusQuote(ctx.withStatusQuote('Line one.\n\n> my own quote\nLine two.', quote));
    assert.deepEqual({ ...parsed.quote }, { ...quote }, item.id);
    assert.equal(parsed.rest, 'Line one.\n\n> my own quote\nLine two.');
  }
  assert.equal(ctx.parseStatusQuote('Re: Status · answers · q — t'), null, 'only at the head, as a quote');
  assert.equal(ctx.parseStatusQuote('Hello\n> Re: Status · answers · q — t'), null);
  assert.equal(ctx.parseStatusQuote('> Re: Status · elsewhere · q — t\n\nx'), null, 'one of the four sections');
});

test('the quote is a line or two of the body, never the whole of it', () => {
  const excerpt = ctx.statusQuoteExcerpt;
  assert.equal(excerpt('## Plan\n\n- **First** step\n- Second step\n- Third step'), 'Plan First step', 'markdown marks dropped, two lines at most');
  assert.equal(excerpt('```sh\nnpm test\n```\n| a | b |\n|---|---|\n> Quoted\n1. Numbered'), 'Quoted Numbered', 'code and tables skipped');
  assert.equal(excerpt('- [x] Done thing\n<b>Bold</b> text'), 'Done thing Bold text');
  assert.equal(excerpt(''), '');
  const long = excerpt(`${'word '.repeat(60)}\nsecond`);
  assert.ok(long.length <= 161 && long.endsWith('…') && !long.includes('  '), long);
  assert.ok(!/\bwor…$/.test(long), 'cut at a word');
});

test('Reply follows the message box: offered, disabled or not there', () => {
  const followUp = { name: 'followUp', enabled: true };
  assert.equal(ctx.statusReplyState({ actions: [followUp] }), 'enabled');
  assert.equal(ctx.statusReplyState({ actions: [{ ...followUp, roles: ['do'] }] }), 'enabled');
  assert.equal(ctx.statusReplyState({ actions: [{ ...followUp, enabled: false }] }), 'disabled');
  assert.equal(ctx.statusReplyState({ actions: [{ ...followUp, roles: ['merge'] }] }), 'hidden', 'only the Merge agent takes messages now');
  assert.equal(ctx.statusReplyState({ actions: [] }), 'hidden');
  assert.equal(ctx.statusReplyState(undefined), 'hidden');
  const item = { id: 'q-db', title: 'Which "DB"?' };
  assert.equal(ctx.statusReplyButton(item, 'hidden', 'card'), '');
  assert.equal(ctx.statusReplyButton({ id: 'pending-1', title: 'x' }, 'enabled', 'card'), '', 'not before the server has the item');
  assert.match(ctx.statusReplyButton(item, 'enabled', 'card'), /^<button type="button" class="status-reply" data-status-reply="q-db" title="Reply \(r\)" aria-label="Reply: Which &quot;DB&quot;\?" aria-expanded="false"><svg\/><\/button>$/);
  assert.match(ctx.statusReplyButton(item, 'disabled', 'tab'), /title="Reply \(r\)".* disabled>/);
  assert.match(ctx.statusReplyButton(item, 'enabled', 'tab'), /^<button type="button" class="btn sm status-reply-btn" data-status-reply="q-db" title="Reply \(r\)"[^>]*>Reply<\/button>$/, 'in the Status tab, a full button like Mark as seen');
  ctx.S.statusReply = { taskId: 't1', itemId: 'q-db', where: 'card' };
  assert.match(ctx.statusReplyButton(item, 'enabled', 'card'), /class="status-reply on".*aria-expanded="true"/, 'its box is open');
  assert.match(ctx.statusReplyButton(item, 'enabled', 'tab'), /aria-expanded="false"/, 'open on the card, not in the tab');
});
