// admin-docs#16 (29 Dec 2026): the owner saw a sign-in code form with no "Resend code"
// though the server offered it (`resend: 'code'`, its Resend code action) on both
// code asks. Reproduced here with that very ask (escalate_to_human, an optional
// `code` field, the main agent's) on the real gateway: every place it shows has
// its Resend code — the conversation's form, the Status tab's item (where a
// notification's tap opens it), the task-list row, the organization's home (For
// you) and the bell's page — on a laptop and a phone, while the code is fresh and
// after it lapsed, while the task waits on its person, while its agent works and
// while it waits on a timer. So the console the owner ran was older than the one
// served: a page a deploy left behind (web/outdated-ask.browser.test.cjs).
// Screens: KARMAX_SCREENSHOT_DIR=<dir> npx vitest run tests/resend-code-surfaces.browser.test.ts
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, Locator } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';
import type { Message } from '../src/domain/types.js';

let browser: Browser, g: HostedGateway;
const PASSWORD = 'correct horse battery staple 42';
const shots = process.env.KARMAX_SCREENSHOT_DIR;
const client = { workflow: {
  getHandle: (id: string) => ({ terminate: async () => undefined, signal: async () => undefined,
    query: async (name: string) => name === 'view' ? (await g.store.getTask(id))?.lastView : [],
    describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }) }),
  start: async () => ({ runId: 'run-2' }),
} } as any;

beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway(() => ({ client }));
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

// The ask as the agent wrote it (escalate_to_human, expires_in_minutes 10), its phone number changed.
const ASK = 'Your bank just texted a 6-digit code to your phone ending 0000. Please send it here now.\n\n```form\n'
  + '{"fields": [{"name": "code", "label": "Sign-in code", "type": "code", "optional": true}]}\n```';
const LAPTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };

it('a live code ask carries Resend code wherever it shows, fresh or lapsed, waiting, working or on a timer', async () => {
  const { user, organization } = await g.owner({ name: 'Abhi', email: 'abhi@example.test', password: PASSWORD, organization: 'Acme' });
  const signedIn = await openConsole(browser, { ip: '192.0.2.97', viewport: LAPTOP });
  const { context, errors } = signedIn;
  try {
    await signIn(context, g.url, 'abhi@example.test', PASSWORD);
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Admin' });
    const task = await g.store.createTask({ projectId: project.id, title: 'Bank account check', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'check the bank account' }, createdBy: { kind: 'user', userId: user.id } });
    await g.store.numberTask(task.id);
    const num = (await g.store.getTask(task.id))!.num;
    const person = { kind: 'human', audience: [`user:${user.id}`], detail: ASK, urgency: 'critical', headline: 'Bank sign-in code needed' };
    const states = [
      { name: 'fresh', askedAgo: 30_000, view: { status: 'waiting', waitingFor: person } },
      { name: 'lapsed', askedAgo: 15 * 60_000, view: { status: 'waiting', waitingFor: person } },
      { name: 'working', askedAgo: 15 * 60_000, view: { status: 'active', agentTurn: { role: 'do', state: 'running', turnId: 't2' } } },
      { name: 'timer', askedAgo: 15 * 60_000, view: { status: 'waiting', waitingFor: { kind: 'timer', detail: 'Waiting 360 min', until: Date.now() + 6 * 3600_000 } } },
    ];
    const base = `${g.url}/acme/admin`;
    const surfaces: Array<{ name: string; url: string; target: (page: import('playwright').Page) => Locator }> = [
      { name: 'conversation', url: `${base}/tasks/${num}`, target: (page) => page.locator('#ck-thread form.ask-form.live') },
      // Where a notification's tap opens it (src/collaboration/push-delivery.ts pushUrl).
      { name: 'status', url: `${base}/tasks/${num}/status?item=${encodeURIComponent('form:ask-ask1:0')}`, target: (page) => page.locator('.todo-form form.ask-form.live') },
      { name: 'list-row', url: base, target: (page) => page.locator(`[data-row-decisions="${task.id}"] [data-ask="form:ask-ask1:0"]`) },
      { name: 'for-you', url: `${g.url}/acme`, target: (page) => page.locator(`[data-row-decisions="${task.id}"] [data-ask="form:ask-ask1:0"]`) },
      { name: 'inbox', url: `${g.url}/inbox`, target: (page) => page.locator(`[data-row-decisions="${task.id}"] [data-ask="form:ask-ask1:0"]`) },
    ];
    for (const state of states) {
      const now = Date.now();
      const messages: Message[] = [{ id: 'm0', role: 'user', text: 'check the bank account', ts: now - 3600_000, author: `user:${user.id}` },
        { id: 'ask-ask1', role: 'agent', author: 'do', text: ASK, ts: now - state.askedAgo, asks: true, expiresInMinutes: 10 } as Message];
      await g.store.saveView(task.id, { taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', messages, state: {}, updatedAt: now,
        actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], ...state.view } as any);
      const status = await consoleRequest<any>(context, g.url, 'GET', `/api/tasks/${task.id}/status`);
      expect(status.items.find((item: any) => item.id === 'form:ask-ask1:0'), state.name).toMatchObject({ open: true, resend: 'code',
        actions: [{ label: 'Resend code', route: { method: 'POST', path: `/api/tasks/${task.id}/asks/form%3Aask-ask1%3A0/resend` } }] });
      for (const [size, viewport] of [['laptop', LAPTOP], ['phone', PHONE]] as const) {
        for (const surface of surfaces) {
          const page = await context.newPage();
          try {
            await page.setViewportSize(viewport);
            await page.goto(surface.url);
            const target = surface.target(page).first();
            await target.waitFor({ timeout: 15_000 });
            const button = target.locator('[data-ask-resend], [data-ask-answer]').filter({ hasText: 'Resend code' });
            expect(await button.isVisible(), `${state.name} · ${size} · ${surface.name}`).toBe(true);
            if (shots && state.name === 'lapsed') {
              fs.mkdirSync(shots, { recursive: true });
              for (const scheme of ['light', 'dark'] as const) {
                await page.emulateMedia({ colorScheme: scheme });
                await target.scrollIntoViewIfNeeded();
                // A row with its task: the row's ask box and what holds it.
                const shown = surface.name === 'conversation' || surface.name === 'status' ? target : page.locator(`[data-row-decisions="${task.id}"]`).locator('xpath=..');
                await shown.screenshot({ path: path.join(shots, `resend-${surface.name}-${size}-${scheme}.png`) });
              }
            }
          } finally { await page.close(); }
        }
      }
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 300_000);
