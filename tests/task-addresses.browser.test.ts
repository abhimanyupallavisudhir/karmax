// Owner, 2026-11-30: some tasks opened at /personal/nonvf/tasks/task_…/checkin
// instead of /personal/nonvf/tasks/2. A task has one address, its number: every
// way in lands on it, only a view someone chose is spelled out, another attempt
// is ?attempt=<n>, and an old link is rewritten in place.
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';

let browser: Browser, g: HostedGateway;
const PASSWORD = 'correct horse battery staple 42';

beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway();
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

it('a task opens at its number from everywhere, and old links are rewritten in place', async () => {
  const { organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.67', viewport: { width: 1400, height: 900 } });
  try {
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Website' });
    const other = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Docs' });
    const create = async (title: string, extra: Record<string, unknown> = {}) => {
      const task = await g.store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.27.0',
        params: { prompt: title }, ...extra } as any);
      await g.store.saveView(task.id, { taskId: task.id, title, workflow: 'software-dev', stage: 'review', status: 'waiting',
        state: {}, actions: [], editableParams: [], updatedAt: Date.now(),
        messages: [{ id: 'm0', role: 'user', text: title, ts: 1 }, { id: 'a1', role: 'agent', text: `${title}: ready.`, ts: 2 }] } as any);
      return (await g.store.getTask(task.id))!;
    };
    const main = await create('Build the page');
    const second = await create('Build the page', { intentId: main.intentId });
    const child = await create('Draw the logo', { parentTaskId: main.id });
    const fork = await create('Carry it on', { params: { prompt: 'Carry it on', 'agent:do': { resumeFrom: { taskId: main.id, role: 'do' } } } });
    // Archived: in no list the page holds, so only its id is known there.
    await g.store.patchTaskParams(child.id, { archived: true });
    await g.store.patchTaskParams(fork.id, { archived: true });

    const base = '/acme/website/tasks';
    const at = () => { const url = new URL(page.url()); return `${url.pathname}${url.search}${url.hash}`; };
    const shows = async (address: string, title: string) => {
      await page.locator('.tp-head h2', { hasText: title }).waitFor();
      await expect.poll(at).toBe(address);
      await page.waitForTimeout(250); // nothing that loads later changes it back
      expect(at()).toBe(address);
    };
    const fresh = async (path: string) => { await page.goto(`${g.url}${path}`); };
    const selectedAttempt = () => page.locator('.attempt-card.selected').innerText();

    await step('from the task list', async () => {
      await fresh('/acme/website?q=');
      await page.locator('.task-row', { hasText: 'Build the page' }).first().locator('a.row-link').click();
      await shows(`${base}/${main.num}`, 'Build the page');
    });

    await step('the tabs: Status and Parameters are spelled out, Chat never is; [ and ] cycle them, wrapping', async () => {
      expect(await page.locator('[data-tasktab="checkin"]').getAttribute('href')).toBe(`${base}/${main.num}`);
      expect(await page.locator('.tp-views [data-tasktab]').evaluateAll((els) => els.map((el) => (el as any).dataset.tasktab))).toEqual(['checkin', 'status', 'parameters']);
      expect(await page.locator('[data-tasktab="status"]').getAttribute('href')).toBe(`${base}/${main.num}/status`);
      await page.locator('[data-tasktab="parameters"]').click();
      await shows(`${base}/${main.num}/parameters`, 'Build the page');
      await page.locator('[data-tasktab="checkin"]').click();
      await shows(`${base}/${main.num}`, 'Build the page');
      await page.keyboard.press(']');
      await shows(`${base}/${main.num}/status`, 'Build the page');
      await page.locator('#status-tab').waitFor();
      await page.keyboard.press(']');
      await shows(`${base}/${main.num}/parameters`, 'Build the page');
      await page.keyboard.press(']');
      await shows(`${base}/${main.num}`, 'Build the page');
      await page.keyboard.press('[');
      await shows(`${base}/${main.num}/parameters`, 'Build the page');
      await page.keyboard.press('[');
      await shows(`${base}/${main.num}/status`, 'Build the page');
      await page.keyboard.press('[');
      await shows(`${base}/${main.num}`, 'Build the page');
    });

    await step('the Status tab: kept by a reload, and by Back and Forward through the task', async () => {
      await fresh(`${base}/${main.num}/status`);
      await page.locator('#tp-body[data-tab="status"] #status-tab').waitFor();
      await shows(`${base}/${main.num}/status`, 'Build the page');
      await page.reload();
      await page.locator('#tp-body[data-tab="status"] #status-tab').waitFor();
      await shows(`${base}/${main.num}/status`, 'Build the page');
      // Leave the task (←), then Back comes to it as it was, and Forward leaves again.
      await page.locator('#tp-back').click();
      await expect.poll(at).not.toContain(`/tasks/${main.num}`);
      await page.goBack();
      await page.locator('#tp-body[data-tab="status"] #status-tab').waitFor();
      await shows(`${base}/${main.num}/status`, 'Build the page');
      await page.goForward();
      await expect.poll(at).not.toContain(`/tasks/${main.num}`);
      await page.goBack();
      await shows(`${base}/${main.num}/status`, 'Build the page');
    });

    await step('its sub-tasks and forks', async () => {
      const sub = page.locator('.subtask-row', { hasText: 'Draw the logo' });
      expect(await sub.getAttribute('href')).toBe(`${base}/${child.num}`);
      await sub.click();
      await shows(`${base}/${child.num}`, 'Draw the logo');
      await page.locator('.tp-parent').click();
      await shows(`${base}/${main.num}`, 'Build the page');
      const forked = page.locator('.fork-row', { hasText: 'Carry it on' });
      expect(await forked.getAttribute('href')).toBe(`${base}/${fork.num}`);
      await forked.click();
      await shows(`${base}/${fork.num}`, 'Carry it on');
    });

    await step('its attempts, by clicking, by key, on a reload and in another view', async () => {
      await fresh(`${base}/${main.num}`);
      await page.locator(`.attempt-card[data-attempt-select="${second.id}"]`).click();
      await shows(`${base}/${main.num}?attempt=2`, 'Build the page');
      await expect.poll(selectedAttempt).toContain('Attempt 2');
      await page.locator('[data-tasktab="parameters"]').click();
      await shows(`${base}/${main.num}/parameters?attempt=2`, 'Build the page');
      await page.reload();
      await shows(`${base}/${main.num}/parameters?attempt=2`, 'Build the page');
      await expect.poll(selectedAttempt).toContain('Attempt 2');
      await page.keyboard.press('{');
      await shows(`${base}/${main.num}/parameters?attempt=1`, 'Build the page');
      await expect.poll(selectedAttempt).toContain('Attempt 1');
    });

    await step('making another attempt the principal keeps the page on its own, and its address', async () => {
      await fresh(`${base}/${main.num}`);
      await page.locator(`[data-attempt-principal="${second.id}"]`).click();
      await shows(`${base}/${main.num}?attempt=1`, 'Build the page');
      await expect.poll(selectedAttempt).toContain('Attempt 1');
      await g.store.setPrincipalAttempt(main.id);
    });

    await step('a new attempt, a draft', async () => {
      await fresh(`${base}/${main.num}`);
      await page.locator('#add-attempt').click();
      await page.locator('#tf-page .tf-head [aria-current="true"]', { hasText: 'Attempt 3' }).waitFor();
      expect(at()).toBe(`${base}/${main.num}?attempt=3`);
      await page.locator('#tf-page .tf-head [data-attempt-select]', { hasText: 'Attempt 2' }).click();
      await shows(`${base}/${main.num}?attempt=2`, 'Build the page');
    });

    // Each in its own tab, so its history holds only what the test did.
    const inTab = async (run: (tab: typeof page) => Promise<void>) => {
      const tab = await context.newPage();
      tab.on('pageerror', (error) => errors.push(error.message));
      try { await run(tab); } finally { await tab.close(); }
    };
    const opened = async (tab: typeof page, address: string, title: string) => {
      await tab.locator('.tp-head h2', { hasText: title }).waitFor();
      await tab.locator('#tp-body').waitFor();
      await expect.poll(() => tab.url()).toBe(`${g.url}${address}`);
    };
    // Followed as a link in the page or a notification is: no reload, one entry, and Back works.
    const inPlace = (path: string, address: string, title: string) => inTab(async (tab) => {
      const list = `${g.url}/acme/website?q=`;
      await tab.goto(list);
      await tab.locator('.task-row').first().waitFor();
      const before = await tab.evaluate((href) => {
        const { document, history } = globalThis as any;
        (globalThis as any).sameDocument = true;
        const entries = history.length;
        const link = Object.assign(document.createElement('a'), { href });
        link.dataset.spa = '';
        document.body.append(link);
        link.click();
        link.remove();
        return entries;
      }, path);
      await opened(tab, address, title);
      expect(await tab.evaluate(() => [(globalThis as any).sameDocument, (globalThis as any).history.length])).toEqual([true, before + 1]);
      await tab.goBack();
      await expect.poll(() => tab.url()).toBe(list);
      expect(await tab.evaluate(() => (globalThis as any).sameDocument)).toBe(true);
    });

    const old: Array<[string, string, string, string]> = [
      ['an id', `${base}/${main.id}`, `${base}/${main.num}`, 'Build the page'],
      ['an id on Chat', `${base}/${main.id}/checkin`, `${base}/${main.num}`, 'Build the page'],
      ['a number on Chat', `${base}/${main.num}/checkin`, `${base}/${main.num}`, 'Build the page'],
      ['a former tab of Chat', `${base}/${main.num}/approvals`, `${base}/${main.num}`, 'Build the page'],
      ['an id on Parameters', `${base}/${main.id}/parameters`, `${base}/${main.num}/parameters`, 'Build the page'],
      ['an id of a task in no list', `${base}/${child.id}/checkin`, `${base}/${child.num}`, 'Draw the logo'],
      ['an id of another attempt', `${base}/${second.id}/checkin`, `${base}/${main.num}?attempt=2`, 'Build the page'],
      ['an id under another project', `/acme/${other.name.toLowerCase()}/tasks/${child.id}/checkin`, `${base}/${child.num}`, 'Draw the logo'],
      ['an address from before organizations', `/projects/website/tasks/${main.id}/checkin`, `${base}/${main.num}`, 'Build the page'],
      ['an explicit Parameters', `${base}/${main.num}/parameters`, `${base}/${main.num}/parameters`, 'Build the page'],
      ['an id on Status', `${base}/${main.id}/status`, `${base}/${main.num}/status`, 'Build the page'],
    ];
    for (const [what, path, address, title] of old) {
      await step(`${what}, followed in the page`, () => inPlace(path, address, title));
      await step(`${what}, opened by the browser`, () => inTab(async (tab) => {
        let loads = 0;
        tab.on('load', () => { loads++; });
        await tab.goto(`${g.url}${path}`);
        await opened(tab, address, title);
        expect([loads, await tab.evaluate(() => (globalThis as any).history.length)]).toEqual([1, 2]); // about:blank, then this
      }));
    }

    await step('the bare address goes back to Chat from Parameters, as a notification\'s link must', async () => {
      await fresh(`${base}/${main.num}/parameters`);
      await page.locator('#tp-body[data-tab="parameters"]').waitFor();
      await page.evaluate((href) => {
        const { document } = globalThis as any;
        const link = Object.assign(document.createElement('a'), { href });
        link.dataset.spa = '';
        document.body.append(link);
        link.click();
      }, `${base}/${main.num}`);
      await page.locator('#tp-body[data-tab="checkin"]').waitFor();
      await shows(`${base}/${main.num}`, 'Build the page');
    });

    await step('a draft keeps its id, its only name, until it has a number', async () => {
      const draft = await consoleRequest(context, g.url, 'POST', `/api/projects/${project.id}/tasks`,
        { workflow: 'software-dev', params: { prompt: 'Later' }, draft: true });
      await fresh(`${base}/${draft.id}/checkin`);
      await page.locator('#tf-page .tf-head').waitFor();
      await expect.poll(at).toBe(`${base}/${draft.id}`);
    });

    await step('the API says where a task is, by its id', async () => {
      const read = (id: string) => consoleRequest(context, g.url, 'GET', `/api/tasks/${id}/address`);
      expect(await read(main.id)).toEqual({ id: main.id, projectId: project.id, num: main.num, path: `${base}/${main.num}` });
      expect(await read(second.id)).toEqual({ id: second.id, projectId: project.id, num: main.num, attempt: 2,
        path: `${base}/${main.num}?attempt=2` });
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 180_000);
