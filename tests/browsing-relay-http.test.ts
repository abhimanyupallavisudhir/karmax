import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { WorldRegistry } from '../src/world/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { startRelay } from '../src/relay/tunnel.mjs';
import { createProxy } from '../src/relay/world-proxy.mjs';
import { saveRelaySharing } from '../src/platform/relays.js';
import { CliLatest } from '../src/gateway/cli-latest.js';

/**
 * Browsing relays through tavya's real gateway (wiki features/browsing-relay):
 * a person's relay signs in as them on /ws/relay, a task's computer with its
 * turn token on /ws/relay/task; whose tasks a relay serves; another person's
 * task asks its owner — their inbox and the task's To-do — and only the owner
 * decides (an organization's administrators and the asking task are refused);
 * the organization's switch; the owner's log of hosts.
 */
let directory: string;
let store: Store;
let server: Awaited<ReturnType<Gateway['listen']>>;
let gateway: Gateway;
let tokens: TokenAuthority;
let authorization: AuthorizationService;
let org: string;
let shop: { id: string; name: string };
let port = 51_380;
/** Signals sent to task workflows (a follow-up wakes a task). */
let signals: Array<{ id: string; name: string; args: unknown[] }> = [];
let api: KarmaxApi;
const cleanup: Array<() => unknown> = [];

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-http-'));
  store = await Store.create(':memory:');
  org = (await store.createOrganization({ name: 'Firm', ownerUserId: 'owner' })).id;
  shop = await store.createProject('Shop', {}, org);
  tokens = new TokenAuthority(store);
  authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(org), profileId: 'superadmin' });
  for (const user of ['abhi', 'jane']) await authorization.grant('system:test', { principalId: `user:${user}`, scopeKey: projectScope(shop.id), profileId: 'developer' });
  for (const user of ['abhi', 'jane']) await store.setOrganizationMembership(org, user, 'member');
  store.connectUserNames(() => ([['abhi', 'Abhimanyu'], ['jane', 'Jane'], ['owner', 'Olga']] as const).map(([id, name]) => ({ id, name })));
  const worlds = new WorldRegistry();
  signals = [];
  const client = { workflow: { getHandle: (id: string) => ({ terminate: async () => undefined,
    signal: async (name: string, ...args: unknown[]) => { signals.push({ id, name, args }); },
    executeUpdate: async () => ({}), query: async () => [], describe: async () => ({ status: { name: 'TERMINATED' } }) }) } } as any;
  const bus = new KarmaxBus();
  api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: directory, authorization, bus });
  gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, taskQueue: 'test',
    staticDir: path.resolve('web'), bus, contributions: new ContributionRegistry(), overlays: new Overlays(),
    agentInfo: { provider: 'mock', reason: 'relays' } });
  server = await gateway.listen(await findFreePortFrom(port += 10));
});
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  await server?.close();
  await store?.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

