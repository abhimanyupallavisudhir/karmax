// #1887: a page held on its way from a site agents use to one not lent (indike #96: Wikipedia's sign-in redirecting to
// auth.wikimedia.org) asks in words that name where it came from — "Let agents use wikimedia.org as you?" with
// "wikipedia.org’s sign-in goes there." under it — on the list row (For me), in the task's Needs you and in the bell's
// list (For you), with Allow · Deny, and both on a notification; a browser that sends no `from` keeps today's words. The real gateway and console; the extension stands in.
// Screens: KARMAX_SHOTS=<dir> npx vitest run tests/site-came-shots.browser.test.ts (light and dark, laptop and phone).
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { pushMessage } from '../src/collaboration/push-delivery.js';
import { alertText } from '../src/domain/alert-text.js';
import { askAlertTitle } from '../src/domain/ask-answers.js';

const SHOTS = process.env.KARMAX_SHOTS;
const PASSWORD = 'correct horse battery staple 42';
const LOGIN = 'https://en.wikipedia.org/w/index.php?title=Special:UserLogin&returnto=Main+Page';
const AUTH = 'https://auth.wikimedia.org/enwiki/wiki/Special:UserLogin?returnto=Main+Page';
let browser: Browser, g: HostedGateway;
beforeAll(async () => { browser = await launchChromium(); g = await hostedGateway(); }, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

type Command = { name: string; args: Record<string, unknown>; taskId?: string };
/** Ada's tavya extension, standing in: Wikipedia's sign-in redirects to auth.wikimedia.org, not lent, held on tavya's page. */
function extension(userId: string, came: (taskId: string) => Record<string, unknown>) {
  const connection = { id: 'c-owner', kind: 'extension', userId, grantId: 'g-owner', device: { id: 'd-owner', browser: 'Chrome', version: '1.10.0' },
    pages: new Set<string>(), attached: new Map(), learned: new Set<string>(), decides: true, credentials: true, characters: true, pending: new Map(),
    alive: true, lastHeard: Date.now(), connectedAt: Date.now(), helloAt: Date.now(), policy: { version: 0, json: '', acked: 0, waiters: [] }, ws: { readyState: 1 } };
  Object.assign((g.gateway as any).browserHub, {
    pick: () => connection, online: () => [connection], whenOnline: async () => false, policyHeld: async () => true,
    pushPolicy: (c: any, policy: unknown) => { c.policy.json = JSON.stringify(policy); c.policy.version++; c.policy.acked = c.policy.version; return c.policy.version; },
    commandOn: async (_c: unknown, command: Command) => command.name === 'new_page'
      ? { ok: false, error: 'Asks the person first.', code: 'needs_site', site: 'wikimedia.org', url: AUTH, acted: true, method: 'GET', page_id: 1,
        reason: 'signed-in', ...came(String(command.taskId ?? '')) }
      : { ok: true, data: { page_id: 1, url: AUTH } },
  });
}

it('names where the page came from on the row, in Needs you and in the bell; an old browser keeps today’s words', async () => {
  const { user, organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Indike' });
  await setRolloutStage(g.store, 'person-browser', 'on');
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.75', viewport: { width: 1280, height: 860 } });
  try {
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Articles' });
    // Which task's browser sends what: 1.10.0 says where it came from; 1.9.0 says nothing of it.
    const sends = new Map<string, Record<string, unknown>>();
    extension(user.id, (taskId) => sends.get(taskId) ?? {});
    const ceiling = await g.authorization.capabilities(`user:${user.id}`, project.id, organization.id);
    const ask = async (title: string, came: Record<string, unknown>) => {
      const task = await g.store.createTask({ projectId: project.id, title, workflow: 'just-do', workflowVersion: '1', params: { prompt: title },
        createdBy: { kind: 'user', userId: user.id } });
      await g.store.numberTask(task.id);
      sends.set(task.id, came);
      const view = (await g.store.taskSnapshotAsync(task.id))!;
      await g.store.saveView(task.id, { ...view, taskId: task.id, title, stage: 'do', status: 'active', updatedAt: Date.now(), actions: [],
        messages: [{ id: 'm0', role: 'user', text: title, ts: Date.now() - 60_000 }] } as any);
      const { token } = await g.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `user:${user.id}`, projectId: project.id,
        organizationId: organization.id, ceiling, grantorCaps: ceiling });
      const response = await fetch(`${g.url}/api/person-browser`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: 'new_page', url: LOGIN }) });
      const body: any = await response.json();
      expect(body, JSON.stringify(body)).toMatchObject({ status: 'waiting' });
      const requestId = (await consoleRequest(context, g.url, 'GET', `/api/tasks/${task.id}/status?answers=1`)).items
        .find((item: any) => item.kind === 'credential').requestId as string;
      return { task: (await g.store.getTask(task.id))!, requestId };
    };
    const wiki = await ask('Fix the typo on the Hindi grammar article', { from: 'wikipedia.org', redirect: true });
    const old = await ask('Check my Wikimedia Commons uploads', {});
    const QUESTION = 'Let agents use wikimedia.org as you?';
    const LINE = 'wikipedia.org’s sign-in goes there.';
    const WORDS = `${QUESTION} ${LINE}`;

    const item = (await consoleRequest(context, g.url, 'GET', `/api/tasks/${wiki.task.id}/status?answers=1`)).items.find((candidate: any) => candidate.kind === 'credential');
    expect(item).toMatchObject({ title: QUESTION, line: LINE, alertTitle: WORDS });
    expect(item.inlineAnswers.map((answer: any) => answer.label)).toEqual(['Allow', 'Deny']);
    const before = (await consoleRequest(context, g.url, 'GET', `/api/tasks/${old.task.id}/status?answers=1`)).items.find((candidate: any) => candidate.kind === 'credential');
    expect(before.title).toBe(QUESTION);
    expect(before.line).toBeUndefined();
    // For you (the bell's list, from the vault's requests): the same words.
    const vault = await consoleRequest(context, g.url, 'GET', `/api/vault/requests?organizationId=${organization.id}`);
    const asks = new Map(((vault.requests ?? vault) as any[]).map((r) => [r.id, [r.ask, r.line]]));
    expect(asks.get(wiki.requestId)).toEqual([QUESTION, LINE]);
    expect(asks.get(old.requestId)).toEqual([QUESTION, undefined]);

    const shoot = async (name: string) => {
      if (!SHOTS) return;
      await page.addStyleTag({ content: '.verify-banner { display: none !important; }' });
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.evaluate(() => (globalThis as any).document.fonts.ready);
      await page.waitForTimeout(150);
      await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
    };
    const row = (requestId: string) => page.locator(`[data-ask="credential:${requestId}"]`).first();
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme });
      for (const [device, size] of [['laptop', { width: 1280, height: 860 }], ['phone', { width: 390, height: 844 }]] as const) {
        await page.setViewportSize(size);
        await step(`${theme} ${device}: the rows of For me`, async () => {
          await page.goto(`${g.url}/${organization.slug}`);
          await row(wiki.requestId).waitFor();
          await row(old.requestId).waitFor();
          expect((await row(wiki.requestId).locator('.row-ask-q').innerText()).replace(/\s+/g, ' ').trim()).toBe(WORDS);
          expect((await row(old.requestId).locator('.row-ask-q').innerText()).replace(/\s+/g, ' ').trim()).toBe(QUESTION);
          expect(await row(wiki.requestId).locator('button').allInnerTexts()).toEqual(['Allow', 'Deny']);
          if (device === 'phone') {
            const overflow = await page.locator('.task-row').first().evaluate((el: any) => el.scrollWidth - el.clientWidth);
            expect(overflow).toBeLessThanOrEqual(1);
          }
          await shoot(`rows-${theme}-${device}`);
        });
        await step(`${theme} ${device}: the task's Needs you`, async () => {
          await page.goto(`${g.url}/${organization.slug}/articles/tasks/${wiki.task.num}${device === 'phone' ? '/status' : ''}`);
          await page.getByText(QUESTION).first().waitFor();
          await page.getByText(LINE).first().waitFor();
          if (device === 'phone') {
            await page.locator(`[data-todo-toggle="credential:${wiki.requestId}"]`).click();
            await page.locator(`[data-todo-id="credential:${wiki.requestId}"] button`, { hasText: 'Allow' }).waitFor();
          }
          await shoot(`needs-you-${theme}-${device}`);
        });
        await step(`${theme} ${device}: For you (the bell's list)`, async () => {
          await page.goto(`${g.url}/inbox`);
          await row(wiki.requestId).waitFor();
          expect((await row(wiki.requestId).locator('.row-ask-q').innerText()).replace(/\s+/g, ' ').trim()).toBe(WORDS);
          await shoot(`for-you-${theme}-${device}`);
        });
      }
    }

    // The notification: its template names where it came from; with Allow · Deny it shows the ask itself.
    const event = (await g.store.eventsSince(wiki.task.id, 0)).find((e) => e.type === 'credential.approval-requested')!;
    expect(event.payload).toMatchObject({ site: 'wikimedia.org', from: 'wikipedia.org', signIn: true });
    const inbox = { id: 'inbox_1', organizationId: organization.id, userId: user.id, eventSeq: event.seq, taskId: wiki.task.id, kind: 'approval-requested',
      urgency: 'high', unread: true, actionable: true, createdAt: 0 } as any;
    const task = { id: wiki.task.id, num: wiki.task.num, title: wiki.task.title };
    const plain = alertText({ kind: 'approval-requested', task, event: { type: event.type, payload: event.payload as any } } as any);
    expect(plain.title).toBe(`Lend wikimedia.org to #${wiki.task.num} (wikipedia.org’s sign-in)`);
    const withAnswers = pushMessage({ inbox, task, alert: plain } as any, { organization: { name: 'Indike', slug: organization.slug }, project: { name: 'Articles' },
      siteName: 'tavya', answers: item.inlineAnswers, item: item.id, itemTitle: askAlertTitle(item) } as any);
    expect(withAnswers.title).toBe(WORDS);
    if (SHOTS) fs.writeFileSync(path.join(SHOTS, 'push-messages.json'), JSON.stringify([withAnswers, { ...withAnswers, title: plain.title, answers: undefined }], null, 2));
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 240_000);
