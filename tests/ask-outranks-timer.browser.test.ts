// The owner, 2026-12-27: tasks that wait for him "all show 'Waiting until …'
// (misleadingly suggesting they are just waiting for some job to finish) rather
// than that they need me". #1693, #1601, #1573, #1496 and #1566 each had his
// forms open in Needs you, but their agents had asked and then paused on a
// timer, so `waitingFor` was a timer and every label said "Waiting until …".
// An open ask to a person outranks a timer: the task needs them (its `needs`
// says a question), and when it resumes by itself is the label's tooltip.
// A timer alone still says "Waiting until …".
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

const FORM = '```form\n' + JSON.stringify({ label: 'Which layout for the pricing page?', options: ['Cards', 'Table'] }) + '\n```';

it('a task with an open form and a timed pause needs the person, in the API and the console; a timer alone still waits', async () => {
  const password = 'ask outranks timer 1782';
  const { user: owner, organization } = await g.owner({ name: 'Abhi Owner', email: 'owner@example.test', password, organization: 'Abhi' });
  const store = g.store;
  const project = await store.createProject('design', {}, organization.id);
  const until = Date.now() + 7 * 86_400_000;
  const timer = { kind: 'timer', detail: 'Waiting 10080 min', until };
  const prompt = { id: 'm0', role: 'user', text: 'Design the pricing page.', ts: Date.now() - 600_000 };
  const make = async (title: string, messages: object[], prepare?: (taskId: string) => Promise<unknown>) => {
    const task = await store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: title }, createdBy: { kind: 'user', userId: owner.id } } as any);
    await prepare?.(task.id);
    const save = (status: string, list: object[], waitingFor?: object) => store.saveView(task.id, { taskId: task.id, title, workflow: 'software-dev',
      stage: 'do', status, messages: list, actions: [], state: {}, updatedAt: Date.now(), ...(waitingFor ? { waitingFor } : {}) } as any);
    // A turn: it works, says what it says, then pauses on a timer (no needs_input).
    await save('active', [prompt]);
    await save('waiting', [prompt, ...messages], timer);
    return task;
  };
  const asked = await make('Pricing page', [{ id: 'a1', role: 'agent', text: `Two layouts are ready; pick one.\n\n${FORM}`, ts: Date.now() - 300_000 }]);
  const resting = await make('Nightly report', [{ id: 'a1', role: 'agent', text: 'Report sent; next one tomorrow.', ts: Date.now() - 300_000 }]);
  // #1566: a form and a Status step outside tavya.
  const stepped = await make('Checkout', [{ id: 'a1', role: 'agent', text: `Which provider?\n\n${FORM}`, ts: Date.now() - 300_000 }],
    (id) => (store as any).db.prepare(`INSERT INTO task_todos (taskId, id, text, body, owner, section, done, createdBy, createdAt, updatedAt)
      VALUES (?, 'redirect', 'Add the redirect URI', 'In Google Cloud → Credentials.', 'you', 'you', 0, 'agent', ?, ?)`).run(id, Date.now(), Date.now()));

  const shots = process.env.KARMAX_SCREENSHOT_DIR;
  const shot = (name: string) => (shots ? path.join(shots, name) : undefined);
  for (const [device, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
    const { page, errors, step, context } = await openConsole(browser, { ip: `192.0.2.${device === 'phone' ? 82 : 81}`, viewport,
      ...(device === 'phone' ? { hasTouch: true, isMobile: true } : {}) });
    try {
      await signIn(context, g.url, 'owner@example.test', password);
      if (device === 'desktop') await step('the API: the wait stays the timer; what it needs from people is beside it', async () => {
        const read = (id: string) => consoleRequest(context, g.url, 'GET', `/api/tasks/${id}`);
        await expect.poll(async () => (await read(asked.id)).needs?.kinds, { timeout: 10_000 }).toEqual(['question']);
        const view = await read(asked.id);
        expect(view.waitingFor).toMatchObject({ kind: 'timer', until });
        expect((await read(stepped.id)).needs?.kinds).toEqual(['question', 'step']);
        expect((await read(resting.id)).needs).toBeUndefined();
        // The project's list carries the same.
        const list = await consoleRequest<any[]>(context, g.url, 'GET', `/api/projects/${project.id}/tasks`);
        expect(Object.fromEntries(list.map((t) => [t.title, t.lastView?.needs?.kinds ?? null])))
          .toEqual({ 'Pricing page': ['question'], 'Nightly report': null, Checkout: ['question', 'step'] });
        // For you lists the asked ones, not the one resting on its timer.
        const forMe = (await store.attentionAsks(owner.id, organization.id));
        expect([...forMe.keys()].sort()).toEqual([asked.id, stepped.id].sort());
      });

      const rowLabel = (id: string) => page.locator(`#main .task-row[data-id="${id}"] .task-state .status-label`).first();
      await step('the list: the asked tasks need the person; the resting one waits', async () => {
        await page.goto(`${g.url}/${organization.slug}/design`);
        // For me lists the two that ask the person; Active, all three.
        await page.locator(`#main .task-row[data-id="${asked.id}"]`).waitFor();
        expect(await page.locator(`#main .task-row[data-id="${resting.id}"]`).count()).toBe(0);
        await page.locator('.view-chip[data-view="__active__"]').click();
        await page.locator(`#main .task-row[data-id="${resting.id}"]`).waitFor();
        await expect.poll(() => rowLabel(asked.id).innerText()).toBe('Needs you: an answer');
        expect(await rowLabel(stepped.id).innerText()).toBe('Needs you: an answer');
        expect(await rowLabel(resting.id).innerText()).toMatch(/^Waiting until /);
        // The timer is the tooltip: when it resumes without an answer.
        expect(await page.locator(`#main .task-row[data-id="${asked.id}"] .task-state .status`).first().getAttribute('title')).toMatch(/^Resumes by itself /);
        expect(await page.locator(`#main .task-row[data-id="${asked.id}"] .task-lead`).getAttribute('class')).toContain('human');
        expect(await page.locator(`#main .task-row[data-id="${resting.id}"] .task-lead`).getAttribute('class')).toContain('waiting');
        const file = shot(`list-${device}.png`);
        if (file) await page.screenshot({ path: file });
      });

      await step('the task page: its header says the same as its row', async () => {
        await page.goto(`${g.url}/${organization.slug}/design/tasks/${asked.num}`);
        const header = page.locator('.tp-stage');
        await header.waitFor();
        await expect.poll(() => header.innerText()).toContain('Needs you: an answer');
        expect(await header.innerText()).not.toContain('Waiting until');
        // Nor does the agent's own presence: it says when it resumes without an answer.
        if (device === 'desktop') {
          const presence = page.locator('.conversation-presence').first();
          await expect.poll(() => presence.innerText()).toMatch(/^Resumes by itself /);
        }
        const file = shot(`header-${device}.png`);
        if (file) await page.screenshot({ path: file });
        await page.goto(`${g.url}/${organization.slug}/design/tasks/${resting.num}`);
        await expect.poll(() => page.locator('.tp-stage').innerText()).toContain('Waiting until');
        const restingFile = shot(`header-timer-${device}.png`);
        if (restingFile) await page.screenshot({ path: restingFile });
      });
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }
}, 180_000);