/** A person's signed-in session (a browser's, or the CLI's and desktop app's sign-in): its id is the bearer. */
async function person(userId: string) {
  const caps = await authorization.capabilities(`user:${userId}`, shop.id, org);
  const apiToken = (await tokens.mintPrincipal(`user:${userId}`, caps, shop.id, undefined, org)).token;
  const sid = `session-${userId}-${Math.random().toString(36).slice(2)}`;
  (gateway as any).sessions.set(sid, { user: userId, userId, apiToken });
  return sid;
}
async function agent(taskId: string, userId: string) {
  const caps = await authorization.capabilities(`user:${userId}`, shop.id, org);
  return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: `user:${userId}`, projectId: shop.id,
    organizationId: org, ceiling: caps, grantorCaps: caps })).token;
}
async function call(token: string, method: string, target: string, body?: unknown) {
  const response = await fetch(`${server.url}${target}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
const task = (userId: string, title = 'Research') => store.createTask({ projectId: shop.id, title, workflow: 'just-do', workflowVersion: '1',
  params: { prompt: '' }, createdBy: { kind: 'user', userId } });
const until = async (check: () => boolean | Promise<boolean>, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await check()) return; await new Promise((r) => setTimeout(r, 30)); }
  throw new Error('timed out waiting');
};

const SITE = 'site.test';
/** A site saying which address reached it; the relay dials from 127.0.0.2. */
async function site() {
  const s = http.createServer((req, res) => res.end(req.socket.remoteAddress));
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise((r) => s.close(r)));
  return (s.address() as net.AddressInfo).port;
}
function relayOf(userId: string, token: string, sitePort: number) {
  const events: any[] = [];
  const url = new URL('/ws/relay', server.url);
  url.protocol = 'ws:';
  const handle = startRelay({ url: url.href, headers: async () => ({ authorization: `Bearer ${token}` }), label: `${userId}’s laptop`,
    lan: [`${SITE}:${sitePort}`], lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    connect: (address, p) => net.connect({ host: address, port: p, localAddress: '127.0.0.2' }), onEvent: (e) => events.push(e) });
  cleanup.push(() => handle.stop());
  return { handle, events };
}
async function proxyOf(taskId: string, token: string, mode = 'always') {
  const dir = fs.mkdtempSync(path.join(directory, 'proxy-'));
  const sessionFile = path.join(dir, 'session.json');
  fs.writeFileSync(sessionFile, JSON.stringify({ gateway: server.url, token, mode, taskId }));
  const p = createProxy({ port: 0, sessionFile, connect: (host, p2) => net.connect({ host: host === SITE ? '127.0.0.1' : host, port: p2 }) });
  const proxyPort = await p.listen();
  cleanup.push(() => p.close());
  return { p, proxyPort };
}
/** One GET through the task computer's proxy: the address the site saw. */
function fetchVia(proxyPort: number, sitePort: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, '127.0.0.1');
    let stage = 0;
    let buffer = Buffer.alloc(0);
    socket.on('connect', () => socket.write(Buffer.from([5, 1, 0])));
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 0 && buffer.length >= 2) {
        buffer = buffer.subarray(2); stage = 1;
        socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, SITE.length]), Buffer.from(SITE), Buffer.from([sitePort >> 8, sitePort & 255])]));
      }
      if (stage === 1 && buffer.length >= 10) {
        if (buffer[1] !== 0) { socket.destroy(); reject(new Error(`socks ${buffer[1]}`)); return; }
        buffer = buffer.subarray(10); stage = 2;
        socket.write(`GET / HTTP/1.1\r\nHost: ${SITE}\r\nConnection: close\r\n\r\n`);
      }
    });
    socket.on('end', () => resolve(buffer.toString().split('\r\n\r\n')[1] ?? ''));
    socket.on('error', reject);
  });
}

describe('browsing relays through the gateway', () => {
  it('a relay signs in as its person, never with a task’s token; the owner’s task browses through it and the log names host and task', async () => {
    const sitePort = await site();
    const mine = await task('abhi');
    // A task's own token cannot make a person's computer its relay.
    const impostor = relayOf('abhi', await agent(mine.id, 'abhi'), sitePort);
    await until(() => impostor.handle.status().status === 'refused');
    expect(impostor.handle.status().detail).toBe('Stopped: tavya did not accept this computer’s sign-in.');
    impostor.handle.stop();

    const { handle } = relayOf('abhi', await person('abhi'), sitePort);
    await until(() => handle.status().status === 'online');
    expect(handle.status().detail).toBe('for Abhimanyu');
    const { p, proxyPort } = await proxyOf(mine.id, await agent(mine.id, 'abhi'));
    await until(() => p.status().relay.state === 'online');
    expect(await fetchVia(proxyPort, sitePort)).toBe('127.0.0.2');
    const me = await person('abhi');
    const view = await call(me, 'GET', '/api/user/relay');
    expect(view.body.relay).toMatchObject({ online: true, label: 'abhi’s laptop' });
    // The sign-in it connected with ends (signed out, revoked): the relay is told and closed.
    for (const sid of (gateway as any).sessions.keys()) if (String(sid).startsWith('session-abhi')) (gateway as any).sessions.delete(sid);
    await gateway.relayHub!.recheckRelays();
    await until(() => handle.status().status === 'refused');
    expect(handle.status().detail).toBe('Stopped: this sign-in to tavya was signed out, here or elsewhere.');
    await until(() => p.status().relay.state !== 'online');
  }, 30_000);

  it('a turn of a task a system principal started (a trigger, another task’s Responder) browses through its person’s relay too; a token of no task is refused', async () => {
    // tavya-error 8575fa6d74aa8edf: such a turn's token is kind `system`, not `agent`, and /ws/relay/task closed it 4401.
    const sitePort = await site();
    const mine = await task('abhi');
    const caps = await authorization.capabilities('user:abhi', shop.id, org);
    const turn = await tokens.mint({ taskId: mine.id, profileId: 'do', role: 'do', principal: 'system:responder', projectId: shop.id,
      organizationId: org, ceiling: caps, grantorCaps: caps });
    // Held by the task's agent, whoever granted its authority.
    expect(turn.record).toMatchObject({ kind: 'agent', actor: { kind: 'task-agent', taskId: mine.id } });
    const { handle } = relayOf('abhi', await person('abhi'), sitePort);
    await until(() => handle.status().status === 'online');
    const { p, proxyPort } = await proxyOf(mine.id, turn.token);
    await until(() => p.status().relay.state === 'online');
    expect(await fetchVia(proxyPort, sitePort)).toBe('127.0.0.2');
    // A system principal's own token is bound to no task: not a task's computer.
    const unbound = await tokens.mintPrincipal('system:triggers', caps, shop.id, undefined, org);
    const refused = await proxyOf(mine.id, unbound.token);
    await until(() => refused.p.status().relay.state === 'unavailable');
    expect(refused.p.status().relay.message).toMatch(/refused/);
    // And the agent that asks for the person's computer is told so, not to wait for a relay that is online.
    const told = refused.p.route(SITE, 'relay').message;
    expect(told).toMatch(/cannot load through the person’s computer: tavya refused/);
    expect(told).not.toMatch(/once their relay is online/);
  }, 30_000);

  it('an offline relay: the agent’s ask is a step under Needs you that ticks itself and wakes the task when the relay comes online', async () => {
    const sitePort = await site();
    const own = await task('abhi', 'Book a table');
    const token = await agent(own.id, 'abhi');
    // Waiting in Do on the step (software-dev RELAY_ONLINE_WAIT).
    await store.saveView(own.id, { taskId: own.id, title: own.title, workflow: own.workflow, stage: 'do', status: 'waiting',
      waitingFor: { kind: 'human', reason: 'request', detail: 'Turn on browsing through your computer' }, actions: [{ name: 'followUp' }] } as any);
    const { p, proxyPort } = await proxyOf(own.id, token, 'blocked');
    await until(() => p.status().relay.state === 'offline');
    expect(p.status().relay.message).toMatch(/use_person_computer \{site, ask: "person"\}/);
    // The browser tool's ask, as the launcher sends it: through the task computer's proxy.
    const asked = await (await fetch(`http://127.0.0.1:${proxyPort}/ask`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ owner: 'person', why: 'The restaurant’s site blocks cloud servers.' }) })).json() as any;
    expect(asked).toMatchObject({ status: 'pending', online: false, message: expect.stringContaining('resumes by itself the moment it is online') });
    expect((await call(token, 'POST', `/api/tasks/${own.id}/relay/requests`, { owner: 'person' })).body.requestId).toBe(asked.requestId);
    // A step the person takes, not an approval nobody can give (pramana#292); it names the account it means.
    await until(async () => (await store.listInbox('abhi', org)).some((row) => row.taskId === own.id && row.kind === 'needs-you'));
    expect((await store.listInbox('abhi', org)).filter((row) => row.taskId === own.id && row.kind === 'approval-requested')).toEqual([]);
    // For me lists the step under the task: what to do, how (its tooltip), and Ignore; never "approval".
    const forMe = (await call(await person('abhi'), 'GET', `/api/projects/${own.projectId}/search?q=for:me`)).body;
    expect(forMe.reasons?.[own.id]).toContain('needs-you');
    expect(forMe.reasons?.[own.id]).not.toContain('approval-requested');
    expect(forMe.statusSteps?.[own.id]).toEqual([{ id: asked.requestId, title: 'Turn on browsing through your computer (as Abhimanyu)',
      how: expect.stringContaining('`tavya relay`'), ticksItself: true, ignore: { method: 'POST', path: `/api/relay/requests/${asked.requestId}/deny`, body: { dismiss: true } } }]);
    const todos = async () => (await call(await person('abhi'), 'GET', `/api/tasks/${own.id}/todos`)).body.items.filter((i: any) => i.kind === 'relay');
    const [item] = await todos();
    expect(item).toMatchObject({ title: 'Turn on browsing through your computer (as Abhimanyu)', mayDecide: true, done: false, dismiss: 'ignore' });
    expect(item.body).toContain('The restaurant’s site blocks cloud servers.');
    expect(item.body).toContain('`tavya relay --install`');
    expect(item.actions.map((action: any) => action.label)).toEqual(['I did it']);
    // Nothing to approve: "Allow" is refused, it ticks itself.
    expect((await call(await person('abhi'), 'POST', `/api/relay/requests/${asked.requestId}/allow`, {})).status).toBe(400);
    expect(signals.filter((s) => s.id === own.id)).toEqual([]);

    // The person turns the relay on.
    const { handle } = relayOf('abhi', await person('abhi'), sitePort);
    await until(() => handle.status().status === 'online');
    await until(async () => (await todos())[0]?.done === true);
    expect((await todos())[0]).toMatchObject({ done: true, doneBy: 'user:abhi' });
    await until(() => signals.some((s) => s.id === own.id && s.name === 'followUp'));
    const wake = signals.find((s) => s.id === own.id && s.name === 'followUp')!;
    expect((wake.args[0] as { text: string }).text).toBe('Abhimanyu’s computer (“abhi’s laptop”) is online again: browsing through it works now. Continue the work that needed it.');
    await until(async () => !(await store.listInbox('abhi', org)).some((row) => row.taskId === own.id && row.kind === 'needs-you'));
    expect((await call(await person('abhi'), 'GET', `/api/projects/${own.projectId}/search?q=for:me`)).body.statusSteps?.[own.id]).toBeUndefined();
    await until(() => p.status().relay.state === 'online');
    // Online, a new ask needs no step.
    expect((await call(token, 'POST', `/api/tasks/${own.id}/relay/requests`, { owner: 'person' })).body).toMatchObject({ status: 'allowed', online: true });
  });

  // pramana#292: a console page loaded before turn-on steps were listed drew
  // Done for every step For me lists and ticked it with PATCH /status/:id, which
  // answered "no Status item rrq_…". Every id statusSteps lists is now tickable
  // there: for a turn-on step the tick is "I did it", a re-check of a fact.
  it('“I did it” on a turn-on step: the tick re-checks the relay, names the account while it is offline, and only that task’s step', async () => {
    const own = await task('abhi', 'Book a table');
    const other = await task('abhi', 'Another');
    const token = await agent(own.id, 'abhi');
    const asked = (await call(token, 'POST', `/api/tasks/${own.id}/relay/requests`, { why: 'Blocked.' })).body;
    expect(asked).toMatchObject({ status: 'pending', online: false });
    const id = asked.requestId;
    const abhi = await person('abhi');
    await until(async () => (await store.listInbox('abhi', org)).some((row) => row.taskId === own.id && row.kind === 'needs-you'));
    // For me's step says it ticks itself: its button is "I did it", beside Ignore.
    const [step] = (await call(abhi, 'GET', `/api/projects/${own.projectId}/search?q=for:me`)).body.statusSteps[own.id];
    expect(step).toMatchObject({ id, ticksItself: true, ignore: { path: `/api/relay/requests/${id}/deny` } });
    // The card's item offers the same tick as its action.
    const [item] = (await call(abhi, 'GET', `/api/tasks/${own.id}/todos`)).body.items.filter((i: any) => i.kind === 'relay');
    expect(item.actions).toEqual([{ label: 'I did it', primary: true, tip: expect.any(String),
      route: { method: 'PATCH', path: `/api/tasks/${own.id}/status/${id}`, body: { done: true } } }]);

    // Offline: one line naming the account the relay must be signed in as (what an old page's toast shows: body.error).
    const offline = await call(abhi, 'PATCH', `/api/tasks/${own.id}/status/${id}`, { done: true });
    expect(offline.status).toBe(409);
    expect(offline.body).toMatchObject({ error: 'Not online yet as Abhimanyu: turn on browsing in the tavya app, or run `tavya relay`, signed in as that account.' });
    // Another task's id is no item of this one; nor is anything but a tick.
    const elsewhere = await call(abhi, 'PATCH', `/api/tasks/${other.id}/status/${id}`, { done: true });
    expect(elsewhere.status).toBe(404);
    expect(elsewhere.body.error).toBe(`no Status item ${id} on task ${other.id}`);
    expect((await call(abhi, 'PATCH', `/api/tasks/${own.id}/status/${id}`, { title: 'Renamed' })).status).toBe(400);
    // The same right as ticking any Status item: someone who may not edit the task is refused.
    const outsider = (await tokens.mintPrincipal('user:jane', ['task:read', 'project:read'] as any, shop.id, undefined, org)).token;
    expect([403, 404]).toContain((await call(outsider, 'PATCH', `/api/tasks/${own.id}/status/${id}`, { done: true })).status);
    // …and only its owner may say they turned it on: not a teammate who may edit the task, not the task's own agent.
    const caps = await authorization.capabilities('user:abhi', shop.id, org);
    expect(caps).toContain('task:conversation:message');
    const teammate = (await tokens.mintPrincipal('user:jane', caps, shop.id, undefined, org)).token;
    for (const refused of [teammate, token]) {
      const answer = await call(refused, 'PATCH', `/api/tasks/${own.id}/status/${id}`, { done: true });
      expect(answer.status).toBe(403);
      expect(answer.body.error).toBe('Only the person whose computer it is can say they turned it on.');
    }
    expect(signals.filter((s) => s.id === own.id && s.name === 'followUp')).toEqual([]);
    expect(JSON.parse((await store.kvGet(`relay:request:${id}`))!)).toMatchObject({ status: 'pending' });
  });

  it('“I did it” with the relay online settles the step and wakes the task once, however many presses race it and the relay’s own arrival', async () => {
    const sitePort = await site();
    const own = await task('abhi', 'Book a table');
    const token = await agent(own.id, 'abhi');
    const waitOnIt = () => store.saveView(own.id, { taskId: own.id, title: own.title, workflow: own.workflow, stage: 'do', status: 'waiting',
      waitingFor: { kind: 'human', reason: 'request', detail: 'Turn on browsing through your computer' }, actions: [{ name: 'followUp' }] } as any);
    await waitOnIt();
    const id = (await call(token, 'POST', `/api/tasks/${own.id}/relay/requests`, { why: 'Blocked.' })).body.requestId;
    const abhi = await person('abhi');
    const tick = () => call(abhi, 'PATCH', `/api/tasks/${own.id}/status/${id}`, { done: true });
    const tick2 = (step: string) => call(abhi, 'PATCH', `/api/tasks/${own.id}/status/${step}`, { done: true });
    const wakes = () => signals.filter((s) => s.id === own.id && s.name === 'followUp');
    // The relay starts; the person presses "I did it" over and over while it arrives.
    relayOf('abhi', abhi, sitePort);
    const answers: number[] = [];
    for (let i = 0; i < 400 && !answers.includes(200); i++) {
      answers.push(...(await Promise.all([tick(), tick()])).map((r) => r.status));
      if (!answers.includes(200)) await new Promise((r) => setTimeout(r, 10));
    }
    expect(answers.filter((s) => s !== 409 && s !== 200)).toEqual([]);
    expect(answers).toContain(200);
    await (gateway as any).relayHub.settle();
    expect(JSON.parse((await store.kvGet(`relay:request:${id}`))!)).toMatchObject({ status: 'allowed', resolution: { action: 'online', by: 'abhi' } });
    expect(wakes()).toHaveLength(1);
    // Ticked: the card shows it done, and pressing again changes nothing.
    const done = await tick();
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ kind: 'relay', requestId: id, done: true });
    await (gateway as any).relayHub.settle();
    expect(wakes()).toHaveLength(1);

    // A step still open while the relay is online (its arrival came first): the press settles it, once.
    await waitOnIt();
    const missed = (await import('../src/platform/relays.js')).openRelayRequest(store, { taskId: own.id, projectId: own.projectId, organizationId: org,
      owner: 'abhi', requester: 'abhi', want: 'online' });
    const late = (await missed).request.id;
    const presses = await Promise.all([1, 2, 3].map(() => call(abhi, 'PATCH', `/api/tasks/${own.id}/status/${late}`, { done: true })));
    expect(presses.map((r) => r.status)).toEqual([200, 200, 200]);
    await (gateway as any).relayHub.settle();
    expect(JSON.parse((await store.kvGet(`relay:request:${late}`))!)).toMatchObject({ status: 'allowed' });
    expect(wakes()).toHaveLength(2);

    // Online, but settling fails: the press is told so, never 200 with its step still open.
    const hub = (gateway as any).relayHub;
    const failing = (await (await import('../src/platform/relays.js')).openRelayRequest(store, { taskId: own.id, projectId: own.projectId,
      organizationId: org, owner: 'abhi', requester: 'abhi', want: 'online' })).request.id;
    const returned = hub.returned;
    hub.returned = async () => { throw new Error('store unavailable'); };
    try {
      await expect(hub.confirmOnline('abhi')).rejects.toThrow('store unavailable');
      expect((await tick2(failing)).status).toBe(500);
      // …nor when its relay is online and nothing settled the step.
      hub.returned = async () => new Set<string>();
      const unsettled = await tick2(failing);
      expect(unsettled.status).toBe(409);
      expect(unsettled.body.error).toBe('Online as Abhimanyu, but this step did not tick. Try again in a moment.');
    } finally { hub.returned = returned; }
    expect(JSON.parse((await store.kvGet(`relay:request:${failing}`))!)).toMatchObject({ status: 'pending' });
    expect(wakes()).toHaveLength(2);
    expect((await tick2(failing)).status).toBe(200);
  }, 30_000);

  it('what the relay tells an agent: mid-turn at once, waiting on it now, otherwise on its next turn without waking it', async () => {
    const view = (t: { id: string; title: string; workflow: string }, extra: object) => store.saveView(t.id, { taskId: t.id, title: t.title, workflow: t.workflow,
      actions: [{ name: 'followUp' }], ...extra } as any);
    const working = await task('abhi', 'Working');
    await view(working, { stage: 'do', status: 'active', agentTurn: { turnId: 't', role: 'do', state: 'running' } });
    const resting = await task('abhi', 'Resting');
    await view(resting, { stage: 'review', status: 'waiting' });
    const waiting = await task('abhi', 'Waiting');
    await view(waiting, { stage: 'do', status: 'waiting', waitingFor: { kind: 'human', reason: 'request', detail: 'x' } });
    const done = await task('abhi', 'Done');
    await view(done, { stage: 'done', status: 'done' });
    for (const t of [working, resting, waiting, done]) await api.relayNotice(t.id, `note for ${t.title}`, { wake: false });
    await api.relayNotice(waiting.id, 'back', { wake: true });
    expect(signals.filter((s) => s.name === 'followUp').map((s) => [s.id, (s.args[0] as { text: string }).text]))
      .toEqual([[working.id, 'note for Working'], [waiting.id, 'back']]);
    expect(await store.kvGet(`todo-ask-notices:${resting.id}`)).toContain('note for Resting');
    expect(await store.kvGet(`todo-ask-notices:${waiting.id}`)).toContain('note for Waiting');
    expect(await store.kvGet(`todo-ask-notices:${working.id}`)).toBeUndefined();
    expect(await store.kvGet(`todo-ask-notices:${done.id}`)).toBeUndefined();
  });

  it('a step put aside on a task not waiting on it tells the agent on its next turn', async () => {
    const own = await task('abhi', 'Book a table');
    const token = await agent(own.id, 'abhi');
    const asked = await call(token, 'POST', `/api/tasks/${own.id}/relay/requests`, { why: 'Blocked.' });
    expect(asked.body).toMatchObject({ status: 'pending', online: false });
    const [item] = (await call(await person('abhi'), 'GET', `/api/tasks/${own.id}/todos`)).body.items.filter((i: any) => i.kind === 'relay');
    expect((await call(await person('abhi'), item.dismissRoute.method, item.dismissRoute.path, item.dismissRoute.body)).status).toBe(200);
    // The wait checks again (connectionsChanged), and the agent's next turn reads why.
    expect(signals.some((s) => s.id === own.id && s.name === 'connectionsChanged')).toBe(true);
    expect(await store.kvGet(`todo-ask-notices:${own.id}`)).toContain('put aside \\"Turn on browsing through your computer\\"');
  });

  it('a step put aside while the task waits on it resumes the agent at once, not Review', async () => {
    const own = await task('abhi', 'Book a table');
    const token = await agent(own.id, 'abhi');
    await call(token, 'POST', `/api/tasks/${own.id}/relay/requests`, { why: 'Blocked.' });
    await store.saveView(own.id, { taskId: own.id, title: own.title, workflow: own.workflow, actions: [{ name: 'followUp' }],
      stage: 'do', status: 'waiting', waitingFor: { kind: 'human', reason: 'request', detail: 'x' } } as any);
    const [item] = (await call(await person('abhi'), 'GET', `/api/tasks/${own.id}/todos`)).body.items.filter((i: any) => i.kind === 'relay');
    expect((await call(await person('abhi'), item.dismissRoute.method, item.dismissRoute.path, item.dismissRoute.body)).status).toBe(200);
    expect(signals.filter((s) => s.id === own.id && s.name === 'followUp').map((s) => (s.args[0] as { text: string }).text))
      .toEqual([expect.stringContaining('without turning it on')]);
  });

  it('another person’s task asks the owner, who alone decides — on their inbox and the task’s To-do', async () => {
    const sitePort = await site();
    const { handle } = relayOf('abhi', await person('abhi'), sitePort);
    await until(() => handle.status().status === 'online');
    const janes = await task('jane', 'Price check');
    const janeAgent = await agent(janes.id, 'jane');
    const { p, proxyPort } = await proxyOf(janes.id, janeAgent);
    await until(() => p.status().relay.state === 'offline');
    expect(p.status().relay.others).toEqual([{ userId: 'abhi', name: 'Abhimanyu' }]);
    // Until Abhimanyu allows it, Jane's task browses from its own computer.
    expect(await fetchVia(proxyPort, sitePort)).toBe('127.0.0.1');

    const asked = await call(janeAgent, 'POST', `/api/tasks/${janes.id}/relay/requests`, { owner: 'abhi', why: 'The shop blocks cloud servers.' });
    expect(asked.status).toBe(200);
    expect(asked.body).toMatchObject({ status: 'pending', message: expect.stringContaining('Asked Abhimanyu') });
    const id = asked.body.requestId;
    // Asking again does not ask twice.
    expect((await call(janeAgent, 'POST', `/api/tasks/${janes.id}/relay/requests`, { owner: 'abhi' })).body.requestId).toBe(id);
    // Abhimanyu's For me has it; nobody else's.
    await until(async () => (await store.listInbox('abhi', org)).some((row) => row.taskId === janes.id && row.kind === 'approval-requested'));
    expect((await store.listInbox('owner', org)).filter((row) => row.taskId === janes.id && row.kind === 'approval-requested')).toEqual([]);
    // The task's To-do says so: decidable by Abhimanyu, with its answers; waiting on him for everyone else.
    const abhiTodos = await call(await person('abhi'), 'GET', `/api/tasks/${janes.id}/todos`);
    const item = abhiTodos.body.items.find((i: any) => i.kind === 'relay');
    expect(item).toMatchObject({ title: 'Let Jane’s task #' + janes.num + ' use Abhimanyu’s computer to browse?', mayDecide: true });
    expect(item.actions.map((a: any) => a.label)).toEqual(['Allow', 'Always', 'Decline']);
    const ownerTodos = await call(await person('owner'), 'GET', `/api/tasks/${janes.id}/todos`);
    expect(ownerTodos.body.items.find((i: any) => i.kind === 'relay')).toMatchObject({ mayDecide: false, waitingOn: 'Abhimanyu' });
    // Neither the organization's Super-administrator nor the asking task decides it.
    for (const token of [await person('owner'), janeAgent, await person('jane')]) {
      const refused = await call(token, 'POST', `/api/relay/requests/${id}/allow`, {});
      expect(refused.status).toBe(403);
      expect(refused.body.error).toBe('Only Abhimanyu (or the Authorizer they chose) can decide browsing through their “computer”: it is Abhimanyu’s own.');
    }
    // Abhimanyu allows it, from the item's own action.
    const allow = item.actions[0];
    expect((await call(await person('abhi'), allow.route.method, allow.route.path, allow.route.body)).status).toBe(200);
    await until(() => p.status().relay.state === 'online');
    expect(p.status().relay.owner).toBe('Abhimanyu');
    expect(await fetchVia(proxyPort, sitePort)).toBe('127.0.0.2');
    await until(async () => !(await store.listInbox('abhi', org)).some((row) => row.taskId === janes.id && row.kind === 'approval-requested'));
    // Only this task: another of Jane's tasks still asks.
    const another = await task('jane', 'Another');
    const second = await proxyOf(another.id, await agent(another.id, 'jane'));
    await until(() => second.p.status().relay.state === 'offline');
  }, 30_000);

  it('“Always” lets that person’s tasks use it from then on; Only my tasks hides it; the organization can turn relays off', async () => {
    const sitePort = await site();
    const { handle } = relayOf('abhi', await person('abhi'), sitePort);
    await until(() => handle.status().status === 'online');
    const janes = await task('jane');
    const janeAgent = await agent(janes.id, 'jane');
    const id = (await call(janeAgent, 'POST', `/api/tasks/${janes.id}/relay/requests`, { owner: 'abhi' })).body.requestId;
    expect((await call(await person('abhi'), 'POST', `/api/relay/requests/${id}/allow`, { always: true })).status).toBe(200);
    expect((await call(await person('abhi'), 'GET', '/api/user/relay')).body).toMatchObject({ sharing: { people: { jane: 'use' } }, peopleNames: { jane: 'Jane' } });
    const later = await task('jane', 'Later');
    const { p } = await proxyOf(later.id, await agent(later.id, 'jane'));
    await until(() => p.status().relay.state === 'online');
    // An agent acting for Abhimanyu may narrow who it serves, never widen it.
    await saveRelaySharing(store, 'abhi', { visibility: 'private', people: null }, { person: true });
    await expect(saveRelaySharing(store, 'abhi', { visibility: 'organization' }, { person: false })).rejects.toThrow(/Only you can show it to your organizations/);
    // The organization turns relays off: Super-administrator only (organization:edit).
    expect((await call(await person('jane'), 'PUT', `/api/organizations/${org}/relay-settings`, { allowed: false })).status).toBe(403);
    const off = await call(await person('owner'), 'PUT', `/api/organizations/${org}/relay-settings`, { allowed: false });
    expect(off.body).toEqual({ allowed: false, canManage: true });
    const mine = await task('abhi');
    const own = await proxyOf(mine.id, await agent(mine.id, 'abhi'));
    await until(() => own.p.status().relay.state === 'disabled');
    expect(own.p.status().relay.message).toBe('Firm turned off browsing through people’s computers.');
    expect((await call(await agent(mine.id, 'abhi'), 'POST', `/api/tasks/${mine.id}/relay/requests`, {})).status).toBe(400);
  }, 30_000);

  it('another organization’s agent can neither read nor make a task’s relay requests', async () => {
    const janes = await task('jane', 'Price check');
    expect((await call(await agent(janes.id, 'jane'), 'POST', `/api/tasks/${janes.id}/relay/requests`, { owner: 'abhi' })).status).toBe(200);
    const elsewhere = (await store.createOrganization({ name: 'Elsewhere', ownerUserId: 'mallory' })).id;
    const theirs = await store.createProject('Theirs', {}, elsewhere);
    const theirTask = await store.createTask({ projectId: theirs.id, title: 'Theirs', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: '' }, createdBy: { kind: 'user', userId: 'mallory' } });
    const caps = ['task:*', 'project:read', 'organization:*'] as any;
    const outsider = (await tokens.mint({ taskId: theirTask.id, profileId: 'administrator', principal: 'user:mallory',
      organizationId: elsewhere, ceiling: caps, grantorCaps: caps })).token;
    const read = await call(outsider, 'GET', `/api/tasks/${janes.id}/relay/requests`);
    expect([403, 404]).toContain(read.status);
    expect(JSON.stringify(read.body)).not.toContain('abhi');
    expect((await call(outsider, 'POST', `/api/tasks/${janes.id}/relay/requests`, { owner: 'abhi' })).status).toBe(403);
  }, 30_000);
});

