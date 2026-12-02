import { afterEach, expect, it } from 'vitest';
import { cliFixture } from './helpers/cli-fixture.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// `tavya bookmark` (wiki features/bookmarks): a task's bookmarked messages from
// a terminal, through the same routes the console uses.
it('lists, adds, shows and removes a task\'s bookmarks', async () => {
  const f = await cliFixture(cleanups);
  const task = await f.store.createTask({ projectId: f.project.id, title: 'Ship', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'p' } });
  await f.store.numberTask(task.id);
  await f.store.saveView(task.id, { taskId: task.id, title: 'Ship', workflow: 'software-dev', stage: 'do', status: 'active', actions: [], state: {}, updatedAt: 1,
    messages: [{ id: 'm0', role: 'user', text: 'p', ts: 1_700_000_000_000 }, { id: 'a1', role: 'agent', text: '## Report\n\nAll **green**.', ts: 1_764_547_200_000 }] } as any);
  const ref = `${f.project.id}#${(await f.store.getTask(task.id))?.num}`;
  expect((await f.tavya(f.laptop, ['bookmark', ref])).stdout).toBe('No bookmarks.\n');
  const added = await f.tavya(f.laptop, ['bookmark', 'add', ref, 'a1']);
  expect(added.code, added.stderr).toBe(0);
  expect(added.stdout).toBe('Bookmarked a1.\n');
  expect((await f.tavya(f.laptop, ['bookmark', ref])).stdout).toMatch(/^a1\s+2025-12-01 00:00\s+Agent\s+Report All green\.\n$/);
  expect((await f.tavya(f.laptop, ['bookmark', 'show', ref, 'a1'])).stdout).toMatch(/^Agent · 2025-12-01 00:00\n\n## Report\n\nAll \*\*green\*\*\.\n\nOpen: http\S+\/tasks\/\d+#message-a1\n$/);
  expect(JSON.parse((await f.tavya(f.laptop, ['bookmark', ref, '--json'])).stdout)[0]).toMatchObject({ messageId: 'a1', role: 'do', mine: true });
  const viewer = await f.tavya(f.laptop, ['bookmark', 'add', ref, 'm0'], { token: f.viewer });
  expect(viewer.code).not.toBe(0);
  expect(viewer.stderr).toContain('task:conversation:message');
  expect((await f.tavya(f.laptop, ['bookmark', 'rm', ref, 'a1'])).stdout).toBe('Removed the bookmark on a1.\n');
  expect((await f.tavya(f.laptop, ['bookmark', 'rm', ref, 'a1'])).stdout).toBe('a1 was not bookmarked.\n');
});
