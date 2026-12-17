import { afterAll, describe, expect, it } from 'vitest';
import { closeConsoleBrowser, consolePage, type ApiCall } from './helpers/console-page.js';

afterAll(closeConsoleBrowser);

// A turn parked for a model login: the server offers Check again (the `retry`
// action) in the footer; the same button sits beside the wait's Manage accounts.
const WAITING = { taskId: 'task', projectId: 'project', stage: 'do', status: 'waiting',
  waitingFor: { kind: 'account', provider: 'openrouter', reason: 'login', detail: 'No openrouter credential — add one, or stop this agent' },
  actions: [{ name: 'retry', kind: 'signal', label: 'Check again', enabled: true }, { name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true }],
  transcripts: [{ role: 'do', messages: [{ role: 'user', text: 'Summarise the report.' }] }] };
const FOUND = { ...WAITING, status: 'active', waitingFor: undefined, actions: [{ name: 'cancel', kind: 'signal', label: 'Cancel', enabled: true }] };

async function taskPage(after: () => unknown) {
  const signals: unknown[] = [];
  const ui = await consolePage({ path: '/org/web/tasks/1', api: ({ method, path, body }: ApiCall) => {
    if (method === 'POST' && path === '/api/tasks/task/signal') { signals.push(body); return {}; }
    if (method === 'GET' && path === '/api/tasks/task?messages=1') return after();
    if (path.startsWith('/api/search')) return { total: 0, counts: {}, items: [] };
    return undefined;
  } });
  await ui.run(`
    Object.assign(S, { user: { id: 'owner' }, organizations: [{ id: 'o', name: 'Org', slug: 'org' }], organizationId: 'o',
      projects: [{ id: 'project', name: 'Web', slug: 'web', organizationId: 'o' }], projectId: 'project',
      taskEvents: [], sessions: {}, meta: {}, selected: 'task', taskTab: 'checkin' });
    S.view = ${JSON.stringify(WAITING)};
    refreshTasks = async () => {};
    refreshTask = async () => { S.view = await api('/api/tasks/task?messages=1'); renderTaskPage(); };
    renderTaskPage = () => { patchTaskPage(document.getElementById('main'), checkinTab(S.view)); wireActions(S.view); };
    installAccountRecheck(); // boot installs it with the shell listeners
    renderTaskPage();`);
  return { ui, signals };
}

describe('Check again beside a needs-account wait', () => {
  it('sits right after Manage accounts, sends the footer’s retry, and says when the account is still missing', async () => {
    const { ui, signals } = await taskPage(() => WAITING);
    const notice = ui.page.locator('#main .wait-notice');
    expect(await notice.innerText()).toMatch(/^Needs an OpenRouter account · No OpenRouter account — add one, or stop this agent\s*Manage accounts\s*Check again$/);
    // Beside the link, in the same row of actions.
    expect(await notice.locator('a.setup-fix + button.setup-fix').innerText()).toBe('Check again');
    expect(await notice.locator('a.setup-fix').getAttribute('href')).toBe('/org/settings#settings-agents');

    const button = notice.getByRole('button', { name: 'Check again' });
    await button.click();
    // Progress, in this button and the footer's alike.
    await expect.poll(() => notice.locator('button.setup-fix').innerText()).toBe('Checking…');
    expect(await notice.locator('button.setup-fix').isDisabled()).toBe(true);
    expect(await ui.page.locator('#tp-foot [data-act="retry"]').innerText()).toMatch(/^Checking…/);
    // The same action as the footer's: the task's retry signal.
    expect(signals).toEqual([{ signal: 'retry' }]);
    // It ends: still missing, said in a word beside the button, ready to check again.
    await expect.poll(() => notice.innerText(), { timeout: 8_000 }).toMatch(/Manage accounts\s*Check again\s*Still missing$/);
    expect(await notice.locator('button.setup-fix').isEnabled()).toBe(true);
    expect(await ui.page.locator('#tp-foot [data-act="retry"]').innerText()).toMatch(/^Check again/);
    expect(ui.errors).toEqual([]);
    await ui.close();
  });

  it('clears the wait when the account is found, and the footer’s Check again does the same', async () => {
    let view: unknown = WAITING;
    const { ui, signals } = await taskPage(() => view);
    view = FOUND;
    await ui.page.locator('#tp-foot [data-act="retry"]').click();
    expect(signals).toEqual([{ signal: 'retry' }]);
    await expect.poll(() => ui.page.locator('#main .wait-notice').count()).toBe(0);
    expect(await ui.page.locator('#tp-foot [data-act="retry"]').count()).toBe(0);
    expect(ui.errors).toEqual([]);
    await ui.close();
  });

  it('is offered only where the server offers Check again', async () => {
    const ui = await consolePage({ path: '/org/workspace' });
    await ui.run(`S.organizations = [{ id: 'o', name: 'Org', slug: 'org' }]; S.organizationId = 'o'`);
    const buttons = (view: unknown) => ui.run<string[]>(`(() => { document.getElementById('main').innerHTML = conversationWaitNotice(${JSON.stringify(view)});
      return [...document.querySelectorAll('#main .wait-notice .btn')].map((b) => b.textContent); })()`);
    expect(await buttons(WAITING)).toEqual(['Manage accounts', 'Check again']);
    // Quota: beside Add a login, as a limit may lift early.
    expect(await buttons({ ...WAITING, waitingFor: { kind: 'account', provider: 'claude', reason: 'quota', earliestResetAt: Date.now() + 3_600_000 } }))
      .toEqual([expect.stringMatching(/login/i), 'Check again']);
    // No retry action (held back, or a person who may not act): no button.
    expect(await buttons({ ...WAITING, actions: [] })).toEqual(['Manage accounts']);
    expect(await buttons({ ...WAITING, waitingFor: { kind: 'account', provider: 'claude', reason: 'held' }, actions: [] })).toEqual(['Skip the queue']);
    await ui.close();
  });
});
