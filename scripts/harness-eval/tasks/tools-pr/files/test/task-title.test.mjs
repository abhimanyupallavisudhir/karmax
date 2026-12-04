import { test } from 'node:test';
import assert from 'node:assert/strict';
import { derivedTaskTitle } from '../src/task-title.mjs';

test('the first non-blank line, whitespace collapsed', () => {
  assert.equal(derivedTaskTitle({ prompt: '\n\n  Fix   the login bug\nmore' }), 'Fix the login bug');
  assert.equal(derivedTaskTitle({ command: 'npm test' }), 'npm test');
});

test('an empty prompt is "Task"', () => {
  assert.equal(derivedTaskTitle({ prompt: '   ' }), 'Task');
  assert.equal(derivedTaskTitle(undefined), 'Task');
});
