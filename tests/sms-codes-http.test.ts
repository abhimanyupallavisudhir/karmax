import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';

/**
 * #1855: a person's phone forwards its texts to POST /api/sms with its own token; a one-time code answers their
 * open code ask as their own form answer, through the API, and everything else is dropped. Real gateway, real Better
 * Auth and authorization; the workflow is a stub that records the follow-up signal the answer becomes.
 */
let f: AppGrantFixture;
const signals: Array<{ workflowId: string; name: string; args: any[] }> = [];
beforeAll(async () => {
  f = await appGrantFixture();
  // The task's workflow: a stub that records what is signalled to it (the API's own client).
  const api = (f.g.gateway as any).deps.api;
  api.deps.client = { workflow: { getHandle: (workflowId: string) => ({
    query: async () => [],
    signal: async (name: string, ...args: any[]) => { signals.push({ workflowId, name, args }); },
    executeUpdate: async (name: string, options: any) => { signals.push({ workflowId, name, args: options?.args ?? [] }); return undefined; },
    describe: async () => ({ status: { name: 'RUNNING' } }),
  }) } };
}, 60_000);
afterAll(async () => { await f?.g.close(); });
const made: string[] = [];
beforeEach(async () => {
  signals.length = 0;
  // Each case starts with no phone and no ask open: the earlier cases' tasks end (the stub never records an answer).
  for (const device of (await f.call('GET', '/api/user/sms')).body.devices ?? []) await f.call('DELETE', `/api/user/sms/devices/${device.id}`);
  for (const id of made.splice(0)) {
    await f.g.store.saveView(id, { ...(await f.g.store.getTask(id))!.lastView, status: 'done', waitingFor: undefined } as never);
    await f.g.store.appendEvent({ taskId: id, type: 'view.updated', ts: Date.now(), payload: { stage: 'done', status: 'done' } });
  }
});

const form = (title: string, fields: unknown[] = [{ name: 'code', type: 'code', label: 'Code' }]) =>
  '```form\n' + JSON.stringify({ title, fields }) + '\n```';

/** A task of the owner's waiting on a code form, as a `pause(needs_input)` leaves it: its view and the inbox row. */
async function codeAsk(title: string, ask = form(`${title} code`), at = Date.now()) {
  const { store } = f.g;
  const task = await store.createTask({ projectId: f.site.id, title, workflow: 'software-dev', workflowVersion: '1.40.0',
    params: { prompt: title }, createdBy: { kind: 'user', userId: f.user.id } } as never);
  const message = { id: `a${Math.random().toString(36).slice(2, 8)}`, role: 'agent', text: `I need the code you were texted.\n\n${ask}`, ts: at, asks: true };
  await store.saveView(task.id, { taskId: task.id, title, workflow: 'software-dev', workflowVersion: '1.40.0', stage: 'do', status: 'waiting',
    waitingFor: { kind: 'human', reason: 'input', detail: message.text, audience: ['@creator'] },
    messages: [{ id: 'm0', role: 'user', text: title, ts: at - 1000, author: `user:${f.user.id}` }, message],
    participants: [{ key: 'do', role: 'do', state: 'idle' }], actions: [{ kind: 'signal', name: 'followUp', label: 'Send' }], state: {}, updatedAt: at } as never);
  await store.appendEvent({ taskId: task.id, type: 'view.updated', ts: at, payload: { stage: 'do', status: 'waiting', waitingFor: 'human',
    waitingDetail: message.text } });
  made.push(task.id);
  return { task, item: `form:${message.id}:0` };
}

async function phone(platform = 'iphone') {
  const added = await f.call('POST', '/api/user/sms/devices', undefined, { platform });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  expect(added.body.token).toMatch(/^tvs_/);
  return added.body as { device: { id: string }; token: string };
}

