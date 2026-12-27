import { afterEach, expect, it } from 'vitest';
import { cliFixture } from './helpers/cli-fixture.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

// `tavya task status` / `tavya todo` (wiki features/task-status): a task's Status
// card from a terminal, through the same routes the console's card uses.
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
  expect(listed.stdout).toMatch(new RegExp(`^Needs you\\s+\\[ \\]\\s+${id}\\s+Add the DNS record\\nAgent's work\\s+Not started\\s+td_\\S+\\s+Deploy\\n$`));
  expect((await f.tavya(f.laptop, ['todo', 'done', ref, id!])).stdout).toBe(`Done: ${id}.\n`);
  expect(JSON.parse((await f.tavya(f.laptop, ['todo', ref, '--json'])).stdout)[0]).toMatchObject({ id, done: true });
  expect((await f.tavya(f.laptop, ['todo', 'undo', ref, id!])).code).toBe(0);
  expect((await f.tavya(f.laptop, ['todo', 'rm', ref, id!])).stdout).toBe(`Deleted ${id}.\n`);
  const viewer = await f.tavya(f.laptop, ['todo', 'add', ref, 'Nope'], { token: f.viewer });
  expect(viewer.code).not.toBe(0);
  expect(viewer.stderr).toContain('task:conversation:message');
});

it('writes bodies, lists newest first, and lists what the task waits on with where to answer it', async () => {
  const f = await cliFixture(cleanups);
  await f.store.setOrganizationMembership(f.project.organizationId!, 'alice', 'member');
  // Its wait asks its creator, the CLI's person (a wait naming nobody asks nobody: wiki features/permission-engine D12).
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
  expect((await f.tavya(f.laptop, ['todo', 'show', ref, a])).stdout).toBe('Agent\'s work · Not started Check staging\n\nAt **staging.example.com**\n');
  expect((await f.tavya(f.laptop, ['todo', 'edit', ref, a, '--title', 'Check the staging site'])).code).toBe(0);
  // Newest first: the one just edited is on top; there is no hand-made order.
  expect((await f.tavya(f.laptop, ['todo', 'order', ref, b])).code).not.toBe(0);
  const listed = (await f.tavya(f.laptop, ['todo', ref])).stdout.split('\n');
  expect(listed[0]).toMatch(new RegExp(`^Needs you\\s+\\[ \\]\\s+form:a1:0\\s+Which domain\\? \\(question\\) http\\S+/tasks/${num}$`));
  expect(listed[1]).toMatch(new RegExp(`^Agent's work\\s+Not started\\s+${a}\\s+Check the staging site …$`));
  expect(listed[2]).toMatch(new RegExp(`^Agent's work\\s+Not started\\s+${b}\\s+Check prod$`));
  // Read-only: answered where it was asked; put aside with its own ✕.
  expect((await f.tavya(f.laptop, ['todo', 'done', ref, 'form:a1:0'])).stderr).toContain('answer it where it was asked');
  expect((await f.tavya(f.laptop, ['todo', 'dismiss', ref, 'form:a1:0'])).stdout).toBe('Put aside form:a1:0.\n');
  expect((await f.tavya(f.laptop, ['todo', ref])).stdout.split('\n')[0]).toMatch(/^Needs you\s+\[-\]\s+form:a1:0/);
});

it('`tavya task status`: sets a work status with its reason, marks what is seen per person, and the Now line', async () => {
  const f = await cliFixture(cleanups);
  const task = await f.store.createTask({ projectId: f.project.id, title: 'Ship', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'p' } });
  await f.store.numberTask(task.id);
  const ref = `${f.project.id}#${(await f.store.getTask(task.id))?.num}`;
  const added = await f.tavya(f.laptop, ['task', 'status', 'add', ref, 'Dark mode']);
  expect(added.code, added.stderr).toBe(0);
  const id = added.stdout.match(/^Added (td_\S+)\.$/m)![1]!;
  // Dropped needs a reason; with one it is set.
  expect((await f.tavya(f.laptop, ['task', 'status', 'set', ref, id, 'dropped'])).stderr).toContain('give the reason in note');
  expect((await f.tavya(f.laptop, ['task', 'status', 'set', ref, id, 'dropped', '--note', 'Not needed after all'])).stdout).toBe(`${id}: Dropped.\n`);
  const note = await f.tavya(f.laptop, ['task', 'status', 'add', ref, 'How it is stored', '--info', '--body', 'In **task_todos**.']);
  const info = note.stdout.match(/^Added (td_\S+)\.$/m)![1]!;
  // Your own items are seen by you as you write them? No: seen is marked, by the reader, explicitly.
  const before = JSON.parse((await f.tavya(f.laptop, ['task', 'status', ref, '--json'])).stdout) as Array<{ id: string; unseen?: boolean }>;
  expect(before.find((item) => item.id === info)?.unseen).toBe(true);
  const seen = await f.tavya(f.laptop, ['task', 'status', 'seen', ref, '--all']);
  expect(seen.stdout, seen.stderr).toBe('Marked 2 seen.\n');
  const after = JSON.parse((await f.tavya(f.laptop, ['task', 'status', ref, '--json'])).stdout) as Array<{ id: string; unseen?: boolean }>;
  expect(after.filter((item) => item.unseen)).toEqual([]);
  expect((await f.tavya(f.laptop, ['task', 'status', 'now', ref, 'Reading the logs'])).stdout).toBe('Now: Reading the logs\n');
  expect((await f.tavya(f.laptop, ['task', 'status', ref])).stdout.split('\n')[0]).toBe('Now: Reading the logs');
  // `tavya status` stays the workspace's; the card is `tavya task status` (or `tavya todo`).
  expect((await f.tavya(f.laptop, ['todo', ref])).stdout).toContain('Dark mode — Not needed after all');
  // --by names the task doing it (wiki features/task-status § Work that ends by itself).
  const docs = await f.store.createTask({ projectId: f.project.id, title: 'Docs', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'd' } });
  await f.store.numberTask(docs.id);
  const linked = await f.tavya(f.laptop, ['task', 'status', 'set', ref, id, 'working', '--by', `#${(await f.store.getTask(docs.id))?.num}`]);
  expect(linked.stdout, linked.stderr).toBe(`${id}: Working.\n`);
  expect(JSON.parse((await f.tavya(f.laptop, ['task', 'status', 'show', ref, id, '--json'])).stdout)).toMatchObject({ task: docs.id, status: 'working' });
});
