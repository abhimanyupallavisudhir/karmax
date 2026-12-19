import { afterAll, expect, it } from 'vitest';
import { closeConsoleBrowser, consolePage } from './helpers/console-page.js';
import { MANIFESTS } from '../src/contrib/manifests.js';
import { conversationAsks } from '../src/domain/task-asks.js';

afterAll(closeConsoleBrowser);

/**
 * A CI failure landing could not settle by itself (#1140; wiki
 * reviews/2026-10-12-github-landing GL-7): the hold says what failed and
 * whether it is the change's fault, links the run, and offers Retry CI, Send
 * to the agent and Cancel. No log in the text.
 */
const run = 'https://github.com/acme/widgets/actions/runs/13401';
const record = { id: 'fixture', projectId: 'p1', workflow: 'software-dev', workflowVersion: '1.29.0', title: 'Stream Claude histories over 512 MiB', params: { prompt: 'Fix' } };
const view = {
  taskId: 'fixture', title: record.title, workflow: 'software-dev', stage: 'merge', status: 'waiting', agents: {}, updatedAt: 1710000000000,
  messages: [{ id: 'm1', role: 'user', text: 'Stream Claude histories over 512 MiB instead of reading them into one string.', ts: 1 }],
  prs: [{ repo: 'widgets', slug: 'acme/widgets', number: 1034, url: 'https://github.com/acme/widgets/pull/1034', state: 'open' }],
  actions: [
    { name: 'confirm', kind: 'signal', label: 'Confirm', enabled: true },
    { name: 'repairCi', kind: 'signal', label: 'Send to the agent', enabled: true },
    { name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, args: [{ name: 'text', type: 'text', label: 'Message', required: true }] },
    { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true },
  ],
  waitingFor: { kind: 'human', audience: ['@creator'], reason: 'ci', summary: 'CI keeps failing on GitHub’s side',
    detail: `Installing system packages failed: Ubuntu’s package mirror did not answer. Not this change: it failed before any of its code ran. It failed 4 times in a row, with automatic reruns in between.\n\nRun: ${run}` },
} as Record<string, unknown>;
// Its Needs-you item, as the server lists the hold (KarmaxApi.listTodos: the wait said by no message).
view.todos = { items: conversationAsks(view as never).map((ask) => ({ ...ask, section: 'you', owner: 'you', mayDecide: true, open: true })) };

it('holds a CI failure in plain words, with Retry CI, Send to the agent and Cancel', async () => {
  const ui = await consolePage({ api: (call) => {
    const path = call.path.split('?')[0]!;
    if (path === '/api/tasks/fixture') return view;
    if (path === '/api/tasks/fixture/attempts') return null;
    if (path === '/api/tasks/fixture/signal') return {};
    if (path === '/api/tasks/fixture/events') return { events: [], turns: [], seq: 0 };
    if (path.endsWith('/tasks')) return [record];
    if (path.includes('explanation-settings')) return { effective: { enabled: false } };
    return [];
  } });
  try {
    await ui.run(`(async () => {
      S.schema = ${JSON.stringify(MANIFESTS)};
      S.tasks = [${JSON.stringify(record)}];
      S.projects = [{ id: 'p1', slug: 'project', name: 'Project', organizationId: 'o1', config: {} }];
      S.projectId = 'p1'; S.organizationId = 'o1'; S.organizations = [{ id: 'o1', slug: 'org', name: 'Org' }];
      S.meta = { workflows: [] };
      await openTask('fixture', 'checkin');
    })()`);
    const actions = ui.page.locator('#tp-foot .actions');
    await actions.waitFor();
    const buttons = await actions.locator('button').evaluateAll((all) => all.map((button) => button.getAttribute('data-label')));
    expect(buttons).toEqual(['Retry CI', 'Send to the agent', 'Cancel']);
    expect(await actions.locator('[data-act="confirm"]').getAttribute('title')).toBe('Run the failed CI jobs again.');
    const body = await ui.page.locator('body').innerText();
    // Said by no message, the hold is its Needs-you item, shown as the task opens (no second card in the conversation).
    const item = ui.page.locator('.todo-item[data-todo-id="question:wait"]').first();
    await item.waitFor();
    expect(await item.locator('.todo-text').innerText()).toBe('Installing system packages failed: Ubuntu’s package mirror did not answer.');
    // Opened, its whole text: in the Status tab.
    await item.locator('[data-todo-open="question:wait"]').click();
    await expect.poll(() => ui.page.locator('body').innerText()).toContain('Not this change: it failed before any of its code ran.');
    expect(await ui.page.locator('.input-request').count()).toBe(0);
    expect(body).not.toContain('Authorize GitHub merge');
    const link = ui.page.locator(`a[href="${run}"]`).first();
    await link.waitFor();
    await ui.page.setViewportSize({ width: 1100, height: 800 });
    if (process.env.KARMAX_SHOT) await ui.page.screenshot({ path: process.env.KARMAX_SHOT });

    // Send to the agent is the workflow's own action, so the API (and agents) can press it too.
    await actions.locator('[data-act="repairCi"]').click();
    await expect.poll(() => ui.calls.filter((call) => call.path === '/api/tasks/fixture/signal').map((call) => call.body))
      .toEqual([{ signal: 'repairCi' }]);
  } finally {
    await ui.close();
  }
});

it('says who is fixing a failure the target shares, linked, with the rest in its tooltip', async () => {
  const url = '/org/project/tasks/1151';
  const waiting = { ...view, actions: [{ name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true, danger: true }],
    waitingFor: { kind: 'github', summary: 'Waiting for master: #1151 is fixing it', repairTask: { id: 'task_repair', num: 1151, url },
      detail: `Tests failed: tests/a.test.ts. Not this change: master fails the same way. Waiting for "master": [#1151](${url}) is fixing it.` } };
  const ui = await consolePage({ api: (call) => {
    const path = call.path.split('?')[0]!;
    if (path === '/api/tasks/fixture') return waiting;
    if (path === '/api/tasks/fixture/attempts') return null;
    if (path === '/api/tasks/fixture/events') return { events: [], turns: [], seq: 0 };
    if (path.endsWith('/tasks')) return [record];
    if (path.includes('explanation-settings')) return { effective: { enabled: false } };
    return [];
  } });
  try {
    await ui.run(`(async () => {
      S.schema = ${JSON.stringify(MANIFESTS)};
      S.tasks = [${JSON.stringify(record)}];
      S.projects = [{ id: 'p1', slug: 'project', name: 'Project', organizationId: 'o1', config: {} }];
      S.projectId = 'p1'; S.organizationId = 'o1'; S.organizations = [{ id: 'o1', slug: 'org', name: 'Org' }];
      S.meta = { workflows: [] };
      await openTask('fixture', 'checkin');
    })()`);
    const notice = ui.page.locator('.wait-notice');
    await notice.waitFor();
    expect(await notice.innerText()).toBe('Waiting for master: #1151 is fixing it');
    expect(await notice.locator('a').getAttribute('href')).toBe(url);
    expect(await notice.locator('a').innerText()).toBe('#1151');
    expect(await notice.getAttribute('title')).toBe('Tests failed: tests/a.test.ts. Not this change: master fails the same way. Waiting for "master": #1151 is fixing it.');
    await ui.page.setViewportSize({ width: 1100, height: 800 });
    if (process.env.KARMAX_SHOT_WAIT) await ui.page.screenshot({ path: process.env.KARMAX_SHOT_WAIT });
  } finally {
    await ui.close();
  }
});