const text = (token: string, body: unknown, contentType = 'application/json') => fetch(`${f.g.url}/api/sms`, { method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': contentType }, body: typeof body === 'string' ? body : JSON.stringify(body) });

const answers = () => signals.filter((signal) => JSON.stringify(signal.args).includes('Re: Question'));

describe('POST /api/sms', () => {
  it('a code for the one open code ask answers it as the person, addressed to its agent, and is logged without the text', async () => {
    const { token, device } = await phone();
    const { task, item } = await codeAsk('Google Cloud signup');
    const response = await text(token, { text: 'G-482913 is your Google verification code.', from: '22000' });
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    const sent = answers();
    expect(sent).toHaveLength(1);
    const said = JSON.stringify(sent[0]!.args);
    expect(said).toContain(`> Re: Question · ${item}`);
    expect(said).toContain('- Code: 482913');
    expect(said).toContain(`user:${f.user.id}`);
    expect(said).toContain('agent:do');
    expect(sent[0]!.workflowId).toContain(task.id);
    const state = (await f.call('GET', '/api/user/sms')).body;
    expect(state.log[0]).toMatchObject({ taskId: task.id, item, device: device.id, how: 'matched' });
    expect(JSON.stringify(state.log)).not.toContain('482913');
    const audit = await f.g.store.auditSince(0, 2000);
    expect(audit.some((row) => row.action === 'sms.code-forwarded')).toBe(true);
    expect(JSON.stringify(audit)).not.toContain('Google verification');
    expect(state.devices[0]).toMatchObject({ id: device.id, platform: 'iphone', lastCode: { taskId: task.id, outcome: 'answered' } });
    expect(state.devices[0].lastTextAt).toBeGreaterThan(0);
  });

  it('drops a text that carries no code, and a code with no code ask open, storing nothing', async () => {
    const { token } = await phone();
    await codeAsk('Stripe sign-in');
    const before = (await f.g.store.kvEntries('sms-')).length;
    expect((await text(token, { text: 'Are we still on for 7:30?', from: '+14155550123' })).status).toBe(204);
    expect(answers()).toHaveLength(0);
    expect((await f.g.store.kvEntries('sms-offer:')).length).toBe(0);
    expect((await f.g.store.kvEntries('sms-')).length).toBe(before);
  });

  it('two open code asks: the one naming the sender is answered; none named, the code waits on both for a tap', async () => {
    const { token } = await phone();
    const stripe = await codeAsk('Stripe dashboard', form('Stripe login code'));
    const twilio = await codeAsk('Twilio console', form('Twilio login code'));
    expect((await text(token, { text: 'Your Twilio verification code is: 771023' })).status).toBe(204);
    expect(answers()).toHaveLength(1);
    expect(JSON.stringify(answers()[0]!.args)).toContain(twilio.item);
    signals.length = 0;
    // Neither named: the person chooses, never a guess.
    expect((await text(token, { text: 'Your verification code is 993311' })).status).toBe(204);
    expect(answers()).toHaveLength(0);
    const { offers } = (await f.call('GET', '/api/user/sms')).body;
    const offer = offers.find((o: any) => o.code === '993311');
    expect(offer.asks.map((a: any) => a.item).sort()).toEqual([stripe.item, twilio.item].sort());
    // A tap on one answers it, as the person; the offer is gone from the other.
    const used = await f.call('POST', `/api/user/sms/offers/${offer.id}/use`, undefined, { taskId: stripe.task.id, item: stripe.item });
    expect(used.status, JSON.stringify(used.body)).toBe(200);
    expect(answers()).toHaveLength(1);
    expect(JSON.stringify(answers()[0]!.args)).toContain('- Code: 993311');
    expect((await f.call('GET', '/api/user/sms')).body.offers.find((o: any) => o.id === offer.id)).toBeUndefined();
    expect((await f.call('POST', `/api/user/sms/offers/${offer.id}/use`, undefined, { taskId: twilio.task.id, item: twilio.item })).status).toBe(404);
  });

  it('a code ask older than an hour, or one asking for an e-mailed code, takes no texted code', async () => {
    const { token } = await phone();
    await codeAsk('Old one', form('Old code'), Date.now() - 2 * 3_600_000);
    await codeAsk('Mail', form('Code', [{ name: 'code', type: 'code', label: 'Code from the e-mail we sent' }]));
    await text(token, { text: 'Your code is 600700' });
    expect(answers()).toHaveLength(0);
    expect((await f.g.store.kvEntries('sms-offer:')).length).toBe(0);
  });

  it('the iPhone Shortcut\'s link carries its token: POST /api/sms/<token> takes the text the same way', async () => {
    const { token } = await phone();
    const { item } = await codeAsk('Linear signup');
    const response = await fetch(`${f.g.url}/api/sms/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Your Linear login code is 840221' }) });
    expect(response.status).toBe(204);
    expect(JSON.stringify(answers()[0]?.args)).toContain(item);
    expect((await fetch(`${f.g.url}/api/sms/${token}`)).status).toBe(405);
  });

  it('the setup test: the code it shows, texted, marks the phone tested and answers no ask', async () => {
    const { token, device } = await phone('android');
    const started = await f.call('POST', `/api/user/sms/devices/${device.id}/test`);
    expect(started.body.test.code).toMatch(/^\d{6}$/);
    await codeAsk('Busy', form('Busy code'));
    signals.length = 0;
    expect((await text(token, `Your tavya test code is ${started.body.test.code}`, 'text/plain')).status).toBe(204);
    expect(answers()).toHaveLength(0);
    const listed = (await f.call('GET', '/api/user/sms')).body.devices.find((d: any) => d.id === device.id);
    expect(listed.test.passedAt).toBeGreaterThan(0);
  });

  it('the token submits a text and nothing else; revoked, it stops at once', async () => {
    const { token, device } = await phone();
    expect((await f.call('GET', '/api/user/me', { bearer: token })).status).toBe(401);
    expect((await f.call('GET', '/api/user/sms', { bearer: token })).status).toBe(401);
    expect((await f.call('GET', `/api/tasks?projectId=${f.site.id}`, { bearer: token })).status).toBe(401);
    // It is listed among the person's sign-ins, where Revoke ends it too.
    const grants = (await f.call('GET', '/api/user/app-grants')).body.grants;
    expect(grants.find((g: any) => g.id === device.id)).toMatchObject({ kind: 'sms', expiresAt: null });
    expect((await f.call('DELETE', `/api/user/sms/devices/${device.id}`)).status).toBe(200);
    expect((await text(token, { text: 'Your code is 123456' })).status).toBe(401);
    expect((await fetch(`${f.g.url}/api/sms/${token}`, { method: 'POST', body: JSON.stringify({ text: 'Your code is 1234' }) })).status).toBe(401);
    expect((await text('tvs_' + 'x'.repeat(43), { text: 'Your code is 123456' })).status).toBe(401);
    expect((await fetch(`${f.g.url}/api/sms`, { method: 'POST', body: '{}' })).status).toBe(401);
  });

  it('only the person, present, sets up a phone: a CLI token may not', async () => {
    const cli = await f.deviceLogin();
    expect((await f.call('POST', '/api/user/sms/devices', { bearer: cli.access_token }, { platform: 'iphone' })).status).toBe(403);
    expect((await f.call('GET', '/api/user/sms', { bearer: cli.access_token })).status).toBe(403);
    expect((await f.call('POST', '/api/user/sms/devices', undefined, { platform: 'nokia' })).status).toBe(400);
  });
});
