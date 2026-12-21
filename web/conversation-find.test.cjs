// Find in the conversation (wiki features/conversation-find), its pure parts:
// what a query matches, a message's text as the reader sees it, the hits of
// messages and of steps as one list in time order, "3 of 41", and which step
// hits are this conversation's.
// Run: node web/conversation-find.test.cjs
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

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
const constant = (name) => src.match(new RegExp(`^const ${name} = .*;$`, 'm'))[0];
eval([constant('FIND_STEP_WORDS'), 'const findPlainCache = new WeakMap();', ...['findPattern', 'findPlainText', 'findPlainOf', 'findCount',
  'findMessageHits', 'findMergeHits', 'findNth', 'findOrdinal', 'findCountText', 'findStepHit', 'findIds'].map(extractFn)].join('\n')
  .replace(/^const /gm, 'var ').replace(/^function (\w+)/gm, 'globalThis.$1 = function $1'));

// ── What a query matches ──
assert.equal(findPattern('   '), null, 'nothing to find');
assert.equal(findCount('A walrus, a WALRUS and a Walrus.', findPattern('walrus')), 3, 'any case');
assert.equal(findCount('cost: $5 (each)', findPattern('$5 (each)')), 1, 'a query is text, not a pattern');
assert.equal(findCount('the  quick\nbrown fox', findPattern('quick brown')), 1, 'any run of spaces is one');
assert.equal(findCount('Ünïcödé ÜNÏCÖDÉ', findPattern('ünïcödé')), 2, 'any case, beyond ASCII');
const twice = findPattern('a');
assert.equal(findCount('a a', twice), 2);
assert.equal(findCount('a a a', twice), 3, 'a pattern is used again from the start');

// ── The text the reader sees ──
assert.equal(findPlainText('The **walrus** is in [the pool](https://example.com/pool-walrus).'), 'The walrus is in the pool.', 'marks and link targets left out');
assert.equal(findPlainText('# Plan\n- one\n1. two\n> said'), 'Plan\none\ntwo\nsaid', 'headings, lists and quotes');
assert.equal(findPlainText('Run `npm test` then\n```js\nwalrus()\n```'), 'Run npm test then\nwalrus()\n', 'code keeps its text');
assert.equal(findPlainText('a snake_case_name and *em* and _also_'), 'a snake_case_name and em and also', 'emphasis goes, words keep their underscores');
assert.equal(findCount(findPlainText('[docs](https://walrus.example)'), findPattern('walrus')), 0, 'a link target is not seen, so not found');

// ── Messages' hits ──
const said = (id, text, ts, prefix) => ({ message: { id, text }, sortTs: ts, ...(prefix ? { prefix } : {}) });
const hits = findMessageHits([said('m0', 'walrus', 1, 'fork:s:'), said('m1', 'nothing', 2), said('m2', 'Walrus, walrus', 3)], findPattern('walrus'));
assert.deepEqual(hits, [
  { type: 'message', key: 'fork:s:message:m0', id: 'm0', prefix: 'fork:s:', ts: 1, count: 1 },
  { type: 'message', key: 'message:m2', id: 'm2', prefix: '', ts: 3, count: 2 },
], 'in order, a fork\'s inherited part first, each with its count');

// ── Steps' hits: only this conversation's, not what it has as messages ──
const conversation = { role: 'do' };
const step = (fields) => ({ seq: 7, ts: 2, kind: 'command', count: 1, turn: 'turn-1/1', step: 'cmd', role: 'do', ...fields });
assert.deepEqual(findStepHit(step({}), conversation, new Set()), { type: 'step', key: 'activity:turn-1/cmd/1', seq: 7, turn: 'turn-1/1', ts: 2, count: 1, words: false });
assert.equal(findStepHit(step({ kind: 'reasoning' }), conversation, new Set()).words, true);
assert.equal(findStepHit(step({ role: 'review' }), conversation, new Set()), null, 'another agent\'s');
assert.equal(findStepHit(step({ role: 'setup' }), conversation, new Set()), null, 'setting up the computer');
assert.equal(findStepHit(step({ kind: 'message', step: 'msg' }), conversation, new Set(['turn-1/msg/1'])), null, 'a reply the conversation has');
assert.ok(findStepHit(step({ kind: 'message', step: 'note' }), conversation, new Set(['turn-1/msg/1'])), 'a note on the way');
assert.ok(findStepHit(step({ role: 'review', participant: 'review' }), { role: 'do', shared: true }, new Set()), 'a shared conversation\'s agents are all its');
assert.equal(findStepHit(step({ turn: 'task_x:uuid#3/2' }), conversation, new Set()).key, 'activity:task_x:uuid#3/cmd/2', 'a turn named with slashes and hashes');

// ── One list, in time order; the nth match ──
const merged = findMergeHits(hits, [{ type: 'step', key: 'activity:s', ts: 2, count: 3 }]);
assert.deepEqual(merged.map((hit) => hit.key), ['fork:s:message:m0', 'activity:s', 'message:m2']);
assert.equal(findMergeHits(hits, []), hits);
assert.deepEqual(findNth(merged, 0), { index: 0, nth: 0 });
assert.deepEqual(findNth(merged, 3), { index: 1, nth: 2 });
assert.deepEqual(findNth(merged, 5), { index: 2, nth: 1 });
assert.equal(findNth(merged, 6), null);
assert.equal(findOrdinal(merged, 'message:m2', 1), 5);
assert.equal(findOrdinal(merged, 'activity:s', 9), 3, 'a match past a hit\'s count is its last');
assert.equal(findOrdinal(merged, 'gone', 0), -1);

// ── "3 of 41" ──
assert.equal(findCountText(2, 41, false), '3 of 41');
assert.equal(findCountText(-1, 0, false), '0 of 0');
assert.equal(findCountText(0, 1000, true), '1 of 1,000+', 'the server had more');

// ── The store's ids, while it is read (sparse) ──
const sparse = [];
sparse[3] = { id: 'x' };
assert.deepEqual([...findIds(sparse)], [['x', 3]]);

console.log('conversation-find: ok');
