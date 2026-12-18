import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { assemblePrompt } from '../src/agent/prompt.js';
import { consoleOrigin, messageAnchor, organizationPath, projectPath, taskPath } from '../src/domain/console-links.js';
import { taskUrl } from '../src/cli/commands/tasks.js';
import { parseRef, resolveTarget } from '../src/cli/refs.js';
import { queuedTaskReply } from '../src/platform/platform-request.js';

describe('console links', () => {
  const organization = { name: 'Acme Corp', slug: 'acme' };
  const project = { name: 'Web Site' };

  it('build the paths the console router reads', () => {
    expect(organizationPath(organization)).toBe('/acme');
    expect(organizationPath({ name: 'Acme Corp' })).toBe('/acme-corp');
    expect(projectPath(project, organization)).toBe('/acme/web-site');
    expect(projectPath(project)).toBe('/projects/web-site');
    expect(taskPath({ id: 'task_1', num: 12 }, project, organization)).toBe('/acme/web-site/tasks/12');
    expect(taskPath({ id: 'task_1' }, project, organization)).toBe('/acme/web-site/tasks/task_1');
    // The CLI reads the same address back.
    expect(parseRef(`https://tavya.io${taskPath({ id: 'task_1', num: 12 }, project, organization)}`))
      .toEqual({ server: 'https://tavya.io', organization: 'acme', project: 'web-site', task: '12' });
  });

  it('name a task by its number, and spell out only a chosen tab and another attempt', () => {
    expect(taskPath({ id: 'task_1', num: 12 }, project, organization, 'parameters')).toBe('/acme/web-site/tasks/12/parameters');
    expect(taskPath({ id: 'task_1', num: 12 }, project, organization, 'status')).toBe('/acme/web-site/tasks/12/status');
    expect(taskPath({ id: 'task_1', num: 12, attempt: 2 }, project, organization, 'timing')).toBe('/acme/web-site/tasks/12/timing?attempt=2');
    expect(taskPath({ id: 'task_1', attempt: 2 }, project, organization)).toBe('/acme/web-site/tasks/task_1');
  });

  it('are the same from the console, which makes every task link in one place', () => {
    const app = fs.readFileSync('web/app.js', 'utf8');
    const source = app.match(/^function taskAddress\([\s\S]*?^}/m)![0];
    const taskAddress = Function(`${source}; return taskAddress;`)() as (base: string, task: object, tab?: string) => string;
    for (const task of [{ id: 'task_1', num: 12 }, { id: 'task_1', num: 12, attempt: 2 }, { id: 'task_1' }, { id: 'task_1', attempt: 2 }])
      for (const tab of [undefined, 'status', 'parameters', 'timing'] as const)
        expect(taskAddress('/acme/web-site', task, tab)).toBe(taskPath(task, project, organization, tab));
    expect(taskAddress('/acme/web-site', { num: 12 }, 'checkin')).toBe('/acme/web-site/tasks/12');
    // A message on a task's page (wiki features/bookmarks), as the console builds and reads it.
    const hash = app.match(/^function messageHash\([\s\S]*?^}/m)![0];
    const parse = app.match(/^function parseMessageHash\([\s\S]*?^}/m)![0];
    const [messageHash, parseMessageHash] = Function(`${hash}; ${parse}; return [messageHash, parseMessageHash];`)() as [(role: string, id: string) => string, (hash: string) => unknown];
    for (const [role, id] of [['do', 'a12'], ['do', 'n0c9f3e1a-1111'], ['merge', 'm-in-3'], ['do', 'p-x y/z']]) {
      expect(messageHash(role!, id!)).toBe(messageAnchor(role!, id!));
      expect(parseMessageHash(messageAnchor(role!, id!))).toEqual({ role, messageId: id });
    }
    expect(messageAnchor('do', 'a12')).toBe('#message-a12');
    // Nothing else puts a task's address together: not the console, the server, nor the CLI.
    // (A task's Notes page, wiki path tasks/<num>/notes, is a wiki page, not a console address.)
    const built = (text: string) => text.split('\n').filter((line) => /(?:^|[^i])\/tasks\/\$\{|[`'"]tasks\/\$\{|\/checkin['"`]/.test(line)
      && !/\/api\/|\/v1\/tasks|refs\/tavya|notesPath =/.test(line));
    expect(built(app.replace(source, ''))).toEqual([]);
    const files = fs.readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts') && !file.endsWith('console-links.ts'));
    expect(files.flatMap((file) => built(fs.readFileSync(`src/${file}`, 'utf8')).map((line) => `${file}: ${line.trim()}`))).toEqual([]);
  });

  it('are the same from the CLI, which finds the number of a task named by its id and reads an attempt\'s address', async () => {
    const asked: string[] = [];
    const api = { get: async (path: string) => {
      asked.push(path);
      if (path === '/api/organizations') return [{ id: 'org_a', ...organization }];
      if (path === '/api/projects') return [{ id: 'proj_a', organizationId: 'org_a', ...project }];
      if (path === '/api/projects/proj_a') return { id: 'proj_a', organizationId: 'org_a', ...project };
      if (path === '/api/tasks/task_2/address') return { id: 'task_2', projectId: 'proj_a', num: 12, attempt: 2 };
      if (path === '/api/projects/proj_a/tasks/by-num/12?attempt=2') return { id: 'task_2' };
      throw new Error(`unexpected ${path}`);
    } } as any;
    const address = 'https://tavya.io/acme/web-site/tasks/12?attempt=2';
    for (const ref of ['https://tavya.io/acme/web-site/tasks/task_2/checkin', address]) {
      const target = await resolveTarget(api, ref);
      expect(target).toMatchObject({ taskId: 'task_2', taskNumber: 12, taskAttempt: 2 });
      expect(taskUrl('https://tavya.io', target)).toBe(address);
    }
    expect(taskUrl('https://tavya.io', await resolveTarget(api, 'task_2'), organization)).toBe(address);
  });

  it('are absolute at the installation\'s public address, else the gateway\'s', () => {
    expect(consoleOrigin({ KARMAX_PUBLIC_URL: 'https://tavya.io/' })).toBe('https://tavya.io');
    expect(consoleOrigin({ KARMAX_GATEWAY_URL: 'http://127.0.0.1:4505' })).toBe('http://127.0.0.1:4505');
    expect(consoleOrigin({})).toBe('');
  });

  it('reach every agent through its prompt, with or without a computer', () => {
    const links = { task: 'https://tavya.io/acme/web-site/tasks/7', project: 'https://tavya.io/acme/web-site', organization: 'https://tavya.io/acme' };
    const task = { taskId: 'task_7', projectId: 'proj_1', title: 'T', prompt: 'P', project: {} } as any;
    for (const kind of ['memory', 'none']) {
      const prompt = assemblePrompt({ profile: { id: 'p', provider: 'mock' } as any, role: 'do', task,
        world: { kind, root: '/w', branch: 'b', base: 'main' } as any, links });
      expect(prompt).toContain('Links: when you mention a task, project, Memory page, file or setting');
      expect(prompt).toContain('This task: https://tavya.io/acme/web-site/tasks/7.');
      expect(prompt).toContain('/settings#<card> (e.g. #project-environment, #project-secrets)');
      expect(prompt).toContain('another of its projects: https://tavya.io/acme/<project id>/… with the same paths.');
      // A wiki or Files link with no branch opens on the task's branch: agents need not add one.
      expect(prompt).toContain('opens on this task\'s branch until it lands (then on the default branch), so links to your own edits need no branch');
    }
  });

  it('queue_task names a started task by its number, which is how agents link it', () => {
    expect(queuedTaskReply({ id: 'task_a', num: 7, params: {} }, 'task_a')).toBe('started task_a (#7)');
    // A draft sub-task is numbered when it starts, at its parent's turn end: nothing to name yet.
    expect(queuedTaskReply({ id: 'task_b', parentTaskId: 'task_p', params: { draft: true } }, 'task_b'))
      .toBe("queued task_b: it starts when its parent task's agent ends its turn");
    expect(queuedTaskReply(undefined, 'task_c')).toBe('started task_c');
  });
});
