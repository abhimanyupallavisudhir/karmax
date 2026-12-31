// The owner, 2026-12-31 (xatra#38, attempt 2): "Needs you: an answer" even though
// Agent 1 was working on it. Nothing was asked: its main agent had finished into a
// person's Review, and the person had called Agent 1 in for more work. The attempt
// cards said the Review's generic words ("Needs you: an answer"; the header said
// "Needs you: review"), and For you, the sidebar and the bell counted it while the
// work they asked for was under way.
// Now a person's Review reads the same everywhere, and while one of its agents is
// at work the task reads "Working" and is off For you; its Review stays open
// (Finish), and comes back to them when the work ends. A plain Review is unchanged.
// KARMAX_SCREENSHOT_DIR=<dir> keeps the header and list row, light and dark, laptop and phone.
import { afterAll, beforeAll, expect, it } from 'vitest';
import path from 'node:path';
import type { Browser } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';

let browser: Browser, g: HostedGateway;
beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway();
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

it('a Review its agent is still working on reads as working everywhere and waits for that work; a plain Review needs the person', async () => {
  const password = 'review agent at work xatra 38';
  const { user: owner, organization } = await g.owner({ name: 'Abhi Owner', email: 'owner@example.test', password, organization: 'Abhi' });
  const store = g.store;
  const project = await store.createProject('xatra', {}, organization.id);
  const T = Date.now() - 2 * 3_600_000;
  const createdBy = { kind: 'user', userId: owner.id };
  const base = { projectId: project.id, workflow: 'software-dev', workflowVersion: '1.30.0', createdBy } as any;
  const review = { stage: 'review', status: 'waiting', waitingFor: { kind: 'human', audience: ['@creator'] } };
  const agents = (agent1: 'idle' | 'running') => [{ key: 'do', label: 'Agent 0', role: 'do', state: 'idle', messages: 1 },
    { key: 'agent-1', label: 'Agent 1', role: 'agent', state: agent1, messages: 0,
      ...(agent1 === 'running' ? { turn: { turnId: 't#1', state: 'running', provider: 'claude' } } : {}) }];
  const save = (task: { id: string; title: string }, view: object, messages: object[]) => store.saveView(task.id, { taskId: task.id, title: task.title,
    workflow: 'software-dev', actions: [{ name: 'confirm', kind: 'signal', label: 'Finish', enabled: true }], state: {}, updatedAt: Date.now(), messages, ...view } as any);
  const question = { id: 'm0', role: 'user', text: 'Compare the three survey exports and say where they disagree.', ts: T };
  const answer = { id: 'a1', role: 'agent', text: 'They agree on totals and disagree on regions.', ts: T + 30 * 60_000 };
  const callIn = { id: 'u2', role: 'user', text: '@Agent 1 Now chart each export side by side.', ts: T + 90 * 60_000, author: `user:${owner.id}`, to: ['agent:agent-1'] };

  // As on production: attempt 1 working; attempt 2 finished into a person's Review, then Agent 1 called in.
  const title = 'Survey exports: where they disagree';
  const first = await store.createTask({ ...base, title, params: { prompt: question.text } });
  const second = await store.createTask({ ...base, title, intentId: first.intentId, params: { prompt: question.text } });
  await save(first, { stage: 'do', status: 'active', agentTurn: { turnId: 'a#1', role: 'do', state: 'running' } }, [question]);
  await save(second, { stage: 'do', status: 'active' }, [question]);
  await save(second, review, [question, answer]);
  await save(second, { ...review, participants: agents('idle') }, [question, answer, callIn]);
  await save(second, { ...review, participants: agents('running') }, [question, answer, callIn]);
  await store.setPrincipalAttempt(second.id);
  // A plain person's Review, no agent at work.
  const plain = await store.createTask({ ...base, title: 'Release notes for 2.4', params: { prompt: 'Write them.' } });
  await save(plain, { stage: 'do', status: 'active' }, [question]);
  await save(plain, review, [question, answer]);
  const num = (await store.getTask(first.id))!.num;
  const plainNum = (await store.getTask(plain.id))!.num;

  const shots = process.env.KARMAX_SCREENSHOT_DIR;
  const shot = (name: string) => (shots ? path.join(shots, name) : undefined);
  const devices = [['laptop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const;
  let checkedApi = false;
  for (const [device, viewport] of devices) for (const theme of ['light', 'dark'] as const) {
    const { page, errors, step, context } = await openConsole(browser, { ip: `192.0.2.${device === 'phone' ? 92 : 91}`, viewport,
      ...(device === 'phone' ? { hasTouch: true, isMobile: true } : {}) });
    await page.emulateMedia({ colorScheme: theme });
    try {
      await signIn(context, g.url, 'owner@example.test', password);
      if (!checkedApi) await step('the API: For you, its counts and the bell skip the Review its agent is working on', async () => {
        checkedApi = true;
        const read = (id: string) => consoleRequest(context, g.url, 'GET', `/api/tasks/${id}`);
        // The task's own record is unchanged: still at its Review, Agent 1 running.
        expect(await read(second.id)).toMatchObject({ stage: 'review', status: 'waiting', waitingFor: { kind: 'human' } });
        const forMe = await consoleRequest(context, g.url, 'GET', `/api/search?q=${encodeURIComponent('for:me -is:archived')}`);
        expect.soft(forMe.tasks.map((t: any) => t.id)).toEqual([plain.id]);
        const counts = await consoleRequest(context, g.url, 'GET', `/api/search?q=${encodeURIComponent('for:me -is:archived')}&countBy=project`);
        expect.soft(counts.total).toBe(1);
      });

      // The list: the Active view shows both; the For-you view only the plain Review.
      const row = (id: string) => page.locator(`#main .task-row[data-id="${id}"]`);
      const rowLabels = async (id: string) => (await row(id).locator('.task-state .status-label').allInnerTexts()).map((s) => s.trim());
      await step('the list row', async () => {
        await page.goto(`${g.url}/${organization.slug}/xatra`);
        await row(plain.id).waitFor();
        expect.soft(await row(second.id).count(), 'For you skips the Review its agent is working on').toBe(0);
        await page.locator('.view-chip[data-view="__active__"]').click();
        await row(second.id).waitFor();
        await expect.poll(() => rowLabels(plain.id)).toEqual(['Needs you: review']);
        const file = shot(`list-${device}-${theme}.png`);
        if (file) await page.screenshot({ path: file });
        expect.soft(await rowLabels(second.id)).toEqual(['Working']);
        expect.soft(await row(second.id).locator('.task-lead').getAttribute('class')).toContain('working');
      });

      await step('the task page: its header and its attempt cards', async () => {
        await page.goto(`${g.url}/${organization.slug}/xatra/tasks/${num}?attempt=2`);
        const header = page.locator('.tp-stage');
        await header.waitFor();
        // (On a phone the attempt cards sit in a folded menu.)
        await page.locator('.attempt-card').first().waitFor({ state: 'attached' });
        await expect.poll(() => page.locator('.attempt-card').count()).toBe(2);
        const file = shot(`header-${device}-${theme}.png`);
        if (file) await page.screenshot({ path: file });
        const cards = (await page.locator('.attempt-card .attempt-state .status-label').allTextContents()).map((s) => s.trim());
        expect.soft(cards, 'the attempt cards (they said "Needs you: an answer")').toEqual(['Working', 'Working']);
        expect.soft(await header.innerText()).toContain('Working');
        expect.soft(await header.innerText()).not.toContain('Needs you');
        // Finish stays: the Review is still the person's to end.
        expect.soft(await page.locator('button:has-text("Finish")').count()).toBeGreaterThan(0);
        // A plain Review is the same in every place: its header and its row say "Needs you: review".
        await page.goto(`${g.url}/${organization.slug}/xatra/tasks/${plainNum}`);
        await expect.poll(() => header.innerText()).toContain('Needs you: review');
      });
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }

  // Once Agent 1's turn ends, the Review is the person's again: For you lists it, its card says so.
  await save(second, { ...review, participants: agents('idle') }, [question, answer, callIn, { id: 'a2', role: 'agent', text: 'The charts are in Review info.', ts: Date.now() }]);
  const { context } = await openConsole(browser, { ip: '192.0.2.93' });
  try {
    await signIn(context, g.url, 'owner@example.test', password);
    const forMe = await consoleRequest(context, g.url, 'GET', `/api/search?q=${encodeURIComponent('for:me -is:archived')}`);
    expect(forMe.tasks.map((t: any) => t.id).sort()).toEqual([second.id, plain.id].sort());
  } finally { await context.close(); }
}, 240_000);
