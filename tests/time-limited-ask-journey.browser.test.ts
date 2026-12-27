// #1784, after #1519 (2026-12-27): a task the owner's CEO agent created asked,
// with pause(needs_input), for the Google SMS code just sent to his phone. Its
// ask went to the CEO agent (the nearest agent above it still working), which
// passed it on to him with escalate and no urgency: nothing rang, and the code
// lapsed.
//
// End to end, from the agent's pause through the real gateway and console:
// the ask is time-limited by its code field, so it names the task's person and
// rings critical, never asking the CEO agent; his Inbox row is critical, his
// phone gets one push saying what is wanted, and the task's page shows the
// form with a one-time-code field marked Time-limited.
// Screens: KARMAX_SCREENSHOT_DIR=<dir> npx vitest run tests/time-limited-ask-journey.browser.test.ts
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { BrowserDeliveryAdapter, DeliveryDispatcher } from '../src/collaboration/delivery.js';
import { PushDeliveryAdapter } from '../src/collaboration/push-delivery.js';
import { generateVapidKeys } from '../src/collaboration/web-push.js';
import { platformToolHandlers } from '../src/agent/tools.js';
import type { TaskView } from '../src/domain/types.js';

let browser: Browser, g: HostedGateway;
const PASSWORD = 'correct horse battery staple 42';
const shots = process.env.KARMAX_SCREENSHOT_DIR;
const bus = new KarmaxBus();
const vapid = generateVapidKeys();
const signals: Array<{ taskId: string; name: string }> = [];

