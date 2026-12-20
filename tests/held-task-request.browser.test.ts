// tavya #1089 (2026-11-28): an agent created a task asking for more authority
// than it held, so the task waited for approval. For three days its row said
// only "Waiting for approval", in every list: the request was drawn on started
// tasks' rows alone, so its owner never saw what it asked, nor could answer it
// there (the row's only button was Delete). Wherever a task that has not
// started appears, its request is on its row, answerable like any other's.
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, BrowserContext } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';
import { AuthorizationRequests } from '../src/platform/authorization-requests.js';

let browser: Browser, g: HostedGateway;
const PASSWORD = 'correct horse battery staple 42';
const shots = process.env.KARMAX_SCREENSHOT_DIR;
const FOR_ME = encodeURIComponent('for:me -is:archived');

beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway();
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

/** An organization whose task's agent (a developer, acting for its owner, as
 * #1060's did) creates tasks over the API as its create_task tool does. */
async function fixture(context: BrowserContext, name: string, email: string) {
  const { user, organization } = await g.owner({ name: email.split('@')[0]!, email, password: PASSWORD, organization: name });
  await signIn(context, g.url, email, PASSWORD);
  const create = (project: string) => consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: project });
  const project = await create('Website');
  const docs = await create('admin_docs');
  const release = await consoleRequest(context, g.url, 'POST', `/api/projects/${project.id}/tasks`,
    { workflow: 'software-dev', params: { prompt: 'Release' }, draft: true });
  await g.store.numberTask(release.id);
  const ceiling = (await g.authorization.profile('developer', project.id))!.capabilities;
  const { token } = await g.tokens.mint({ taskId: release.id, profileId: 'do', role: 'do', principal: `user:${user.id}`,
    projectIds: [project.id, docs.id], organizationId: organization.id, ceiling, grantorCaps: ceiling });
  /** Held: it asks for Maintainer in both projects, and would wait on the release. */
  const hold = async (prompt: string) => {
    const response = await fetch(`${g.url}/api/projects/${project.id}/tasks`, { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ workflow: 'just-do', title: prompt, holdForAuthorization: true, authorizationReason: 'It checks the docs of both.',
        params: { prompt, triggers: [{ kind: 'dependency', tasks: [release.id] }] },
        authorization: { level: 'maintainer', scope: 'projects', projectIds: [project.id, docs.id] } }) });
    const task: any = await response.json();
    expect(response.status, JSON.stringify(task)).toBe(200);
    expect(task.params).toMatchObject({ draft: true, _awaitingApproval: task.authorizationRequest.id });
    return task;
  };
  const num = async (id: string) => (await g.store.getTask(id))!.num;
  return { user, organization, project, docs, release, hold,
    question: async (id: string) => `Let #${await num(release.id)}'s agent start #${await num(id)} as Maintainer in Website and admin_docs?`,
    requests: new AuthorizationRequests(g.store, organization.id),
    get: (route: string) => consoleRequest(context, g.url, 'GET', route) };
}

