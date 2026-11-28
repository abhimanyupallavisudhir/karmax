// For me lists asks, one row each (wiki features/asks-and-requests). The
// owner's CEO owed them five things at once and its row only said "Needs
// input"; the rest lived in "Still waiting on you" footers. Here one task asks
// a question, needs an app connected and has two steps its agent added: four
// rows, each answerable in place, counted as four in the sidebar. Requested
// lists what the person asked for, and the tasks it became.
// ASKS_SCREENSHOTS=<dir> saves the screens for review.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';

let browser: Browser, g: HostedGateway;
const PASSWORD = 'correct horse battery staple 42';
const shots = process.env.ASKS_SCREENSHOTS;
const shoot = async (page: Page, name: string) => {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: false });
};

beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway();
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

it('For me shows a task\'s several asks as rows, answers them in place, and Requested shows what came of a request', async () => {
  const { organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.71', viewport: { width: 1280, height: 860 } });
  try {
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Website' });
    const created = await consoleRequest(context, g.url, 'POST', `/api/projects/${project.id}/tasks`,
      { workflow: 'software-dev', params: { prompt: 'Set up Gmail filters' }, draft: true });
    await g.store.numberTask(created.id, true);
    const task = (await g.store.getTask(created.id))!;
    const question = 'Which machine should new tasks get?\n\n```form\n{"label": "Default computer for new tasks?", "options": ["8 GB, 4 CPU", "4 GB, 2 CPU"]}\n```';
    await g.store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'software-dev', stage: 'do', status: 'waiting',
      waitingFor: { kind: 'human', reason: 'input', detail: question }, state: {}, actions: [], updatedAt: Date.now(),
      messages: [{ id: 'm0', role: 'user', text: 'Set up Gmail filters', ts: Date.now() }, { id: 'a1', role: 'agent', text: question, ts: Date.now() }] } as any);
    await g.store.appendEvent({ taskId: task.id, type: 'view.updated', ts: Date.now(), payload: { stage: 'do', status: 'waiting', waitingFor: 'human' } });
    const connection = { id: 'conn_gmail', organizationId: organization.id, toolkit: 'gmail', label: 'Gmail', projectIds: [project.id], taskId: task.id,
      status: 'requested', why: 'To read the council\'s email.', createdAt: Date.now(), updatedAt: Date.now() };
    await g.store.kvSet(`service-connection:${connection.id}`, JSON.stringify(connection));
    await g.store.appendEvent({ taskId: task.id, type: 'connection.requested', ts: Date.now(), payload: { requestId: connection.id, connectionId: connection.id, toolkit: 'gmail' } });
    // Its agent adds two steps without pausing.
    const agent = (await g.tokens.mint({ taskId: task.id, profileId: 'claude', role: 'do', principal: 'user:system', projectIds: [project.id],
      organizationId: organization.id, ceiling: ['*'], grantorCaps: ['task:*', 'project:read'] })).token;
    const addAsk = (body: unknown) => fetch(`${g.url}/api/agent/asks`, { method: 'POST',
      headers: { authorization: `Bearer ${agent}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (res) => {
      expect(res.status).toBe(200);
      return (await res.json() as any).ask;
    });
    const redirect = await addAsk({ title: 'Add the redirect URI in Google Cloud', link: 'https://console.cloud.google.com/auth/clients',
      steps: ['Open the OAuth client', 'Add https://tavya.io/mcp-callback under Authorized redirect URIs'], urgency: 'high' });
    await addAsk({ title: 'Close the wrong Composio form', detail: 'It asked for a Firebase Web API key you do not have.' });

    const rows = page.locator(`.ask-row[data-id="${task.id}"]`);
    await step('For me: four rows for the one task, each saying what to do', async () => {
      await page.goto(`${g.url}/acme`);
      await expect.poll(() => rows.count(), { timeout: 15_000 }).toBe(4);
      const titles = await rows.locator('.task-title').allInnerTexts();
      expect(titles).toEqual(expect.arrayContaining(['Add the redirect URI in Google Cloud', 'Close the wrong Composio form',
        'Default computer for new tasks?', 'Connect Gmail']));
      // The most urgent first (an app request is high by default; the agent said high).
      expect(titles.slice(0, 2).sort()).toEqual(['Add the redirect URI in Google Cloud', 'Connect Gmail']);
      // Each names the task that asks.
      for (const sub of await rows.locator('.ask-from').allInnerTexts()) expect(sub).toContain(`#${task.num}`);
      // Answerable in place: one-click answers, Connect, Done.
      await rows.filter({ hasText: 'Default computer' }).locator('[data-row-answer]').first().waitFor();
      await rows.filter({ hasText: 'Connect Gmail' }).locator('[data-connection-action="connect"]').waitFor({ timeout: 10_000 });
      await rows.filter({ hasText: 'redirect URI' }).locator('.ask-steps li').first().waitFor();
      // The sidebar counts asks.
      await expect.poll(() => page.locator(`.project-link[data-project="${project.id}"] .count`).innerText(), { timeout: 10_000 }).toBe('4');
      await expect.poll(() => page.locator('#bell-badge').innerText(), { timeout: 10_000 }).toBe('4');
      await shoot(page, 'for-me');
    });

    await step('Done: the step closes, and the agent hears it as the person\'s message', async () => {
      await rows.filter({ hasText: 'redirect URI' }).locator('[data-ask-done]').click();
      await expect.poll(() => rows.count(), { timeout: 10_000 }).toBe(3);
      expect((await g.store.getAsk(redirect.id))?.state).toBe('done');
      const pending = await consoleRequest(context, g.url, 'GET', `/api/tasks/${task.id}/pending-messages`);
      expect(JSON.stringify(pending)).toContain('Done: Add the redirect URI in Google Cloud');
      await expect.poll(() => page.locator(`.project-link[data-project="${project.id}"] .count`).innerText(), { timeout: 10_000 }).toBe('3');
    });

    await step('Requested: what the person asked for, and the tasks it became', async () => {
      const ceo = await consoleRequest(context, g.url, 'POST', `/api/projects/${project.id}/tasks`,
        { workflow: 'software-dev', params: { prompt: 'Run the website', coordinator: { wakeHours: 24 } }, draft: true });
      await g.store.numberTask(ceo.id, true);
      const ceoAgent = (await g.tokens.mint({ taskId: ceo.id, profileId: 'claude', role: 'do', principal: 'user:system', projectIds: [project.id],
        organizationId: organization.id, ceiling: ['*'], grantorCaps: ['task:*', 'project:read'] })).token;
      const asAgent = (method: string, p: string, body: unknown) => fetch(`${g.url}${p}`, { method,
        headers: { authorization: `Bearer ${ceoAgent}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((res) => res.json() as any);
      const finished = async (id: string, said: string) => {
        await g.store.numberTask(id, true);
        await g.store.saveView(id, { taskId: id, title: id, workflow: 'software-dev', stage: 'done', status: 'done', state: {}, actions: [],
          updatedAt: Date.now(), messages: [{ id: 'a9', role: 'agent', text: said, ts: Date.now() }] } as any);
      };
      // Three things asked, a message each: one done, one waiting on them, one under way.
      await consoleRequest(context, g.url, 'POST', `/api/tasks/${ceo.id}/messages`, { text: 'The permission prompt says "Give the agent 0 permissions?" — fix it' });
      const wording = await asAgent('POST', `/api/projects/${project.id}/tasks`, { title: 'Permission prompt wording', prompt: 'Fix it', draft: true });
      await finished(wording.id, 'Permission requests now say what they grant, e.g. "Let #1060’s agent work in admin_docs too?"');
      await consoleRequest(context, g.url, 'POST', `/api/tasks/${ceo.id}/messages`, { text: 'Set up Gmail filters for the council emails' });
      await asAgent('POST', '/api/agent/requests/link', { taskIds: [task.id] });
      await consoleRequest(context, g.url, 'POST', `/api/tasks/${ceo.id}/messages`, { text: 'Publish the desktop app and announce it' });
      const release = await asAgent('POST', `/api/projects/${project.id}/tasks`, { title: 'Release desktop-v1.0.0', prompt: 'Release it', draft: true });
      expect(release.id).toBeTruthy();
      await g.store.numberTask(release.id, true);
      await page.locator('.view-chip[data-view="__requested__"]').click();
      const request = (text: string) => page.locator('.request-row').filter({ hasText: text });
      await request('Publish the desktop app').waitFor({ timeout: 10_000 });
      expect(await request('Publish the desktop app').locator('.task-state').innerText()).toBe('In progress');
      expect(await request('Set up Gmail filters').locator('.task-state').innerText()).toBe('Needs you');
      expect(await request('permission prompt').locator('.task-state').innerText()).toBe('Done');
      expect(await request('permission prompt').locator('.request-outcome').innerText()).toContain('Permission requests now say what they grant');
      await request('Publish the desktop app').locator('.request-task').first().waitFor();
      await shoot(page, 'requested');
    });

    await step('a phone: the same rows, one beneath another', async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`${g.url}/acme`);
      await expect.poll(() => rows.count(), { timeout: 15_000 }).toBe(3);
      await shoot(page, 'for-me-phone');
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 180_000);
