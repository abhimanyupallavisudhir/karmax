// #1494 (2026-12-15): #1456, a task its owner's CEO agent created, asked him
// critically for a Google SMS code (escalate_to_human, @creator). He got no
// Inbox row, no in-page alert and nothing on his devices: a message from the
// CEO woke the task a minute later and its lifecycle tick discharged the row
// (taking the alert with it), the Status card read the CEO's note as the
// answer, and the next ask, 2 min 46 s later, was dropped by the ring cap.
//
// End to end, from the agent's escalate_to_human through the real gateway and
// console to: the row in the person's Inbox API, a push to a (fake) push
// service saying what is wanted (#1546: the agent's headline, never the ask's
// words), and the alert on the task's page; then
// a wake, a turn restart, a system note and the CEO's message each leave all
// three in place, and a second ask rings a minute after the first, not never.
import crypto from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { KarmaxApi } from '../src/platform/api.js';
import { BrowserDeliveryAdapter, DeliveryDispatcher } from '../src/collaboration/delivery.js';
import { PushDeliveryAdapter } from '../src/collaboration/push-delivery.js';
import { generateVapidKeys } from '../src/collaboration/web-push.js';
import { askReachNoticeKey, RING_FLOOR_MS, RING_INTERVAL_MS } from '../src/domain/alert-reach.js';
import type { TaskView } from '../src/domain/types.js';

let browser: Browser, g: HostedGateway;
const PASSWORD = 'correct horse battery staple 42';
const shots = process.env.KARMAX_SCREENSHOT_DIR;
const bus = new KarmaxBus();
const vapid = generateVapidKeys();

/** The fake push service: what reached it, and the browser's keys to read it with. */
const pushed: Array<{ url: string; headers: Record<string, string>; body: Buffer }> = [];
const fetcher = (async (url: string, init: RequestInit) => {
  pushed.push({ url, headers: init.headers as Record<string, string>, body: Buffer.from(init.body as Uint8Array) });
  return new Response(null, { status: 201 });
}) as unknown as typeof fetch;

/** The workflow, as far as escalate_to_human sees it: a run it stops and the run it starts. */
const client = { workflow: {
  getHandle: (id: string) => ({ terminate: async () => undefined,
    // A task already waiting on people rewords its question in place: the workflow says it and waits on the new words.
    signal: async (name: string, payload: any) => {
      if (name !== 'reroute' || !payload?.message) return;
      const view = (await g.store.getTask(id))!.lastView!;
      await g.store.saveView(id, { ...view, messages: [...view.messages, payload.message],
        waitingFor: { kind: 'human', audience: payload.audience, detail: payload.detail }, updatedAt: Date.now() });
    },
    // The live run answers with the view it publishes.
    query: async (name: string) => name === 'view' ? (await g.store.getTask(id))?.lastView : [],
    describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }) }),
  start: async () => ({ runId: 'run-2' }),
} } as any;

beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway(() => ({ bus, client, pushKeys: async () => vapid, deliveryChannels: ['browser', 'push'] }));
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

function browserKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return { ecdh, auth, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } };
}

/** The browser's side of RFC 8291: what the push service hands the device. */
function decrypt(body: Buffer, keys: ReturnType<typeof browserKeys>): any {
  const salt = body.subarray(0, 16), idlen = body[20]!, asPublic = body.subarray(21, 21 + idlen);
  const secret = keys.ecdh.computeSecret(asPublic);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, keys.auth, Buffer.concat([Buffer.from('WebPush: info\0'), keys.ecdh.getPublicKey(), asPublic]), 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const record = body.subarray(21 + idlen);
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(record.subarray(record.length - 16));
  const padded = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  return JSON.parse(padded.subarray(0, end).toString('utf8'));
}

const SMS_FORM = '```form\n{"title": "Google SMS code", "fields": [{"name": "code", "label": "6-digit code", "placeholder": "123456"}]}\n```';
const FIRST = `Google has just texted a 6-digit code to your phone. Please reply with it now; it expires in a few minutes.\n\n${SMS_FORM}`;
const SECOND = `Google has just sent a new 6-digit code (the first expired). Reply with the new one.\n\n${SMS_FORM}`;
const THIRD = `Google sent the new code by SMS just now. Reply with it.\n\n${SMS_FORM}`;

