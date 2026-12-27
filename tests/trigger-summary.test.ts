import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const app = readFileSync(fileURLToPath(new URL('../web/app.js', import.meta.url)), 'utf8');

function extractFunction(name: string): string {
  const start = app.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  const open = app.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < app.length; i++) {
    if (app[i] === '{') depth++;
    else if (app[i] === '}' && --depth === 0) return app.slice(start, i + 1);
  }
  throw new Error(`${name} is unterminated`);
}

const context = vm.createContext({ S: { tasks: [] as Record<string, any>[] } });
vm.runInContext([extractFunction('dependencySatisfied'), extractFunction('triggerSummary')].join('\n'), context);

const triggerSummary = context.triggerSummary as (triggers: unknown) => string;

function withTasks(tasks: { id: string; status?: string }[]): void {
  context.S.tasks = tasks.map((t) => ({ id: t.id, lastView: t.status ? { status: t.status } : undefined }));
}

describe('triggerSummary — dependency counts', () => {
  it('counts only the dependencies that are still outstanding', () => {
    withTasks([{ id: 'a', status: 'done' }, { id: 'b', status: 'active' }, { id: 'c', status: 'active' }]);
    expect(triggerSummary([{ kind: 'dependency', tasks: ['a', 'b', 'c'] }])).toBe('after 2 tasks');
  });

  it('singularizes when one dependency remains', () => {
    withTasks([{ id: 'a', status: 'done' }, { id: 'b', status: 'done' }, { id: 'c', status: 'active' }]);
    expect(triggerSummary([{ kind: 'dependency', tasks: ['a', 'b', 'c'] }])).toBe('after 1 task');
  });

  it('says so when every dependency is met', () => {
    withTasks([{ id: 'a', status: 'done' }, { id: 'b', status: 'done' }]);
    expect(triggerSummary([{ kind: 'dependency', tasks: ['a', 'b'] }])).toBe('dependencies met');
  });

  it('treats an unknown or statusless dependency as remaining', () => {
    withTasks([{ id: 'a', status: 'done' }, { id: 'b' }]);
    expect(triggerSummary([{ kind: 'dependency', tasks: ['a', 'b', 'gone'] }])).toBe('after 2 tasks');
  });

  it('honours the `on` condition when deciding what counts as satisfied', () => {
    withTasks([{ id: 'a', status: 'failed' }, { id: 'b', status: 'cancelled' }, { id: 'c', status: 'done' }]);
    const tasks = ['a', 'b', 'c'];
    expect(triggerSummary([{ kind: 'dependency', tasks, on: 'success' }])).toBe('after 2 tasks');
    expect(triggerSummary([{ kind: 'dependency', tasks, on: 'done' }])).toBe('after 2 tasks');
    expect(triggerSummary([{ kind: 'dependency', tasks, on: 'failed' }])).toBe('after 2 tasks');
    expect(triggerSummary([{ kind: 'dependency', tasks, on: 'settled' }])).toBe('dependencies met');
  });

  it('leaves the other trigger kinds alone', () => {
    withTasks([{ id: 'a', status: 'active' }]);
    expect(triggerSummary([{ kind: 'schedule', cron: '0 9 * * *' }, { kind: 'dependency', tasks: ['a'] }])).toBe(
      'cron 0 9 * * *  ·  after 1 task',
    );
    expect(triggerSummary([{ kind: 'event', type: 'github.pr-merged' }])).toBe('on github.pr-merged');
  });
});

// Dependencies pinned to one attempt (SPEC §3.3; xatra#18): the summary names
// the attempt, and the form keeps the pin when it saves.
describe('triggerSummary and the form — dependencies pinned to an attempt', () => {
  const pinned = vm.createContext({
    S: { tasks: [] as Record<string, any>[] },
    records: {} as Record<string, any>,
    chips: [] as string[],
    loads: [] as string[],
  });
  vm.runInContext(`
    function taskRecord(id) { return (S.tasks || []).find((t) => t.id === id); }
    function loadTaskRecord(id) { loads.push(id); return Promise.resolve(records[id] || null); }
    function bgRenderMain() {}
    function $() { return null; }
    function selectedDepIds() { return chips; }
    function readCronCells() { return ['*', '*', '*', '*', '*']; }
    function collectEventTrigger() { return undefined; }
  ` + ['pinnedAttempt', 'attemptRef', 'dependencySatisfied', 'triggerSummary', 'collectTriggers'].map(extractFunction).join('\n'), pinned);
  const summary = pinned.triggerSummary as (triggers: unknown) => string;
  const collect = pinned.collectTriggers as (existing: unknown) => unknown[];

  it('names the attempt it waits for ("after #18 attempt 3 lands"), read once when the lists do not hold it', async () => {
    pinned.records.a3 = { id: 'a3', num: 18, attemptNumber: 3, lastView: { status: 'active' } };
    const triggers = [{ kind: 'dependency', tasks: ['a3'], exactAttempt: true }];
    expect(summary(triggers)).toBe('after 1 attempt lands');
    await Promise.resolve();
    expect(summary(triggers)).toBe('after #18 attempt 3 lands');
    expect(summary([{ kind: 'dependency', tasks: ['a3'], exactAttempt: true, on: 'settled' }])).toBe('after #18 attempt 3 ends');
    expect(pinned.loads).toEqual(['a3']);
    // The whole task's dependency still counts tasks.
    expect(summary([{ kind: 'dependency', tasks: ['a3'] }])).toBe('after 1 task');
  });

  it('is met by that attempt landing, not by another', () => {
    pinned.S.tasks = [{ id: 'a8', num: 18, attemptNumber: 8, lastView: { status: 'done' } }];
    pinned.records.a3 = { ...pinned.records.a3, lastView: { status: 'cancelled' } };
    pinned.S.pinnedAttempts = { a3: pinned.records.a3 };
    expect(summary([{ kind: 'dependency', tasks: ['a3'], exactAttempt: true }])).toBe('after #18 attempt 3 lands');
    expect(summary([{ kind: 'dependency', tasks: ['a8'], exactAttempt: true }])).toBe('dependencies met');
  });

  it('saving the form keeps each dependency trigger as it was, and adds new picks to a plain one', () => {
    const stored = [{ kind: 'dependency', tasks: ['a3'], exactAttempt: true }, { kind: 'dependency', tasks: ['x'], on: 'failed' }];
    pinned.chips = ['a3', 'x'];
    expect(collect(stored)).toEqual(stored);
    pinned.chips = ['a3', 'y'];
    expect(collect(stored)).toEqual([{ kind: 'dependency', tasks: ['a3'], exactAttempt: true }, { kind: 'dependency', tasks: ['y'] }]);
    pinned.chips = ['y', 'z'];
    expect(collect([{ kind: 'dependency', tasks: ['y'] }])).toEqual([{ kind: 'dependency', tasks: ['y', 'z'] }]);
    pinned.chips = [];
    expect(collect(stored)).toEqual([]);
  });
});
