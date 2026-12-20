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

  // The one step per person for their computer (wiki features/person-devices § The ask), as the agent's use_person_computer {ask: "person"} opens it.
  const waitInDo = (t: { id: string; title: string; workflow: string }) => store.saveView(t.id, { taskId: t.id, title: t.title, workflow: t.workflow, stage: 'do',
    status: 'waiting', waitingFor: { kind: 'human', reason: 'request', detail: 'Waiting for Abhimanyu' }, actions: [{ name: 'followUp' }] } as any);
  const deviceRows = async (user = 'abhi') => (await store.listInbox(user, org)).filter((row) => (row.subject as any)?.kind === 'device');
  const backs = (taskId: string) => signals.filter((s) => s.id === taskId && s.name === 'followUp').map((s) => (s.args[0] as { text: string }).text);

  it('an offline relay: every task’s ask joins one step for its person — one row, one ring, the exact command — which ticks itself and wakes each task once', async () => {
    const sitePort = await site();
    const own = await task('abhi', 'Book a table');
    const other = await task('abhi', 'Price check');
    for (const t of [own, other]) await waitInDo(t);
    const token = await agent(own.id, 'abhi');
    const { p, proxyPort } = await proxyOf(own.id, token, 'blocked');
    await until(() => p.status().relay.state === 'offline');
    expect(p.status().relay.message).toMatch(/use_person_computer \{site, ask: "person"\}/);
    // The browser tool's ask, as the launcher sends it: through the task computer's proxy.
    const asked = await (await fetch(`http://127.0.0.1:${proxyPort}/ask`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ owner: 'person', why: 'The restaurant’s site blocks cloud servers.' }) })).json() as any;
    expect(asked).toMatchObject({ status: 'pending', online: false, message: expect.stringMatching(/^Asked Abhimanyu: “Turn on browsing through your computer”/) });
    expect(asked.message).toContain('resumes by itself the moment it is back');
    const second = (await call(await agent(other.id, 'abhi'), 'POST', `/api/tasks/${other.id}/relay/requests`, { owner: 'person' })).body;
    expect(second).toMatchObject({ status: 'pending', requestId: asked.requestId, message: expect.stringMatching(/^Abhimanyu already has/) });
    // One row for both, its command for his own account (the update first: no CLI of his has connected yet); no row per task.
    const [row, ...more] = await deviceRows();
    expect(more).toEqual([]);
    expect(row!.subject).toMatchObject({ device: 'computer', cause: 'never', title: 'Turn on browsing through your computer',
      command: 'npm install -g @tavya/cli@latest && tavya relay --account abhimanyu' });
    expect((row!.subject as any).tasks.map((t: any) => t.id)).toEqual([own.id, other.id]);
    expect((await store.listInbox('abhi', org)).filter((r) => (r.taskId === own.id || r.taskId === other.id) && ['needs-you', 'approval-requested'].includes(r.kind))).toEqual([]);
    // Nothing to approve: no relay request was written for either task.
    expect((await call(token, 'GET', `/api/tasks/${own.id}/relay/requests`)).body.requests).toEqual([]);

    // “I did it” while it is off: says what is missing; only the person may press it (not the task's agent).
    const abhi = await person('abhi');
    const early = await call(abhi, 'POST', '/api/user/devices/computer/check', {});
    expect(early).toMatchObject({ status: 409, body: { error: expect.stringMatching(/^Not connected to tavya as Abhimanyu yet/) } });
    expect((await call(token, 'POST', '/api/user/devices/computer/check', {})).status).toBe(403);
    expect(backs(own.id)).toEqual([]);

    // He turns the relay on: the step ticks itself, its row goes, each task hears once that it is back.
    const { handle } = relayOf('abhi', abhi, sitePort);
    await until(() => handle.status().status === 'online');
    await until(() => backs(own.id).length === 1 && backs(other.id).length === 1);
    await (gateway as any).relayHub.settle();
    await new Promise((r) => setTimeout(r, 200));
    for (const t of [own, other]) expect(backs(t.id)).toEqual([expect.stringMatching(/^Abhimanyu’s computer \(abhi’s laptop\) is connected to tavya again/)]);
    expect(await deviceRows()).toEqual([]);
    await until(() => p.status().relay.state === 'online');
    // Online, a new ask needs no step; "I did it" now finds nothing left to do.
    expect((await call(token, 'POST', `/api/tasks/${own.id}/relay/requests`, { owner: 'person' })).body).toMatchObject({ status: 'allowed', online: true });
    expect((await call(abhi, 'POST', '/api/user/devices/computer/check', {})).status).toBe(200);
    expect(backs(own.id)).toHaveLength(1);
  });

  it('“I did it” with the relay online ticks the step and wakes the task once, however many presses race the relay’s arrival', async () => {
    const sitePort = await site();
    const own = await task('abhi', 'Book a table');
    await waitInDo(own);
    const token = await agent(own.id, 'abhi');
    expect((await call(token, 'POST', `/api/tasks/${own.id}/relay/requests`, { why: 'Blocked.' })).body).toMatchObject({ status: 'pending' });
    const abhi = await person('abhi');
    const press = () => call(abhi, 'POST', '/api/user/devices/computer/check', {});
    relayOf('abhi', abhi, sitePort);
    const answers: number[] = [];
    for (let i = 0; i < 400 && !answers.includes(200); i++) {
      answers.push(...(await Promise.all([press(), press()])).map((r) => r.status));
      if (!answers.includes(200)) await new Promise((r) => setTimeout(r, 10));
    }
    expect(answers.filter((s) => s !== 409 && s !== 200)).toEqual([]);
    await (gateway as any).relayHub.settle();
    await Promise.all([press(), press(), press()]);
    await new Promise((r) => setTimeout(r, 200));
    expect(backs(own.id)).toHaveLength(1);
    expect(await deviceRows()).toEqual([]);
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

  it('“Not now” closes the step for every task waiting on it, each woken to carry on without the computer; it sticks for a day, then asking opens it again', async () => {
    const own = await task('abhi', 'Book a table');
    const other = await task('abhi', 'Price check');
    for (const t of [own, other]) await waitInDo(t);
    for (const t of [own, other]) await call(await agent(t.id, 'abhi'), 'POST', `/api/tasks/${t.id}/relay/requests`, { why: 'Blocked.' });
    expect(await deviceRows()).toHaveLength(1);
    // Only the person: not the task's agent, not a teammate's session.
    expect((await call(await agent(own.id, 'abhi'), 'POST', '/api/user/devices/computer/dismiss', {})).status).toBe(403);
    expect((await call(await person('jane'), 'POST', '/api/user/devices/computer/dismiss', {})).body).toMatchObject({ told: 0 });
    expect(await deviceRows()).toHaveLength(1);
    expect((await call(await person('abhi'), 'POST', '/api/user/devices/computer/dismiss', {})).body).toMatchObject({ ok: true, told: 2 });
    expect(await deviceRows()).toEqual([]);
    await until(() => backs(own.id).length === 1 && backs(other.id).length === 1);
    expect(backs(own.id)[0]).toMatch(/^Abhimanyu said not now to “Turn on browsing through your computer”\. Carry on without their computer; tavya will not ask them again about it for a day/);
    // Asked again within the day: “Not now” sticks — told so, nothing opened or rung (the task still waits).
    expect((await call(await agent(own.id, 'abhi'), 'POST', `/api/tasks/${own.id}/relay/requests`, { why: 'Still blocked.' })).body)
      .toMatchObject({ status: 'pending', message: expect.stringMatching(/^Abhimanyu said not now to “Turn on browsing through your computer” at .*do not ask them/) });
    expect(await deviceRows()).toEqual([]);
    // A day later: asking opens a new step again (never a silent no-op).
    const asideKey = 'person-device:aside:abhi:computer';
    const aside = JSON.parse((await store.kvGet(asideKey))!) as { at: number; title: string };
    await store.kvSet(asideKey, JSON.stringify({ ...aside, at: aside.at - 25 * 3600_000 }));
    expect((await call(await agent(own.id, 'abhi'), 'POST', `/api/tasks/${own.id}/relay/requests`, { why: 'Still blocked.' })).body)
      .toMatchObject({ status: 'pending', message: expect.stringMatching(/^Asked Abhimanyu/) });
    expect(await deviceRows()).toHaveLength(1);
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
