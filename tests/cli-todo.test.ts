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
  expect(JSON.parse(deploy.stdout)).toMatchObject({ title: 'Deploy', owner: 'agent', mine: true });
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

it('writes bodies, reorders, and lists what the task waits on with where to answer it', async () => {
  const f = await cliFixture(cleanups);
  await f.store.setOrganizationMembership(f.project.organizationId!, 'alice', 'member');
  // Its wait asks its creator, the CLI's person (a wait naming nobody asks nobody: wiki features/permission-engine D11).
  const task = await f.store.createTask({ projectId: f.project.id, title: 'Ship', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'p' },
    createdBy: { kind: 'user', userId: 'alice' } });
  await f.store.numberTask(task.id);
  const num = (await f.store.getTask(task.id))?.num;
  const ref = `${f.project.id}#${num}`;
  const form = '```form\n{"title": "Which domain?", "fields": [{"name": "domain", "label": "Domain"}]}\n```';
  await f.store.saveView(task.id, { taskId: task.id, title: 'Ship', workflow: 'software-dev', stage: 'do', status: 'waiting',
    waitingFor: { kind: 'human', reason: 'input', detail: form }, messages: [{ id: 'a1', role: 'agent', text: form, ts: 2 }],
    actions: [], state: {}, updatedAt: Date.now() } as any);
  const first = await f.tavya(f.laptop, ['todo', 'add', ref, 'Check staging', '--body', 'At **staging.example.com**']);
  const a = first.stdout.match(/^Added (td_\S+)\.$/m)![1]!;
  const b = (await f.tavya(f.laptop, ['todo', 'add', ref, 'Check prod'])).stdout.match(/^Added (td_\S+)\.$/m)![1]!;
  expect((await f.tavya(f.laptop, ['todo', 'show', ref, a])).stdout).toBe('[ ] Check staging\n\nAt **staging.example.com**\n');
  expect((await f.tavya(f.laptop, ['todo', 'edit', ref, a, '--title', 'Check the staging site'])).code).toBe(0);
  expect((await f.tavya(f.laptop, ['todo', 'order', ref, b])).stdout).toBe('Reordered 1 item.\n');
  const listed = (await f.tavya(f.laptop, ['todo', ref])).stdout.split('\n');
  expect(listed[0]).toMatch(new RegExp(`^\\[ \\]  you\\s+form:a1:0\\s+Which domain\\? \\(question\\) http\\S+/tasks/${num}$`));
  expect(listed[1]).toMatch(new RegExp(`^\\[ \\]  agent\\s+${b}\\s+Check prod$`));
  expect(listed[2]).toMatch(new RegExp(`^\\[ \\]  agent\\s+${a}\\s+Check the staging site …$`));
  // Read-only: answered where it was asked; put aside with its own ✕.
  expect((await f.tavya(f.laptop, ['todo', 'done', ref, 'form:a1:0'])).stderr).toContain('answer it where it was asked');
  expect((await f.tavya(f.laptop, ['todo', 'dismiss', ref, 'form:a1:0'])).stdout).toBe('Put aside form:a1:0.\n');
  expect((await f.tavya(f.laptop, ['todo', ref])).stdout.split('\n')[0]).toMatch(/^\[-\]  you\s+form:a1:0/);
});
