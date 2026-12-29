// #1853 (28 Dec 2026): the owner's answer to a code ask was often "resend code",
// which agents never offered. Every time-limited ask now carries tavya's own
// "Resend code" (wiki features/time-limited-asks § Resend): on the task page's
// form and on the task-list row, the same server-made answer. Pressing it tells
// the agent, headed by the ask, and the ask stays open for the new code.
// Screens: KARMAX_SCREENSHOT_DIR=<dir> npx vitest run tests/resend-code.browser.test.ts
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';
import type { Message, TaskView } from '../src/domain/types.js';

let browser: Browser, g: HostedGateway;
const PASSWORD = 'correct horse battery staple 42';
const shots = process.env.KARMAX_SCREENSHOT_DIR;
const signals: Array<{ taskId: string; name: string; message: any }> = [];
const client = { workflow: {
  getHandle: (id: string) => ({ terminate: async () => undefined,
    signal: async (name: string, message: any) => { signals.push({ taskId: id, name, message }); },
    query: async (name: string) => name === 'view' ? (await g.store.getTask(id))?.lastView : [],
    describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }) }),
  start: async () => ({ runId: 'run-2' }),
} } as any;

beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway(() => ({ client }));
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

const ASK_TEXT = 'Google has just texted a 6-digit code to **+44 7700 900123**. These codes expire after a few minutes.\n\n```form\n'
  + JSON.stringify({ title: 'Google verification code', fields: [
    { name: 'code', label: "6-digit code from Google's text", type: 'text', placeholder: '123456' },
    // The agent's own resend toggle, as #1519 wrote it: tavya's button takes its place.
    { name: 'none', label: "No text arrived (I'll have Google resend it)", type: 'toggle', optional: true }] }) + '\n```';

async function shoot(page: Page, name: string, target: ReturnType<Page['locator']>) {
  if (!shots) return;
  fs.mkdirSync(shots, { recursive: true });
  await target.scrollIntoViewIfNeeded();
  await target.screenshot({ path: path.join(shots, `${name}.png`) });
}

