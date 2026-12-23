import { expect, it } from 'vitest';
import { task } from '../src/cli/commands/tasks.js';
import type { Api } from '../src/cli/api.js';
import type { Output } from '../src/cli/util.js';

// `tavya task confirm` lands one attempt (SPEC §13.1): a number goes to the server
// as the number, which confirms the attempt in Review or names them when several
// are; `--attempt n` names one; a task id (or the workspace's own task) is that attempt.

const project = { id: 'proj_site', name: 'site', organizationId: 'org_personal' };
function fakeApi() {
  const posts: string[] = [];
  const api = {
    server: 'https://tavya.test', switchable: false,
    async get(route: string) {
      if (route === `/api/projects/${project.id}`) return project;
      if (route.startsWith(`/api/projects/${project.id}/tasks/by-num/12`)) return { id: route.includes('attempt=2') ? 'task_two' : 'task_one' };
      if (route.startsWith('/api/tasks/task_')) return { id: route.split('/')[3], projectId: project.id, num: 12 };
      throw new Error(`unexpected GET ${route}`);
    },
    async post(route: string) { posts.push(route); return {}; },
  } as unknown as Api;
  return { api, posts };
}
const out = { json: false, quiet: true, info() {}, warn() {}, result() {} } as unknown as Output;

it('a Confirm by number goes as the number, with --attempt when given', async () => {
  const { api, posts } = fakeApi();
  await task(api, ['confirm', `${project.id}#12`], out, {});
  await task(api, ['confirm', `${project.id}#12`], out, { attempt: '2' });
  await task(api, ['cancel', `${project.id}#12`], out, {});
  await task(api, ['confirm', 'task_two'], out, {});
  expect(posts).toEqual([
    `/api/tasks/12/signal?projectId=${project.id}`,
    `/api/tasks/12/signal?projectId=${project.id}&attempt=2`,
    '/api/tasks/task_one/signal',
    '/api/tasks/task_two/signal',
  ]);
  await expect(task(api, ['confirm', `${project.id}#12`], out, { attempt: 'x' })).rejects.toThrow(/attempt number/);
});
