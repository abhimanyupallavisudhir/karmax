import { expect, it } from 'vitest';
import { task } from '../src/cli/commands/tasks.js';
import type { Api } from '../src/cli/api.js';
import type { Output } from '../src/cli/util.js';

// `tavya task finish` (formerly `confirm`, still accepted) lands one attempt (SPEC §13.1):
// a number goes to the server as the number, which finishes the attempt in Review or
// names them when several are; `--attempt n` names one; a task id (or the workspace's
// own task) is that attempt.

const project = { id: 'proj_site', name: 'site', organizationId: 'org_personal' };
function fakeApi() {
  const posts: string[] = [];
  const signals: unknown[] = [];
  const api = {
    server: 'https://tavya.test', switchable: false,
    async get(route: string) {
      if (route === `/api/projects/${project.id}`) return project;
      if (route.startsWith(`/api/projects/${project.id}/tasks/by-num/12`)) return { id: route.includes('attempt=2') ? 'task_two' : 'task_one' };
      if (route.startsWith('/api/tasks/task_')) return { id: route.split('/')[3], projectId: project.id, num: 12 };
      throw new Error(`unexpected GET ${route}`);
    },
    async post(route: string, body?: { signal?: string }) { posts.push(route); signals.push(body?.signal); return {}; },
  } as unknown as Api;
  return { api, posts, signals };
}
const out = { json: false, quiet: true, info() {}, warn() {}, result() {} } as unknown as Output;

it('a Finish by number goes as the number, with --attempt when given', async () => {
  const { api, posts, signals } = fakeApi();
  await task(api, ['finish', `${project.id}#12`], out, {});
  await task(api, ['finish', `${project.id}#12`], out, { attempt: '2' });
  await task(api, ['cancel', `${project.id}#12`], out, {});
  await task(api, ['confirm', 'task_two'], out, {});
  expect(posts).toEqual([
    `/api/tasks/12/signal?projectId=${project.id}`,
    `/api/tasks/12/signal?projectId=${project.id}&attempt=2`,
    '/api/tasks/task_one/signal',
    '/api/tasks/task_two/signal',
  ]);
  // Finish is the Review's own signal, `confirm` (the workflow's `finish` signal is a Cancel); its former name sends the same.
  expect(signals).toEqual(['confirm', 'confirm', 'cancel', 'confirm']);
  await expect(task(api, ['finish', `${project.id}#12`], out, { attempt: 'x' })).rejects.toThrow(/attempt number/);
});

it('says what it sent in the new word, whichever name was typed', async () => {
  const said: string[] = [];
  const told = { ...out, result: (_data: unknown, text: string) => { said.push(text); } } as unknown as Output;
  const { api } = fakeApi();
  await task(api, ['finish', 'task_one'], told, {});
  await task(api, ['confirm', 'task_one'], told, {});
  await task(api, ['cancel', 'task_one'], told, {});
  expect(said).toEqual(['Finish sent.', 'Finish sent.', 'Cancel sent.']);
});
