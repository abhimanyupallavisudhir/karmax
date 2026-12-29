// #1855: codes texted to a person's phone reach their tasks without them typing (wiki features/sms-codes).
// The real gateway and console: Profile → Agents → Codes from your phone → Add iPhone shows the steps and the
// phone's own link; the Test's code, sent the way the Shortcut sends it, marks it Works; a code naming one of two
// open code asks answers that one by itself; a code naming neither waits on both forms for one tap.
// Screens: KARMAX_SCREENSHOT_DIR=<dir> npx vitest run tests/sms-codes.browser.test.ts
import path from 'node:path';
import fs from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';
import type { TaskView } from '../src/domain/types.js';

let browser: Browser, g: HostedGateway;
const PASSWORD = 'correct horse battery staple 42';
const shots = process.env.KARMAX_SCREENSHOT_DIR;
const said: Array<{ taskId: string; text: string }> = [];

beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway();
  // The tasks' workflows: a stub that keeps what a person says to them (the answer a code becomes).
  (g.gateway as any).deps.api.deps.client = { workflow: { getHandle: (id: string) => ({
    query: async (name: string) => name === 'view' ? (await g.store.getTask(id.replace(/^.*?(task_[a-z0-9]+).*$/, '$1')))?.lastView : [],
    signal: async (_name: string, ...args: any[]) => { said.push({ taskId: id, text: JSON.stringify(args) }); },
    describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }) }) } };
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

const codeForm = (title: string) => '```form\n' + JSON.stringify({ title, fields: [{ name: 'code', type: 'code', label: `${title}` }] }) + '\n```';