it('a code ask carries Resend code on its form and its row; pressing it tells the agent and keeps the ask open', async () => {
  const { user, organization } = await g.owner({ name: 'Abhi', email: 'abhi@example.test', password: PASSWORD, organization: 'Acme' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.96', viewport: { width: 1280, height: 900 } });
  try {
    await signIn(context, g.url, 'abhi@example.test', PASSWORD);
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Website' });
    const task = await g.store.createTask({ projectId: project.id, title: 'Chrome Web Store trader', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'register the trader' }, createdBy: { kind: 'user', userId: user.id } });
    await g.store.numberTask(task.id);
    const num = (await g.store.getTask(task.id))!.num;
    const now = Date.now();
    const prompt: Message = { id: 'm0', role: 'user', text: 'register the trader', ts: now - 60_000, author: `user:${user.id}` };
    const ask: Message = { id: 'ask-1', role: 'agent', text: ASK_TEXT, ts: now - 30_000, asks: true };
    const save = (messages: Message[], extra: Partial<TaskView> = {}) => g.store.saveView(task.id, { taskId: task.id, title: task.title,
      workflow: task.workflow, stage: 'do', status: 'waiting', messages, state: {}, updatedAt: Date.now(),
      waitingFor: { kind: 'human', audience: ['@creator'], detail: ASK_TEXT, urgency: 'critical', headline: "Send Google's text code" },
      actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], ...extra } as any);
    await save([prompt, ask]);
    const form = page.locator('form.ask-form.live.time-limited').first();
    const resend = form.locator('[data-ask-resend]');

    await step('the task page: the code form carries Resend code beside Send, and the agent\'s own toggle is gone', async () => {
      await page.goto(`${g.url}/acme/website/tasks/${num}`);
      await form.waitFor({ timeout: 10_000 });
      expect(await resend.innerText()).toBe('Resend code');
      expect(await form.locator('input[type=checkbox]').count()).toBe(0);
      expect(await form.locator('.ask-actions button').allInnerTexts()).toEqual(['Resend code', 'Send']);
      await shoot(page, 'resend-code-laptop-light', form);
      await page.emulateMedia({ colorScheme: 'dark' });
      await shoot(page, 'resend-code-laptop-dark', form);
      await page.emulateMedia({ colorScheme: 'light' });
      // A phone: the page opened at its width.
      const phone = await context.newPage();
      try {
        await phone.setViewportSize({ width: 390, height: 844 });
        await phone.goto(`${g.url}/acme/website/tasks/${num}`);
        const small = phone.locator('form.ask-form.live.time-limited').first();
        await small.waitFor({ timeout: 10_000 });
        expect(await small.locator('[data-ask-resend]').isVisible()).toBe(true);
        await shoot(phone, 'resend-code-phone-light', small);
        await phone.emulateMedia({ colorScheme: 'dark' });
        await shoot(phone, 'resend-code-phone-dark', small);
      } finally { await phone.close(); }
    });

    let sent: any;
    await step('pressed: the agent gets a reply headed by the ask, "Resend the code"', async () => {
      await form.locator('input.ask-code').fill('12');
      await resend.click();
      await expect.poll(() => signals.filter((s) => s.taskId === task.id && s.name === 'followUp').length, { timeout: 10_000 }).toBe(1);
      sent = signals.find((s) => s.taskId === task.id && s.name === 'followUp')!.message;
      expect(sent.text).toMatch(/^> Re: Question · form:ask-1:0 · asked .+ — Google verification code\n\nResend the code$/);
      expect(sent.author).toBe(`user:${user.id}`);
      await page.getByText('Asked for a new code').first().waitFor({ timeout: 10_000 });
    });

    await step('said in the conversation, it closes nothing: the same form stays open for the new code', async () => {
      await save([prompt, ask, sent]);
      await page.locator('.status-quote.form-answer-ref').filter({ hasText: 'Google verification code' }).first().waitFor({ timeout: 10_000 });
      await form.waitFor({ timeout: 10_000 });
      expect(await resend.isVisible()).toBe(true);
      expect(await form.locator('input.ask-code').inputValue()).toBe('12');
      const status = await consoleRequest<any>(context, g.url, 'GET', `/api/tasks/${task.id}/status`);
      expect(status.items.find((item: any) => item.id === 'form:ask-1:0')).toMatchObject({ open: true, resentAt: sent.ts,
        actions: [{ label: 'Resend code', route: { method: 'POST', path: `/api/tasks/${task.id}/asks/form%3Aask-1%3A0/resend` } }] });
    });

    await step('the task-list row offers the same Resend code: pressed again before the agent acts, it asks once', async () => {
      await page.goto(`${g.url}/acme/website`);
      const decisions = page.locator(`[data-row-decisions="${task.id}"]`);
      const button = decisions.locator('[data-ask="form:ask-1:0"] [data-ask-answer]');
      await button.waitFor({ timeout: 10_000 });
      expect(await button.innerText()).toBe('Resend code');
      await shoot(page, 'resend-code-row', decisions.locator('xpath=..'));
      await button.click();
      await page.getByText('Asked for a new code').first().waitFor({ timeout: 10_000 });
      expect(signals.filter((s) => s.taskId === task.id && s.name === 'followUp')).toHaveLength(1);
    });

    await step('once the code answers it, Resend says Already answered', async () => {
      const code: Message = { id: 'u9', role: 'user', text: "> Re: Question · form:ask-1:0\n\n- 6-digit code from Google's text: 871169", ts: Date.now(), author: `user:${user.id}` };
      await save([prompt, ask, sent, { id: 'a2', role: 'agent', text: 'Sent a new code.', ts: Date.now() - 1 } as Message, code], { status: 'active', waitingFor: undefined });
      const refused = await page.evaluate(async (url) => {
        const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        return { status: response.status, body: await response.json() };
      }, `/api/tasks/${task.id}/asks/${encodeURIComponent('form:ask-1:0')}/resend`);
      expect(refused).toMatchObject({ status: 409, body: { error: 'Already answered' } });
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);