it('shows a held task’s request on its row in every list, and approves it there', async () => {
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.81', viewport: { width: 1280, height: 860 } });
  try {
    const f = await fixture(context, 'Acme', 'ada@example.test');
    const base = `${g.url}/acme`;
    await page.goto(`${base}/website`);
    await page.locator('.task-row').first().waitFor();
    const task = await f.hold('Verify the docs');
    const row = page.locator(`.task-row[data-draft="${task.id}"]`);
    const ask = row.locator(`[data-areq="${task.authorizationRequest.id}"]`);
    const question = await f.question(task.id);
    const asked = async () => {
      await ask.waitFor();
      expect(await ask.locator('.row-ask-q').innerText()).toBe(question);
      // Its answers, then the person's Always ▾ (the row is the request's one ask card, wiki features/autonomy § Cards).
      expect(await ask.locator('button:not(.ask-always-item)').allInnerTexts()).toEqual(['Approve', 'Deny']);
      expect(await ask.locator('.ask-always summary').innerText()).toBe('Always ▾');
    };

    await step('the project’s list, open when the agent asked, without a reload', asked);
    expect(await row.locator('.task-state').innerText()).toMatch(/Needs you: approval|Waiting for approval/);
    if (shots) await page.screenshot({ path: path.join(shots, 'held-task-row.png') });
    for (const [name, route] of [['the organization’s For me', ''], ['a search', `/website?q=${encodeURIComponent('is:awaiting-approval')}`]] as const) {
      await step(name, async () => { await page.goto(`${base}${route}`); await asked(); });
      if (shots && !route) await page.screenshot({ path: path.join(shots, 'held-task-for-me.png') });
    }
    await step('the bell’s page', async () => { await page.goto(`${g.url}/inbox`); await asked(); });
    expect(await page.locator('#bell-badge').innerText()).toBe('1');

    // The facet that audits held tasks finds it in every scope: the project's,
    // the organization's and everything's; and not the plain draft beside it.
    for (const scope of [`/api/projects/${f.project.id}/search`, `/api/organizations/${f.organization.id}/search`, '/api/search']) {
      const found = await f.get(`${scope}?q=${encodeURIComponent('is:awaiting-approval')}&limit=200`);
      expect(found.tasks.map((t: any) => t.id), scope).toEqual([task.id]);
    }

    // Counted like any other request, and notified in the same words.
    const counted = await f.get(`/api/organizations/${f.organization.id}/search?q=${FOR_ME}`);
    expect(counted.reasons[task.id]).toEqual(['approval-requested']);
    const [item] = await f.get(`/api/inbox?organizationId=${f.organization.id}`);
    expect(item).toMatchObject({ taskId: task.id, kind: 'approval-requested', unread: true,
      ask: question.replace(/start #\d+/, 'start it') });
    const { items } = await f.get(`/api/tasks/${task.id}/todos`);
    expect(items).toEqual([expect.objectContaining({ kind: 'authorization', title: question, mayDecide: true, done: false })]);

    await step('Approve on the row arms it, and the row stops asking', async () => {
      await page.goto(base);
      await ask.getByRole('button', { name: 'Approve' }).click();
      await expect.poll(async () => (await f.requests.requests({ taskId: task.id }))[0]?.status).toBe('granted');
      expect((await g.store.getTask(task.id))!.params).toMatchObject({ triggerState: 'armed', _awaitingApproval: null });
      await ask.waitFor({ state: 'detached' });
      await expect.poll(async () => (await f.get(`/api/inbox?organizationId=${f.organization.id}`)).length).toBe(0);
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);

it('denies it from For me, which then lists it no more; its form says the same', async () => {
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.82', viewport: { width: 390, height: 844 } });
  try {
    const f = await fixture(context, 'Globex', 'grace@example.test');
    const task = await f.hold('Verify the docs');
    const question = await f.question(task.id);

    await step('its page asks in the same words, with why', async () => {
      await page.goto(`${g.url}/globex/website/tasks/${task.num}`);
      const band = page.locator('#tf-approval');
      await band.locator('.tf-approval-what').waitFor();
      expect((await band.locator('.tf-approval-what').innerText()).trim()).toBe(question);
      expect(await band.locator('.tf-approval-reason').innerText()).toBe('It checks the docs of both.');
      expect(await band.locator('.tf-approval-what a').getAttribute('href')).toContain('/globex/website/tasks/');
      expect(await band.locator('button').allInnerTexts()).toEqual(['Approve', 'Deny']);
    });

    await step('opened, it is read but still waits: Deny on its For me row on a phone', async () => {
      await page.goto(`${g.url}/globex`);
      const row = page.locator(`.task-row[data-draft="${task.id}"]`);
      await row.getByRole('button', { name: 'Deny' }).waitFor();
      if (shots) await page.screenshot({ path: path.join(shots, 'held-task-phone.png') });
      const overflow = await row.evaluate((el: any) => el.scrollWidth - el.clientWidth);
      expect(overflow).toBeLessThanOrEqual(1);
      await row.getByRole('button', { name: 'Deny' }).click();
      await expect.poll(async () => (await f.requests.requests({ taskId: task.id }))[0]?.status).toBe('denied');
      await row.waitFor({ state: 'detached' });
    });
    expect((await g.store.getTask(task.id))!.params).toMatchObject({ draft: true, _awaitingApproval: null });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);

it('shows a request on the row of a task waiting for its trigger, and of a series', async () => {
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.83', viewport: { width: 1280, height: 860 } });
  try {
    const f = await fixture(context, 'Initech', 'kay@example.test');
    const make = (prompt: string, params: object) => consoleRequest(context, g.url, 'POST', `/api/projects/${f.project.id}/tasks`,
      { workflow: 'just-do', title: prompt, params: { prompt, ...params } });
    const armed = await make('Announce it', { triggers: [{ kind: 'dependency', tasks: [f.release.id] }] });
    const series = await make('Check links', { repeatable: true, triggers: [{ kind: 'schedule', cron: '0 9 * * *' }] });
    for (const task of [armed, series]) {
      const request = await f.requests.request({ projectId: f.project.id, target: { kind: 'task', taskId: task.id },
        authorization: { level: 'maintainer', scope: 'projects', projectIds: [f.project.id] },
        capabilities: ['project:edit'], missingCapabilities: ['project:edit'], audience: ['@owners'], recipients: [f.user.id],
        reason: 'More access.', requestedBy: `user:${f.user.id}` });
      await g.store.appendEvent({ taskId: task.id, type: 'authorization.approval-requested', ts: Date.now(),
        payload: { requestId: request.id, recipients: [f.user.id] } });
    }
    await page.goto(`${g.url}/initech/website?q=`);
    for (const [task, selector] of [[armed, 'data-armed'], [series, 'data-series']] as const) {
      await step(`${selector} row`, async () => {
        const ask = page.locator(`.task-row[${selector}="${task.id}"] [data-areq]`);
        await ask.waitFor();
        const num = (await g.store.getTask(task.id))!.num;
        expect(await ask.locator('.row-ask-q').innerText()).toBe(`Let #${num}'s agent act as Maintainer in Website?`);
        // It does not start on approval: the answer is the other requests'.
        expect(await ask.locator('button').allInnerTexts()).toEqual(['Allow', 'Deny']);
      });
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);
