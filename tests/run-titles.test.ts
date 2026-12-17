import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { taskNaming } from '../src/domain/task-title.js';
import { FIX_ERRORS_TITLE } from '../src/domain/task-store.js';
import { eventRunTitle, validateFollowUpTriggers, validateTriggers, type EventTrigger } from '../src/domain/triggers.js';
import { applyTriggerContext, type TriggerContext } from '../src/domain/project-events.js';

/**
 * A title with `{{…}}` is how an event trigger titles each run it starts,
 * never a task's own name (task #1397: a series installed from the Task store
 * listed as `Fix: {{summary ?? "an error"}}`).
 */
const errors: EventTrigger = { kind: 'event', type: 'app.error', recurring: true };
const nightly = { kind: 'schedule' as const, cron: '0 3 * * *', recurring: true };

describe('a title with placeholders', () => {
  it('moves to the event triggers of a task they start, and the task is named otherwise', () => {
    // From the store: the store item's name.
    expect(taskNaming(FIX_ERRORS_TITLE, { prompt: 'p', repeatable: true, triggers: [errors, nightly], template: 'fix-errors' }))
      .toEqual({ title: 'Fix reported errors', manual: true, triggers: [{ ...errors, title: FIX_ERRORS_TITLE }, nightly] });
    // Someone's own: its automatic title, which follows its prompt.
    expect(taskNaming('Deploy {{ref}}', { prompt: 'Deploy the pushed commit\nthen check it', triggers: [errors] }))
      .toEqual({ title: 'Deploy the pushed commit', manual: false, triggers: [{ ...errors, title: 'Deploy {{ref}}' }] });
    // A name someone already gave it stays, and so does a trigger's own run title.
    expect(taskNaming('Deploy {{ref}}', { prompt: 'p', triggers: [errors, { ...errors, type: 'git.pushed', title: 'Push {{ref}}' }] },
      { title: 'Deploys', titleManual: true }))
      .toEqual({ title: 'Deploys', manual: true, triggers: [{ ...errors, title: 'Deploy {{ref}}' }, { ...errors, type: 'git.pushed', title: 'Push {{ref}}' }] });
    // …but never a name that is itself a template.
    expect(taskNaming('Deploy {{ref}}', { prompt: 'p', triggers: [errors] }, { title: 'Ship {{ref}}', titleManual: true }))
      .toMatchObject({ title: 'p', manual: false });
  });

  it('is just words where no event will fill it, and a plain title stays the task\'s', () => {
    expect(taskNaming('Support {{var}} in templates', { prompt: 'p' })).toEqual({ title: 'Support {{var}} in templates', manual: true });
    expect(taskNaming('Report {{date}}', { prompt: 'p', repeatable: true, triggers: [nightly] })).toEqual({ title: 'Report {{date}}', manual: true });
    expect(taskNaming('Fix errors', { prompt: 'p', repeatable: true, triggers: [errors] })).toEqual({ title: 'Fix errors', manual: true });
    expect(taskNaming(undefined, { prompt: 'Do it' })).toEqual({ title: 'Do it', manual: false });
  });

  it('titles a run from its event, by the trigger that fired', () => {
    const event: TriggerContext = { eventId: 'pev_1', source: 'test', type: 'app.error', key: 'k', receivedAt: 1, hops: 0, payload: { summary: 'TypeError' } };
    const titled = { ...errors, title: FIX_ERRORS_TITLE };
    expect(applyTriggerContext('Fix reported errors', { prompt: 'p' }, event, FIX_ERRORS_TITLE).title).toBe('Fix: TypeError');
    expect(applyTriggerContext('Fix reported errors', { prompt: 'p' }, { ...event, payload: {} }, FIX_ERRORS_TITLE).title).toBe('Fix: an error');
    // Without one, the task's title (a template saved there before triggers had one is still filled).
    expect(applyTriggerContext('Fix reported errors', { prompt: 'p' }, event).title).toBe('Fix reported errors');
    expect(applyTriggerContext('Fix: {{summary}}', { prompt: 'p' }, event).title).toBe('Fix: TypeError');
    expect(eventRunTitle({ triggers: [titled, nightly] }, titled)).toBe(FIX_ERRORS_TITLE);
    expect(eventRunTitle({ triggers: [titled, nightly] }, nightly)).toBeUndefined();
    expect(eventRunTitle({ triggers: [titled, nightly] })).toBe(FIX_ERRORS_TITLE);
    expect(eventRunTitle({ triggers: [titled, { ...errors, title: 'Other {{x}}' }] })).toBeUndefined();
  });

  it('is a run\'s title only on a trigger that starts runs', async () => {
    expect(await validateTriggers([{ ...errors, title: FIX_ERRORS_TITLE }])).toEqual([]);
    expect(await validateTriggers([{ ...errors, title: 42 as unknown as string }])).toEqual([expect.stringMatching(/`title` is a run's title/)]);
    expect(await validateFollowUpTriggers([{ ...errors, id: 'f', title: 'X' }])).toEqual([expect.stringMatching(/takes no `title`/)]);
  });
});

describe('tasks saved before', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

  it('move a template title to their event triggers once, named by their store item, else automatically', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-titles-'));
    dirs.push(dir);
    const file = path.join(dir, 'karmax.db');
    let store = await Store.create(file);
    const projectId = (await store.createProject('P')).id;
    const make = (title: string, params: Record<string, unknown>) =>
      store.createTask({ projectId, title, workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'Deploy the pushed commit', ...params } });
    const fixer = await make(FIX_ERRORS_TITLE, { repeatable: true, triggers: [errors], triggerState: 'armed', template: 'fix-errors' });
    const own = await make('Deploy {{ref}}', { repeatable: true, triggers: [errors], triggerState: 'armed' });
    const byHand = await make(FIX_ERRORS_TITLE, { template: 'fix-errors', runOf: fixer.id });
    const words = await make('Support {{var}} in templates', {});
    const rendered = await make('Fix: TypeError', { template: 'fix-errors', runOf: fixer.id });
    await store.kvDelete('migration:run-titles');
    await store.close();

    for (let boot = 0; boot < 2; boot++) {
      store = await Store.create(file);
      expect(await store.getTask(fixer.id)).toMatchObject({ title: 'Fix reported errors', titleManual: true,
        params: { triggers: [{ ...errors, title: FIX_ERRORS_TITLE }], triggerState: 'armed' } });
      expect(await store.getTask(own.id)).toMatchObject({ title: 'Deploy the pushed commit', titleManual: false,
        params: { triggers: [{ ...errors, title: 'Deploy {{ref}}' }] } });
      // A run made by hand from the store's series had no event to fill it: it is named as the series.
      expect((await store.getTask(byHand.id))!.title).toBe('Fix reported errors');
      expect((await store.getTask(words.id))!.title).toBe('Support {{var}} in templates');
      expect((await store.getTask(rendered.id))!.title).toBe('Fix: TypeError');
      await store.close();
    }
  });
});