const pushed: Array<{ url: string; headers: Record<string, string>; body: Buffer }> = [];
const fetcher = (async (url: string, init: RequestInit) => {
  pushed.push({ url, headers: init.headers as Record<string, string>, body: Buffer.from(init.body as Uint8Array) });
  return new Response(null, { status: 201 });
}) as unknown as typeof fetch;
const client = { workflow: {
  getHandle: (id: string) => ({ terminate: async () => undefined, signal: async (name: string) => { signals.push({ taskId: id, name }); },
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

/** #1519's question, word for word but for the number (its field says "text": its words make it a one-time code). */
const ASK = 'You approved Submit, so Google has just texted a 6-digit code to **+44 7700 900123** to confirm the Tavya Labs Ltd trader profile. These codes expire after a few minutes, so please send it as soon as it arrives.\n\n```form\n'
  + JSON.stringify({ title: 'Google verification code', fields: [
    { name: 'code', label: "6-digit code from Google's text to +44 7700 900123", type: 'text', placeholder: '123456' },
    { name: 'none', label: "No text arrived (I'll have Google resend it)", type: 'toggle', optional: true }] }) + '\n```';

/**
 * The phone's shade, drawn after Chrome on Android's layout: on 27 Dec what the owner got for #1519 (the CEO agent's
 * own critical notify, about the CEO task, opening the CEO's page; #1519's ask itself, passed on at normal, rang
 * nothing, nor did its three approval cards: the day's cap of six had been reached), and now the real push.
 */
async function notificationShot(file: string, after: { title: string; body: string }) {
  const icon = `data:image/png;base64,${fs.readFileSync(path.resolve('web/brand/diamond/icon-192.png')).toString('base64')}`;
  const esc = (text: string) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  const note = (title: string, body: string, when: string) => `<article class="note"><div class="head"><img class="small" src="${icon}"><span>Chrome · tavya.io · ${esc(when)}</span></div>
    <div class="row"><div class="text"><b>${esc(title)}</b><p>${esc(body)}</p></div><img class="large" src="${icon}"></div></article>`;
  const shade = (heading: string, notes: string, foot: string) => `<section class="phone"><div class="status"><span>9:41</span><span>▾ ◢ ▮</span></div><h1>${esc(heading)}</h1>${notes}<p class="foot">${esc(foot)}</p></section>`;
  const page = await browser.newPage({ viewport: { width: 860, height: 330 }, deviceScaleFactor: 2 });
  try {
    await page.setContent(`<style>
      body { margin: 0; font-family: 'Roboto', system-ui, sans-serif; background: #e9eef3; display: flex; gap: 28px; padding: 24px; align-items: flex-start; }
      .phone { width: 380px; background: #1f2328; border-radius: 28px; padding: 14px 12px 16px; box-shadow: 0 10px 30px #0003; }
      h1 { font: 600 15px system-ui; color: #c8ccd2; margin: 6px 4px 12px; }
      .status { display: flex; justify-content: space-between; color: #dfe3e8; font: 500 13px system-ui; padding: 2px 10px 8px; }
      .note { background: #2d3238; color: #eef1f4; border-radius: 22px; padding: 12px 14px; margin: 6px 0; }
      .head { display: flex; align-items: center; gap: 6px; font-size: 12px; color: #aeb5bd; }
      .small { width: 16px; height: 16px; border-radius: 50%; } .large { width: 40px; height: 40px; border-radius: 10px; }
      .row { display: flex; gap: 10px; align-items: center; margin-top: 4px; } .text { flex: 1; min-width: 0; }
      .text b { display: block; font-size: 15px; font-weight: 600; } .text p { margin: 2px 0 0; font-size: 14px; color: #c9ced4; }
      .foot { color: #aeb5bd; font: 12px system-ui; margin: 10px 6px 0; }
    </style>${shade('Before (27 Dec): rang for the CEO task', note('Google texted you a code: send it now', '#2 · CEO (Organization Co-ordinator)', 'now'),
      'Opened the CEO task, not the code form. #1519’s own ask: normal, rang nothing.')}${shade('After: rings for the task that asks', note(after.title, after.body, 'now'),
      'Critical, straight from the asking task; opens its code form.')}`);
    await page.screenshot({ path: file, fullPage: true });
  } finally { await page.close(); }
}

it('a sub-task\'s code request goes straight to its person, critical: Inbox, one push, and the code form on the page', async () => {
  const { user, organization } = await g.owner({ name: 'Abhi', email: 'abhi@example.test', password: PASSWORD, organization: 'Acme' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.95', viewport: { width: 1180, height: 900 } });
  const push = new PushDeliveryAdapter({ store: g.store, keys: async () => vapid, fetcher, publicUrl: g.url, siteName: async () => 'tavya' });
  const dispatcher = new DeliveryDispatcher(g.store, { browser: new BrowserDeliveryAdapter(), push });
  try {
    await signIn(context, g.url, 'abhi@example.test', PASSWORD);
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Website' });
    const ceo = await g.store.createTask({ projectId: project.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'run the company' }, createdBy: { kind: 'user', userId: user.id } });
    const task = await g.store.createTask({ projectId: project.id, title: 'Chrome Web Store trader', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'register the trader', 'agent:do': { provider: 'mock' } } as any,
      createdBy: { kind: 'task-agent', taskId: ceo.id, role: 'do' } as any });
    await g.store.numberTask(ceo.id);
    await g.store.numberTask(task.id);
    const num = (await g.store.getTask(task.id))!.num;
    const prompt = { id: 'm0', role: 'user', text: 'register the trader', ts: Date.now() - 60_000, author: `task:${ceo.id}`, authorLabel: 'Task #1' };
    const view = (extra: Partial<TaskView>): TaskView => ({ taskId: task.id, title: task.title, workflow: task.workflow, stage: 'do', status: 'active',
      messages: [prompt], actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], state: {}, updatedAt: Date.now(), ...extra } as any);
    await g.store.saveView(task.id, view({}));
    const caps = ['task:read', 'task:conversation:message', 'task:escalate'] as any;
    const agent = (await g.tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: project.id,
      organizationId: organization.id, ceiling: caps, grantorCaps: caps } as any)).token;
    const phone = browserKeys();
    await g.store.savePushSubscription(user.id, { endpoint: 'https://fcm.googleapis.com/fcm/send/abhi-phone', keys: phone.keys, label: 'Chrome on Android' });
    const inboxRow = async () => (await consoleRequest<any[]>(context, g.url, 'GET', `/api/inbox?organizationId=${organization.id}`)).find((item) => item.taskId === task.id);

    await step('he has the task open, behind another window', async () => {
      await page.goto(`${g.url}/acme/website/tasks/${num}`);
      await page.locator('#task-title, .task-title, h1, h2').first().waitFor();
      await page.waitForResponse((response) => response.url().includes('/api/inbox?'), { timeout: 10_000 }).catch(() => undefined);
      await page.evaluate(() => { (globalThis as unknown as { document: { hasFocus(): boolean } }).document.hasFocus = () => false; });
    });

    let needsInput: any;
    await step('the agent pauses with its code form, naming nobody and no urgency: the tool asks his person, critical', async () => {
      const handlers = platformToolHandlers({ handle: { kind: 'none' } } as any, { taskId: task.id,
        requestWait: async (wait: any) => { needsInput = wait.needsInput; return {}; },
        platformRequest: async (method: string, url: string) => {
          const response = await fetch(`${g.url}${url}`, { method, headers: { authorization: `Bearer ${agent}`, origin: g.url } });
          if (!response.ok) throw new Error(`${method} ${url}: ${response.status} ${await response.text()}`);
          return response.json();
        } } as any);
      const said = await handlers.pause!({ needs_input: true, message: ASK, headline: "Send Google's text code" });
      expect(said).toMatch(/^Asking this task's person now, ringing critical \(time-limited: 10 min\)/);
      expect(needsInput).toMatchObject({ audience: ['@creator'], urgency: 'critical', expiresInMinutes: 10 });
    });

    await step('parked as the workflow parks a people-ask: his Inbox row is critical and his phone gets one push', async () => {
      // software-dev: an ask naming people is a `human` wait with its urgency, the question said in the conversation.
      const asked = { id: 'ask-1', role: 'agent', text: ASK, ts: Date.now(), asks: true };
      await g.store.saveView(task.id, view({ status: 'waiting', messages: [prompt, asked] as any,
        waitingFor: { kind: 'human', audience: needsInput.audience, detail: ASK, urgency: needsInput.urgency, headline: needsInput.headline } }));
      await expect.poll(inboxRow, { timeout: 10_000 }).toMatchObject({ urgency: 'critical', unread: true, actionable: true });
      await dispatcher.drain();
      expect(pushed).toHaveLength(1);
      const message = decrypt(pushed[0]!.body, phone);
      expect(message).toMatchObject({ title: "Send Google's text code", body: `#${num} · Chrome Web Store trader`, urgency: 'critical', tag: `tavya:${task.id}` });
      // The CEO agent was never asked: no message or signal to its task.
      expect(signals.filter((s) => s.taskId === ceo.id)).toEqual([]);
      if (shots) {
        fs.mkdirSync(shots, { recursive: true });
        fs.writeFileSync(path.join(shots, 'time-limited-push.json'), JSON.stringify(message, null, 2));
        await notificationShot(path.join(shots, 'time-limited-notification.png'), message);
      }
    });

    await step('the page shows the alert and the form: a one-time-code field, marked Time-limited', async () => {
      const form = page.locator('form.ask-form.live.time-limited').first();
      await form.waitFor({ timeout: 10_000 });
      const code = form.locator('input.ask-code');
      expect(await code.getAttribute('autocomplete')).toBe('one-time-code');
      expect(await code.getAttribute('inputmode')).toBe('numeric');
      expect(await form.locator('.ask-limit').innerText()).toBe('Time-limited');
      await code.fill('871169');
      if (shots) {
        await form.scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(shots, 'time-limited-ask.png') });
        await form.screenshot({ path: path.join(shots, 'time-limited-ask-form.png') });
      }
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);