it('a critical ask from an agent-created task reaches its owner: Inbox, push and the page, through a wake, a restart and the CEO', async () => {
  const { user, organization } = await g.owner({ name: 'Abhi', email: 'abhi@example.test', password: PASSWORD, organization: 'Acme' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.94', viewport: { width: 1280, height: 860 } });
  const api = new KarmaxApi({ store: g.store, client, taskQueue: 'test', tokens: g.tokens, authorization: g.authorization, bus, hosted: true } as any);
  const push = new PushDeliveryAdapter({ store: g.store, keys: async () => vapid, fetcher, publicUrl: g.url, siteName: async () => 'tavya' });
  const dispatcher = new DeliveryDispatcher(g.store, { browser: new BrowserDeliveryAdapter(), push });
  try {
    await signIn(context, g.url, 'abhi@example.test', PASSWORD);
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Website' });
    // His CEO task, and the task its agent created: '@creator' is him.
    const ceo = await g.store.createTask({ projectId: project.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'run the company' }, createdBy: { kind: 'user', userId: user.id } });
    const task = await g.store.createTask({ projectId: project.id, title: 'Verify the Google account', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'verify the account', 'agent:do': { provider: 'mock' } } as any,
      createdBy: { kind: 'task-agent', taskId: ceo.id, role: 'do' } as any });
    await g.store.numberTask(ceo.id);
    await g.store.numberTask(task.id);
    const num = (await g.store.getTask(task.id))!.num;
    const prompt = { id: 'm0', role: 'user', text: 'verify the account', ts: Date.now() - 60_000, author: `task:${ceo.id}`, authorLabel: 'Task #1' };
    const working = (messages: unknown[]): TaskView => ({ taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'active',
      messages, actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], state: {}, updatedAt: Date.now() } as any);
    await g.store.saveView(task.id, working([prompt]));
    const caps = ['task:read', 'task:conversation:message', 'task:escalate'] as any;
    const agent = (await g.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
      organizationId: organization.id, ceiling: caps, grantorCaps: caps } as any)).token;
    // His phone, push on (Chrome on Android).
    const phone = browserKeys();
    await g.store.savePushSubscription(user.id, { endpoint: 'https://fcm.googleapis.com/fcm/send/abhi-phone', keys: phone.keys, label: 'Chrome on Android' });

    const inboxRow = async () => (await consoleRequest<any[]>(context, g.url, 'GET', `/api/inbox?organizationId=${organization.id}`))
      .find((item) => item.taskId === task.id);
    const alert = page.locator('#notification-alerts > .notification-alert');
    const statusAsk = async () => {
      const status = await consoleRequest<any>(context, g.url, 'GET', `/api/tasks/${task.id}/status`);
      return (status.items ?? status.todos ?? status).find?.((item: any) => String(item.id).startsWith('form:'));
    };

    await step('he has the task open', async () => {
      await page.goto(`${g.url}/acme/website/tasks/${num}`);
      await page.locator('#task-title, .task-title, h1, h2').first().waitFor();
      // The console has read its inbox once (arrivals are announced after the first list).
      await page.waitForResponse((response) => response.url().includes('/api/inbox?'), { timeout: 10_000 }).catch(() => undefined);
    });

    let reached: string[] = [];
    await step('the agent asks critically: an Inbox row, a push saying what is wanted, and the alert on his page', async () => {
      // The page is open behind another window: the ask stays unread, so it rings. (Read at the task, nothing rings: #1546.)
      await page.evaluate(() => { (globalThis as unknown as { document: { hasFocus(): boolean } }).document.hasFocus = () => false; });
      const held = await api.escalateToHuman(agent, { audience: ['@creator'], message: FIRST, urgency: 'critical',
        headline: 'Send the Google SMS code' }) as any;
      reached = held.reached;
      expect(reached).toEqual(['Abhi: push to 1 device']);
      // Its turn stopped inside the call: its next one is told.
      expect(await g.store.kvGet(askReachNoticeKey(task.id, 'do'))).toMatch(/^Your question at \d\d:\d\d UTC reached Abhi: push to 1 device\.$/);
      expect(await inboxRow()).toMatchObject({ kind: 'escalated', urgency: 'critical', unread: true, actionable: true,
        ask: 'Google has just texted a 6-digit code to your phone. Please reply with it now; it expires in a few minutes.' });
      await dispatcher.drain();
      expect(pushed).toHaveLength(1);
      expect(pushed[0]!.url).toBe('https://fcm.googleapis.com/fcm/send/abhi-phone');
      expect(pushed[0]!.headers).toMatchObject({ urgency: 'high' });
      const message = decrypt(pushed[0]!.body, phone);
      // What is wanted, then the task; one notification per task (#1546).
      expect(message).toMatchObject({ title: 'Send the Google SMS code', body: `#${num} · Verify the Google account`, urgency: 'critical',
        tag: `tavya:${task.id}`, url: `/acme/website/tasks/${num}/status?push=${message.id}` });
      // Never the ask's own words, nor the form: no code, field, placeholder or fence.
      expect(JSON.stringify(message)).not.toMatch(/123456|form|6-digit|texted/);
      expect(await g.store.listPushSends(user.id)).toEqual([expect.objectContaining({ service: 'fcm.googleapis.com', outcome: 'accepted', status: 201 })]);
      await expect.poll(() => alert.count(), { timeout: 10_000 }).toBe(1);
      expect(await alert.innerText()).toContain('Google has just texted a 6-digit code');
      expect(await statusAsk()).toMatchObject({ done: false });
      if (shots) await page.screenshot({ path: path.join(shots, 'ask-alert-journey.png') });
    });

    // What woke #1456 at 20:51, and what else restarts a turn: each re-publishes the task as working.
    const messages: any[] = [prompt, { id: 'ask-1', role: 'agent', text: FIRST, ts: Date.now(), to: ['@creator'] }];
    const wake = async (label: string, message?: Record<string, unknown>, event?: string) => {
      await step(`${label}: the row, the alert and the Status card's ask stay`, async () => {
        // A tick that changes its state re-reads the inbox on the page; one that changes nothing need not.
        const reread = page.waitForResponse((response) => response.url().includes('/api/inbox?'), { timeout: 3_000 }).catch(() => undefined);
        if (message) messages.push({ id: `w${messages.length}`, ts: Date.now(), ...message });
        if (event) await g.store.appendEvent({ taskId: task.id, type: event, ts: Date.now(), payload: { role: 'do' } });
        await g.store.saveView(task.id, working([...messages]));
        await reread;
        expect(await inboxRow()).toMatchObject({ kind: 'escalated', urgency: 'critical' });
        await page.waitForTimeout(300);
        expect(await alert.count()).toBe(1);
        expect(await statusAsk()).toMatchObject({ done: false });
      });
    };
    await wake('the CEO\'s message wakes it', { role: 'user', author: `task:${ceo.id}`, authorLabel: 'Task #1', text: 'Port 9222 is taken by #1492: use 9223.', to: ['agent:do'] });
    await wake('its turn restarts', undefined, 'turn.resumed');
    await wake('a system note', { role: 'system', text: '[tavya] The agent was interrupted and resumed.' });
    await wake('its own progress note', { role: 'agent', text: 'Waiting for the code; switched the browser to port 9223.' });

    await step('a second ask 30 s on: new on his page at once, its ring a minute after the first, never dropped', async () => {
      const held = await api.escalateToHuman(agent, { audience: ['@creator'], message: SECOND, urgency: 'critical' }) as any;
      expect(held.reached[0]).toMatch(/^Abhi: push to 1 device at \d\d:\d\d UTC \(they were rung about this task a moment ago\)$/);
      const row = await inboxRow();
      expect(row).toMatchObject({ kind: 'escalated', urgency: 'critical', ask: 'Google has just sent a new 6-digit code (the first expired). Reply with the new one.' });
      await expect.poll(async () => (await alert.innerText().catch(() => '')), { timeout: 10_000 }).toContain('Google has just sent a new 6-digit code');
      // Held, not dropped: its push waits in the outbox until a minute after the first ring.
      await dispatcher.drain();
      expect(pushed).toHaveLength(1);
      const waiting = (await g.store.db.prepare("SELECT nextAt FROM delivery_outbox WHERE inboxId=? AND channel='push' AND state='pending'").get(row.id)) as { nextAt: number };
      const first = (await g.store.listPushSends(user.id))[0]!.at;
      expect(Number(waiting.nextAt)).toBeGreaterThan(Date.now());
      expect(Number(waiting.nextAt)).toBeLessThanOrEqual(first + RING_FLOOR_MS + 2_000);
      // The hold ends: it goes.
      await g.store.db.prepare("UPDATE delivery_outbox SET nextAt=? WHERE inboxId=? AND channel='push' AND state='pending'").run(Date.now() - 1, row.id);
      await dispatcher.drain();
      expect(pushed).toHaveLength(2);
      // The same task's notification, replaced; critical alerts again. No headline this time: a fixed line.
      expect(decrypt(pushed[1]!.body, phone)).toMatchObject({ title: `Reply to #${num}`, tag: `tavya:${task.id}`, renotify: true });
    });

    await step('a reworded copy replacing it is the same ask: closed before the turn stops, its ring 5 minutes after the last', async () => {
      const second = ((await g.store.getTask(task.id))!.lastView!.messages as any[]).findLast((m) => m.text === SECOND)!;
      // When the last ring was due (this test sent it early; production sends it then).
      const lastRing = Number(((await g.store.db.prepare('SELECT at FROM alert_rings WHERE userId=? AND taskId=?').get(user.id, task.id)) as { at: number }).at);
      await api.escalateToHuman(agent, { audience: ['@creator'], message: THIRD, urgency: 'critical', replaces: `form:${second.id}:0` });
      const status = await consoleRequest<any>(context, g.url, 'GET', `/api/tasks/${task.id}/status`);
      expect(status.items.find((item: any) => item.id === `form:${second.id}:0`)).toMatchObject({ replaced: expect.anything() });
      const row = await inboxRow();
      const waiting = (await g.store.db.prepare("SELECT nextAt FROM delivery_outbox WHERE inboxId=? AND channel='push' AND state='pending'").get(row.id)) as { nextAt: number };
      expect(Math.abs(Number(waiting.nextAt) - (lastRing + RING_INTERVAL_MS))).toBeLessThan(2_000);
    });

    await step('his answer closes the ask: the row, its waiting ring and the alert go', async () => {
      const said = (await g.store.getTask(task.id))!.lastView!.messages as any[];
      await g.store.saveView(task.id, working([...said, { id: 'u-answer', role: 'user', author: `user:${user.id}`, authorLabel: 'Abhi',
        text: '- 6-digit code: 482913', ts: Date.now() + 1 }]));
      await expect.poll(inboxRow, { timeout: 10_000 }).toBeUndefined();
      await expect.poll(() => alert.count(), { timeout: 10_000 }).toBe(0);
      expect((await g.store.db.prepare("SELECT COUNT(*) n FROM delivery_outbox WHERE channel='push' AND state='pending'").get()) as any).toMatchObject({ n: 0 });
      // …and the notification on his phone goes when its browser next hears from tavya (its next push, a page
      // opened there: /api/push/open-tags no longer lists it), never by a silent push (#1673: once Chrome's
      // silent budget is spent it posts "This site has been updated in the background" in its place).
      const before = pushed.length;
      expect(await push.sweepClears()).toBe(1);
      expect(pushed).toHaveLength(before);
      expect(await consoleRequest<any>(context, g.url, 'GET', '/api/push/open-tags')).toMatchObject({ tags: [] });
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);
