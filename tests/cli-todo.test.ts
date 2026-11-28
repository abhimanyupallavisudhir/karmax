import { afterEach, expect, it } from 'vitest';
import { cliFixture } from './helpers/cli-fixture.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// `tavya todo` (wiki features/task-todos): a task's to-do list from a terminal,
// through the same routes the console's card uses.
it('lists, adds, ticks and deletes a task\'s to-dos', async () => {
  const f = await cliFixture(cleanups);
  const task = await f.store.createTask({ projectId: f.project.id, title: 'Ship', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'p' } });
  await f.store.numberTask(task.id);
  const ref = `${f.project.id}#${(await f.store.getTask(task.id))?.num}`;
  const added = await f.tavya(f.laptop, ['todo', 'add', ref, 'Add the DNS record', '--you']);
  expect(added.code, added.stderr).toBe(0);
  const id = added.stdout.match(/^Added (td_\S+)\.$/m)?.[1];
  expect(id).toBeTruthy();
  const deploy = await f.tavya(f.laptop, ['todo', 'add', ref, 'Deploy', '--json']);
  expect(JSON.parse(deploy.stdout)).toMatchObject({ text: 'Deploy', owner: 'agent', mine: true });
  const listed = await f.tavya(f.laptop, ['todo', ref]);
  expect(listed.stdout).toMatch(new RegExp(`^\\[ \\]  you\\s+${id}\\s+Add the DNS record\\n\\[ \\]  agent\\s+td_\\S+\\s+Deploy\\n$`));
  expect((await f.tavya(f.laptop, ['todo', 'done', ref, id!])).stdout).toBe(`Ticked off ${id}.\n`);
  expect(JSON.parse((await f.tavya(f.laptop, ['todo', ref, '--json'])).stdout)[0]).toMatchObject({ id, done: true });
  expect((await f.tavya(f.laptop, ['todo', 'undo', ref, id!])).code).toBe(0);
  expect((await f.tavya(f.laptop, ['todo', 'rm', ref, id!])).stdout).toBe(`Deleted ${id}.\n`);
  const viewer = await f.tavya(f.laptop, ['todo', 'add', ref, 'Nope'], { token: f.viewer });
  expect(viewer.code).not.toBe(0);
  expect(viewer.stderr).toContain('task:conversation:message');
});
