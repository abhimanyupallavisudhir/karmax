import { test } from 'node:test';
import assert from 'node:assert/strict';
import { derivedTaskTitle } from '../src/task-title.mjs';

test('ends a long derived title at a whole word with an ellipsis', () => {
  const line = 'Task titles in the task list etc. should reflect the first words of the current task contents';
  assert.equal(derivedTaskTitle({ prompt: line }), 'Task titles in the task list etc. should reflect the first words of the current…');
  assert.equal(derivedTaskTitle({ prompt: `\n  ${line}\nsecond line` }), 'Task titles in the task list etc. should reflect the first words of the current…');
});

test('keeps titles that fit as they are', () => {
  assert.equal(derivedTaskTitle({ prompt: 'Fix   the login bug\nmore' }), 'Fix the login bug');
  const eighty = 'a'.repeat(30) + ' ' + 'b'.repeat(49);
  assert.equal(derivedTaskTitle({ prompt: eighty }), eighty);
  assert.equal(derivedTaskTitle({ prompt: '   ' }), 'Task');
});

test('stays within 80 characters and never ends mid-word when a word boundary exists', () => {
  const words = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau';
  const title = derivedTaskTitle({ prompt: words });
  assert.ok(title.length <= 80);
  assert.ok(title.endsWith('…'));
  const body = title.slice(0, -1).trimEnd();
  assert.ok(words.startsWith(body));
  assert.equal(words[body.length], ' ');
});