describe('what a person and their CLI are told (#1590)', () => {
  it('GET /api/cli/latest answers anyone the newest CLI and the first whose relay reconnects', async () => {
    const response = await fetch(`${server.url}/api/cli/latest`);
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body).toMatchObject({ relayReconnectsFrom: '1.4.15', update: 'npm install -g @tavya/cli@latest' });
    // The answer comes from npm, asked at most once an hour; an unreachable npm is "unknown", fast, and asked again after ten minutes.
    let now = Date.UTC(2026, 11, 18), asked = 0, up = true;
    const latest = new CliLatest({ now: () => now, fixed: '', fetch: (async () => {
      asked++;
      if (!up) throw new TypeError('fetch failed');
      return Response.json({ version: '1.4.22' });
    }) as unknown as typeof fetch });
    expect((await latest.answer()).latest).toBe('1.4.22');
    now += 59 * 60_000;
    expect((await latest.answer()).latest).toBe('1.4.22');
    expect(asked).toBe(1);
    now += 60_000; up = false;
    expect((await latest.answer()).latest).toBe('1.4.22'); // stale: answered at once while npm is asked again
    await latest.idle();
    expect(asked).toBe(2);
    expect((await latest.answer()).latest).toBe('1.4.22'); // the last answer, kept while npm is away
    now += 5 * 60_000;
    await latest.answer(); await latest.idle();
    expect(asked).toBe(2); // a failure waits ten minutes
    now += 5 * 60_000; up = true;
    await latest.answer(); await latest.idle();
    expect(asked).toBe(3);

    // A fresh server with npm hanging never holds a request past its short wait (the CLI's budget is longer).
    const cold = new CliLatest({ fixed: '', waitMs: 200, fetch: (async () => new Promise(() => {})) as unknown as typeof fetch });
    const started = Date.now();
    expect(await cold.answer()).toEqual({ relayReconnectsFrom: '1.4.15', update: 'npm install -g @tavya/cli@latest' });
    expect(Date.now() - started).toBeLessThan(400);
  });

  it('My computer names a relay that will stop at the next restart, and once it is off, when it stopped, why and its history', async () => {
    const abhi = await person('abhi');
    // A CLI before 1.4.15, connecting by hand (it would exit at any close).
    const url = new URL('/ws/relay', server.url);
    url.protocol = 'ws:';
    const old = startRelay({ url: url.href, headers: async () => ({ authorization: `Bearer ${abhi}` }), label: 'ThinkPad', version: 'cli 1.4.11' });
    cleanup.push(() => old.stop());
    await until(() => old.status().status === 'online');
    const on = await call(abhi, 'GET', '/api/user/relay');
    expect(on.body.relay.computers).toEqual([expect.objectContaining({ label: 'ThinkPad', version: 'cli 1.4.11',
      update: 'tavya 1.4.11 stops whenever tavya restarts. Update it: npm install -g @tavya/cli@latest' })]);
    expect(on.body.relay.stopped).toBeUndefined();
    old.stop();
    await until(async () => (await call(abhi, 'GET', '/api/user/relay')).body.history?.length === 2);
    const off = (await call(abhi, 'GET', '/api/user/relay')).body;
    expect(off.relay).toMatchObject({ online: false, stopped: { why: 'Turned off on the computer.',
      update: 'tavya 1.4.11 can’t reconnect by itself. Update it: npm install -g @tavya/cli@latest' } });
    // Newest first, without addresses.
    expect(off.history.map((e: any) => [e.event, e.closer, e.code])).toEqual([['closed', 'relay', 1000], ['online', undefined, undefined]]);
    expect(JSON.stringify(off.history)).not.toMatch(/127\.0\.0\.|::1/);
  });
});