it('set up an iPhone, test it, and a texted code answers the ask it names — or waits for one tap', async () => {
  const { user, organization } = await g.owner({ name: 'Abhi', email: 'abhi@example.test', password: PASSWORD, organization: 'Acme' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.97', viewport: { width: 1180, height: 900 } });
  if (shots) fs.mkdirSync(shots, { recursive: true });
  try {
    await signIn(context, g.url, 'abhi@example.test', PASSWORD);
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Website' });
    let link = '';

    await step('Profile → Agents: Codes from your phone → Add iPhone shows its link and the steps', async () => {
      await page.goto(`${g.url}/profile#agents`);
      const card = page.locator('#sms-codes-card');
      await card.waitFor();
      expect(await card.locator('.sms-devices').innerText()).toContain('No phone yet');
      await card.locator('[data-sms-iphone]').click();
      const dialog = page.locator('.sms-setup');
      await dialog.waitFor();
      link = (await dialog.locator('[data-copy^="http"]').getAttribute('data-copy'))!;
      expect(link).toMatch(new RegExp(`^${g.url}/api/sms/tvs_`));
      expect(await dialog.innerText()).toContain('Message Contains');
      if (shots) await dialog.screenshot({ path: path.join(shots, 'sms-setup-iphone.png') });
    });

    await step('Test: the code it shows, sent as the Shortcut sends a text, reads Works', async () => {
      const dialog = page.locator('.sms-setup');
      await dialog.locator('[data-sms-run-test]').click();
      const words = await dialog.locator('.sms-test [data-copy]').getAttribute('data-copy');
      expect(words).toMatch(/^Your tavya test code is \d{6}$/);
      expect(await dialog.locator('.sms-test a[href^="shortcuts://run-shortcut"]').getAttribute('href')).toContain(encodeURIComponent(words!));
      const sent = await fetch(link, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: words }) });
      expect(sent.status).toBe(204);
      await dialog.locator('.sms-test-state .chip.active').waitFor({ timeout: 10_000 });
      if (shots) await dialog.screenshot({ path: path.join(shots, 'sms-test-works.png') });
      await dialog.locator('.sms-done').click();
      await page.locator('#sms-codes-card [data-sms-device] .chip.active').waitFor();
      if (shots) await page.locator('#sms-codes-card').screenshot({ path: path.join(shots, 'sms-card.png') });
    });

    // Two tasks ask him for a code, as pause(needs_input) leaves them.
    const ask = async (title: string, form: string) => {
      const task = await g.store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.40.0',
        params: { prompt: title }, createdBy: { kind: 'user', userId: user.id } });
      await g.store.numberTask(task.id);
      const text = `The site just texted you a code.\n\n${form}`;
      const message = { id: `ask${Math.random().toString(36).slice(2, 7)}`, role: 'agent', text, ts: Date.now(), asks: true };
      await g.store.saveView(task.id, { taskId: task.id, title, workflow: 'software-dev', workflowVersion: '1.40.0', stage: 'do', status: 'waiting',
        waitingFor: { kind: 'human', reason: 'input', detail: text, audience: ['@creator'] },
        messages: [{ id: 'm0', role: 'user', text: title, ts: Date.now() - 1000, author: `user:${user.id}` }, message],
        participants: [{ key: 'do', role: 'do', state: 'idle' }], actions: [{ name: 'followUp', kind: 'signal', label: 'Send', enabled: true }],
        state: {}, updatedAt: Date.now() } as unknown as TaskView);
      await g.store.appendEvent({ taskId: task.id, type: 'view.updated', ts: Date.now(), payload: { stage: 'do', status: 'waiting', waitingFor: 'human', waitingDetail: text } });
      return { task: (await g.store.getTask(task.id))!, item: `form:${message.id}:0` };
    };
    const stripe = await ask('Stripe account', codeForm('Stripe login code'));
    const vercel = await ask('Vercel team', codeForm('Vercel login code'));

    await step('a code naming Vercel answers Vercel\'s ask by itself, as his reply', async () => {
      expect((await fetch(link, { method: 'POST', body: JSON.stringify({ text: 'Your Vercel verification code is 448210' }) })).status).toBe(204);
      const answer = said.find((entry) => entry.taskId.includes(vercel.task.id));
      expect(answer?.text).toContain(`Re: Question · ${vercel.item}`);
      expect(answer?.text).toContain('448210');
      expect(said.some((entry) => entry.taskId.includes(stripe.task.id))).toBe(false);
    });

    await step('a code naming neither waits on the open code form: one tap on the code answers it', async () => {
      // Vercel's ask is answered in the conversation now (the workflow would record it so).
      const v = (await g.store.getTask(vercel.task.id))!.lastView!;
      await g.store.saveView(vercel.task.id, { ...v, status: 'active', waitingFor: undefined,
        messages: [...v.messages, { id: 'u1', role: 'user', text: `> Re: Question · ${vercel.item}\n\n- Vercel login code: 448210`, ts: Date.now(), author: `user:${user.id}` }] } as TaskView);
      const second = await ask('Linear workspace', codeForm('Linear login code'));
      said.length = 0;
      expect((await fetch(link, { method: 'POST', body: JSON.stringify({ text: 'Your verification code is 120934. It expires in 10 minutes.' }) })).status).toBe(204);
      expect(said).toEqual([]);
      await page.goto(`${g.url}/acme/website/tasks/${stripe.task.num}`);
      const offer = page.locator('form.ask-form.live .sms-offer');
      await offer.waitFor({ timeout: 10_000 });
      expect(await offer.locator('button.primary').innerText()).toBe('120934');
      if (shots) {
        await offer.locator('xpath=ancestor::form').scrollIntoViewIfNeeded();
        await page.locator('form.ask-form.live').first().screenshot({ path: path.join(shots, 'sms-offer.png') });
      }
      await offer.locator('button.primary').click();
      await expect.poll(() => said.find((entry) => entry.taskId.includes(stripe.task.id))?.text ?? '', { timeout: 10_000 }).toContain('120934');
      expect(said.some((entry) => entry.taskId.includes(second.task.id))).toBe(false);
      // Used on one ask: gone from the other.
      expect((await consoleRequest(context, g.url, 'GET', '/api/user/sms')).offers).toEqual([]);
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);
