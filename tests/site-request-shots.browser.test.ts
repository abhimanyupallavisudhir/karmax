// #1874: a fill on a site the login does not list asks to add it (wiki features/login-sites § Adding a site). The real
// gateway and console: an agent's fill_credential in its person's browser is refused on onlinebanking.natwest.com, and
// tavya asks "Let agents use “NATWEST 9352” on onlinebanking.natwest.com?" — on the list row, in the task's Needs you,
// and in the bell's list, each with Allow · Deny — and the notification's words and buttons are the server's.
// Screens: KARMAX_SHOTS=<dir> npx vitest run tests/site-request-shots.browser.test.ts (light and dark, laptop and
// phone; it also writes <dir>/push-messages.json for scripts/push-buttons-shot.mts).
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { setRolloutStage } from '../src/platform/early-access.js';
import { pushAnswers, pushMessage } from '../src/collaboration/push-delivery.js';
import { alertText } from '../src/domain/alert-text.js';

const SHOTS = process.env.KARMAX_SHOTS;
const PASSWORD = 'correct horse battery staple 42';
let browser: Browser, g: HostedGateway;
beforeAll(async () => { browser = await launchChromium(); g = await hostedGateway(); }, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

type Command = { name: string; args: Record<string, unknown> };
/** The person's tavya extension, standing in: the field is on `origin`, refused unless the login lists its site. */
function extension(userId: string, origin: () => string) {
  const connection = { id: 'c-owner', kind: 'extension', userId, grantId: 'g-owner', device: { id: 'd-owner', browser: 'Chrome', version: '1.8.1' },
    pages: new Set<string>(), attached: new Map(), learned: new Set<string>(), decides: true, credentials: true, characters: true, focused: true, pending: new Map(),
    alive: true, lastHeard: Date.now(), connectedAt: Date.now(), helloAt: Date.now(), policy: { version: 0, json: '', acked: 0, waiters: [] }, ws: { readyState: 1 } };
  Object.assign((g.gateway as any).browserHub, {
    pick: () => connection, online: () => [connection], whenOnline: async () => false, policyHeld: async () => true,
    pushPolicy: (c: any, policy: unknown) => { c.policy.json = JSON.stringify(policy); c.policy.version++; c.policy.acked = c.policy.version; return c.policy.version; },
    commandOn: async (_c: unknown, command: Command) => {
      const page = `${origin()}/login`;
      if (command.name !== 'fill_credential') return { ok: true, data: { page_id: 1, url: page } };
      const host = new URL(origin()).hostname;
      const domains = (command.args.domains as string[]) ?? [];
      if (domains.some((domain) => host === domain || host.endsWith(`.${domain}`))) return { ok: true, data: { page_id: 1, url: page, checked: true } };
      return { ok: false, error: `Refused: the field is on ${origin()}.`, code: 'origin_mismatch', origin: origin(), page };
    },
  });
}

it('asks to add the site on the row, in Needs you and in the bell, with Allow · Deny; a different domain is flagged', async () => {
  const { user, organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Northwind' });
  await setRolloutStage(g.store, 'person-browser', 'on');
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.74', viewport: { width: 1280, height: 860 } });
  try {
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Money' });
    const vault = new VaultItems(g.store, g.broker, g.directory, organization.id);
    // #1566's login, as the pass-git connector mirrored it (not the real item: its shape).
    const natwest = await vault.save({ type: 'login', label: 'finances/banks/NATWEST 9352', domains: ['digidocs.natwest.com'],
      secrets: { password: 'pw' }, named: [{ name: 'CRN', value: '1234567890' }], policy: { use: 'auto', reveal: 'ask' },
      provenance: { source: 'connector:pass-git', externalId: 'finances/banks/NATWEST 9352', syncedAt: Date.now(), passNotesVersion: 4 } });
    let origin = 'https://www.onlinebanking.natwest.com';
    extension(user.id, () => origin);
    const ceiling = await g.authorization.capabilities(`user:${user.id}`, project.id, organization.id);
    const ask = async (title: string) => {
      const task = await g.store.createTask({ projectId: project.id, title, workflow: 'just-do', workflowVersion: '1', params: { prompt: title },
        createdBy: { kind: 'user', userId: user.id } });
      await g.store.numberTask(task.id);
      // Working on it: the agent opened the bank's sign-in page in Ada's browser.
      const view = (await g.store.taskSnapshotAsync(task.id))!;
      await g.store.saveView(task.id, { ...view, taskId: task.id, title, stage: 'do', status: 'active', updatedAt: Date.now(), actions: [],
        messages: [{ id: 'm0', role: 'user', text: title, ts: Date.now() - 60_000 }] } as any);
      const { token } = await g.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `user:${user.id}`, projectId: project.id,
        organizationId: organization.id, ceiling, grantorCaps: ceiling });
      const response = await fetch(`${g.url}/api/vault/fill`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ itemId: natwest.id, field: 'CRN', uid: '12' }) });
      const body: any = await response.json();
      expect(body, JSON.stringify(body)).toMatchObject({ status: 'needs_approval', code: 'site_not_listed' });
      return { task: (await g.store.getTask(task.id))!, requestId: body.requestId as string };
    };
    const same = await ask('Send £100 from NatWest');
    origin = 'https://secure.rbs.co.uk';
    const other = await ask('Check the RBS card statement');

    const status = await consoleRequest(context, g.url, 'GET', `/api/tasks/${same.task.id}/status?answers=1`);
    const item = status.items.find((candidate: any) => candidate.kind === 'credential');
    expect(item).toMatchObject({ title: 'Let agents use “NATWEST 9352” on onlinebanking.natwest.com?', line: 'Same domain (natwest.com) as its sites: digidocs.natwest.com',
      alertTitle: 'Add onlinebanking.natwest.com to the natwest.com login?' });
    expect(item.inlineAnswers.map((answer: any) => answer.label)).toEqual(['Allow', 'Deny']);

    const shoot = async (name: string, target: Page | ReturnType<Page['locator']>) => {
      if (!SHOTS) return;
      // Not this ask's: the unconfirmed-email and alerts banners of a fresh test account.
      await page.addStyleTag({ content: '.verify-banner { display: none !important; }' });
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.evaluate(() => (globalThis as any).document.fonts.ready);
      await page.waitForTimeout(150);
      await target.screenshot({ path: path.join(SHOTS, `${name}.png`) });
    };
    const row = (taskId: string) => page.locator(`[data-ask="credential:${taskId === same.task.id ? same.requestId : other.requestId}"]`).first();
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme });
      for (const [device, size] of [['laptop', { width: 1280, height: 860 }], ['phone', { width: 390, height: 844 }]] as const) {
        await page.setViewportSize(size);
        await step(`${theme} ${device}: the rows of For me`, async () => {
          await page.goto(`${g.url}/${organization.slug}`);
          await row(same.task.id).waitFor();
          await row(other.task.id).waitFor();
          expect(await row(same.task.id).locator('.row-ask-q').innerText()).toMatch(/^Let agents use “NATWEST 9352” on onlinebanking\.natwest\.com\?\s+Same domain \(natwest\.com\) as its sites: digidocs\.natwest\.com$/);
          expect(await row(same.task.id).locator('button').allInnerTexts()).toEqual(['Allow', 'Deny']);
          expect(await row(other.task.id).locator('.ask-line-warn').innerText()).toBe('⚠ Another domain than its sites: digidocs.natwest.com');
          if (device === 'phone') {
            const overflow = await page.locator('.task-row').first().evaluate((el: any) => el.scrollWidth - el.clientWidth);
            expect(overflow).toBeLessThanOrEqual(1);
          }
          await shoot(`rows-${theme}-${device}`, page);
        });
        await step(`${theme} ${device}: the task's Needs you`, async () => {
          await page.goto(`${g.url}/${organization.slug}/money/tasks/${same.task.num}${device === 'phone' ? '/status' : ''}`);
          const needs = page.locator(`[data-todo-id="credential:${same.requestId}"], [data-item="credential:${same.requestId}"]`).first();
          await page.getByText('Let agents use “NATWEST 9352” on onlinebanking.natwest.com?').first().waitFor();
          await page.getByText('Same domain (natwest.com) as its sites: digidocs.natwest.com').first().waitFor();
          void needs;
          if (device === 'phone') {
            // The Status tab: its answers under the item, opened.
            await page.locator(`[data-todo-toggle="credential:${same.requestId}"]`).click();
            await page.locator(`[data-todo-id="credential:${same.requestId}"] button`, { hasText: 'Allow' }).waitFor();
          }
          await shoot(`needs-you-${theme}-${device}`, page);
        });
        await step(`${theme} ${device}: the bell's list`, async () => {
          await page.goto(`${g.url}/inbox`);
          await row(same.task.id).waitFor();
          await shoot(`bell-${theme}-${device}`, page);
        });
      }
    }

    // The notification: the server's own words and buttons for each ask (what scripts/push-buttons-shot.mts draws).
    if (SHOTS) {
      const messages = [];
      for (const { task, requestId } of [same, other]) {
        const ask = (await consoleRequest(context, g.url, 'GET', `/api/tasks/${task.id}/status?answers=1`)).items.find((candidate: any) => candidate.id === `credential:${requestId}`);
        const title = ask.alertTitle ?? ask.title;
        const answers = pushAnswers(ask.inlineAnswers, ask.id, title);
        const inbox = { id: `inbox_${task.num}`, organizationId: organization.id, userId: user.id, eventSeq: 1, taskId: task.id, kind: 'approval-requested',
          urgency: 'critical', unread: true, actionable: true, createdAt: 0 } as any;
        const event = { type: 'credential.approval-requested', payload: { itemType: 'login', kind: 'site' } };
        messages.push({ ...pushMessage({ inbox, task, alert: alertText({ kind: 'approval-requested', task, event, siteName: 'tavya' } as any) },
          { organization: { name: 'Northwind', slug: organization.slug }, project: { name: 'Money' }, siteName: 'tavya', answers: ask.inlineAnswers, item: ask.id, itemTitle: title } as any),
        said: answers.said });
      }
      fs.writeFileSync(path.join(SHOTS, 'push-messages.json'), JSON.stringify(messages, null, 2));
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 240_000);
