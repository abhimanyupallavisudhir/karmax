import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { stubGateway } from './helpers/stub-gateway.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { storeBackends, type StoreBackend } from './helpers/store-backends.js';
import { MAX_RESUME_BYTES, MAX_RESUME_EVENTS } from '../src/gateway/fanout.js';
import { ChangeNotices, changeNoticeFor, filesChangedByEvent, filesChangedByRequest, writtenScope } from '../src/gateway/change-notices.js';

/**
 * Most writes record no task event (archiving, tags, priority, notes, reading an
 * inbox ask), so nothing told another tab, a phone or a colleague's page that
 * they happened: it showed the old state until a reload. Every request that
 * writes now tells the connections of whoever may read what it addressed.
 */
describe('which requests give a notice', () => {
  const scope = { organizationId: 'o', projectId: 'p', taskId: 't' };
  const base = { method: 'POST', path: '/api/tasks/t/archive', status: 200, capability: 'task:edit', scope };

  it('a write names the task, project and organization it addressed, and its area', () => {
    expect(changeNoticeFor(base)).toEqual({ area: 'task', organizationId: 'o', projectId: 'p', taskId: 't' });
    expect(changeNoticeFor({ ...base, path: '/api/projects/p/tags', capability: 'task:edit', scope: { organizationId: 'o', projectId: 'p' } }))
      .toEqual({ area: 'task', organizationId: 'o', projectId: 'p' });
    expect(changeNoticeFor({ ...base, client: 'tab_12345678' })?.client).toBe('tab_12345678');
    expect(changeNoticeFor({ ...base, client: ['a', 'b'] })?.client).toBeUndefined();
  });

  it('a read, a refused or failed request, and a read made with POST give none', () => {
    expect(changeNoticeFor({ ...base, method: 'GET' })).toBeUndefined();
    expect(changeNoticeFor({ ...base, status: 403 })).toBeUndefined();
    expect(changeNoticeFor({ ...base, status: 500 })).toBeUndefined();
    expect(changeNoticeFor({ ...base, path: '/api/vault/resolve', capability: 'credential:read' })).toBeUndefined();
    // Rendering a Review asks for signed file URLs with a POST.
    expect(changeNoticeFor({ ...base, path: '/api/tasks/t/review-action', capability: 'task:review:execute' })).toBeUndefined();
    // A write that names no organization, made by nobody in particular.
    expect(changeNoticeFor({ ...base, path: '/api/settings/global/appearance', capability: 'settings:write', scope: {} })).toBeUndefined();
  });

  it("a person's own state is theirs alone", () => {
    expect(changeNoticeFor({ method: 'PATCH', path: '/api/inbox', status: 200, capability: 'inbox:write',
      scope: { organizationId: 'o' }, userId: 'ana' })).toEqual({ area: 'inbox', personal: 'ana', organizationId: 'o' });
    expect(changeNoticeFor({ method: 'PUT', path: '/api/user/default-organization', status: 200, capability: 'none',
      scope: {}, userId: 'ana' })).toEqual({ area: 'user', personal: 'ana' });
    expect(changeNoticeFor({ method: 'PATCH', path: '/api/inbox', status: 200, capability: 'inbox:write', scope: { organizationId: 'o' } })).toBeUndefined();
    // An organization they just made is in no organization yet: their other tabs list it.
    expect(changeNoticeFor({ method: 'POST', path: '/api/organizations', status: 200, capability: 'organization:create', scope: {}, userId: 'ana' }))
      .toEqual({ area: 'organization', personal: 'ana' });
  });
});

/**
 * The apps' offline files (wiki features/offline-files) re-check their pins
 * when a project's files change: `{type: 'changed', area: 'files', projectId}`
 * for every way they change on the server — a Files write, a resource version,
 * a wiki page, a task landing, a push to one of its repositories.
 */
describe('which changes are a project\'s files changing', () => {
  it('requests that write files, and not those that only stage or read them', () => {
    const ok = (method: string, path: string, status = 200) => filesChangedByRequest({ method, path, status });
    expect(ok('POST', '/api/projects/p/files/changes')).toBe(true);
    expect(ok('POST', '/api/projects/p/resources')).toBe(true);
    expect(ok('POST', '/api/projects/p/resources/att_1/import')).toBe(true);
    expect(ok('POST', '/api/projects/p/resources/att_1/revisions')).toBe(true);
    expect(ok('POST', '/api/tasks/t/resources/att_1/promote')).toBe(true);
    expect(ok('PUT', '/api/projects/p/wiki/page')).toBe(true);
    expect(ok('DELETE', '/api/projects/p/wiki/page')).toBe(true);
    expect(ok('POST', '/api/projects/p/files/uploads')).toBe(false);
    expect(ok('POST', '/api/projects/p/files/plan')).toBe(false);
    expect(ok('GET', '/api/projects/p/files')).toBe(false);
    expect(ok('POST', '/api/projects/p/files/changes', 409)).toBe(false);
    expect(ok('POST', '/api/tasks/t/archive')).toBe(false);
  });

  it('events that move a branch or land a task', () => {
    expect(filesChangedByEvent({ type: 'merge.result', payload: { merged: true } })).toBe(true);
    expect(filesChangedByEvent({ type: 'merge.result', payload: { merged: false, conflict: true } })).toBe(false);
    expect(filesChangedByEvent({ type: 'github.pr.merged', payload: {} })).toBe(true);
    expect(filesChangedByEvent({ type: 'push.head', payload: { branch: 'b' } })).toBe(true);
    expect(filesChangedByEvent({ type: 'push.branch', payload: {} })).toBe(true);
    expect(filesChangedByEvent({ type: 'view.updated', payload: { status: 'done' } })).toBe(true);
    expect(filesChangedByEvent({ type: 'view.updated', payload: { status: 'running' } })).toBe(false);
    expect(filesChangedByEvent({ type: 'agent.output', payload: {} })).toBe(false);
  });
});

describe('what a write addressed', () => {
  const store = { taskProjectIdAsync: async (taskId: string) => (taskId === 't' ? 'p' : undefined), projectOrganizationAsync: async () => 'o' };

  it("is the record in its route; an agent's write that names none is about its own task", async () => {
    expect(await writtenScope({ organizationId: 'o', projectId: 'p', taskId: 'other' }, { kind: 'agent', taskId: 't' }, store))
      .toEqual({ organizationId: 'o', projectId: 'p', taskId: 'other' });
    expect(await writtenScope({}, { kind: 'agent', taskId: 't' }, store)).toEqual({ organizationId: 'o', projectId: 'p', taskId: 't' });
    // A project named without a task (a task created elsewhere) is not this agent's task.
    expect(await writtenScope({ organizationId: 'o', projectId: 'q' }, { kind: 'agent', taskId: 't' }, store)).toEqual({ organizationId: 'o', projectId: 'q' });
    expect(await writtenScope({}, { kind: 'human', taskId: '*' }, store)).toEqual({});
    expect(await writtenScope({}, { kind: 'agent', taskId: 'gone' }, store)).toEqual({});
  });
});

async function fixture(open: StoreBackend['open'], overrides: Parameters<typeof stubGateway>[0] = {}) {
    const store = await open(), tokens = new TokenAuthority(store);
    // Archive (the write these tests make) is decided by the API (KarmaxApi.setArchived).
    const h = await stubGateway({ store, tokens, api: new KarmaxApi({ store, tokens, client: {} as any, taskQueue: 'test' }), ...overrides });
    const organization = await h.store.createOrganization({ name: 'Team', ownerUserId: 'ana' });
    const elsewhere = await h.store.createOrganization({ name: 'Elsewhere', ownerUserId: 'eve' });
    const project = await h.store.createProject('App', {}, organization.id);
    const task = await h.store.createTask({ projectId: project.id, title: 'Ship it', workflow: 'just-do', workflowVersion: '1.0.0',
      params: {} as any, createdBy: { kind: 'user', userId: 'ana' } });
    // A person signed in from an app (a CLI login): this fixture has no sign-in service for a browser session.
    const mint = async (user: string, organizationId: string) => {
      const { token, record } = await h.tokens.mintPrincipal(`user:${user}`, ['*'], undefined, 60 * 60 * 1000, organizationId);
      await h.store.putScopedToken(crypto.createHash('sha256').update(token).digest('hex'), record.id, { ...record,
        actor: { kind: 'autonomous', principal: `user:${user}` }, humanSubject: { kind: 'user', userId: user, presence: 'delegated' } } as any,
      record.expiresAt);
      return token;
    };
    const sockets: WebSocket[] = [];
    const listen = async (token: string, client?: string, query = '', all?: any[]) => {
      const ws = new WebSocket(`${h.base.replace('http:', 'ws:')}/ws?${client ? `client=${client}&` : ''}${query}`, { headers: { authorization: `Bearer ${token}` } });
      sockets.push(ws);
      const heard: any[] = [];
      ws.on('message', (data) => {
        const message = JSON.parse(String(data));
        if (message.type !== 'pong' && message.type !== 'timing.setting') all?.push(message);
        if (message.type === 'changed') { const { cursor: _cursor, ...notice } = message; heard.push(notice); }
      });
      await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
      // Subscribed once the gateway has answered a ping (its handlers attach after its reads).
      await new Promise<void>((resolve) => {
        const ping = setInterval(() => ws.send('{"type":"ping"}'), 20);
        ws.on('message', function pong(data) { if (String(data).includes('pong')) { clearInterval(ping); ws.off('message', pong); resolve(); } });
      });
      return heard;
    };
    const request = (token: string, method: string, path: string, body?: unknown, client?: string) => fetch(`${h.base}${path}`, { method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(client ? { 'x-tavya-client': client } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
    return { h, organization, elsewhere, project, task, mint, listen, request, settle, sockets,
      async close() { for (const ws of sockets) ws.terminate(); await h.close(); } };
  }

describe.each(storeBackends)('the live stream carries them ($name)', ({ open }) => {

  it('a write reaches every connection that may read it, except the tab that made it', async () => {
    const f = await fixture(open);
    try {
      const ana = await f.mint('ana', f.organization.id), ben = await f.mint('ben', f.organization.id), eve = await f.mint('eve', f.elsewhere.id);
      const [acting, otherTab, colleague, outsider] = [await f.listen(ana, 'tab_acting01'), await f.listen(ana, 'tab_other001'), await f.listen(ben), await f.listen(eve)];
      expect((await f.request(ana, 'POST', `/api/tasks/${f.task.id}/archive`, { archived: true }, 'tab_acting01')).status).toBe(200);
      await expect.poll(() => otherTab).toEqual([{ type: 'changed', area: 'task', organizationId: f.organization.id, projectId: f.project.id, taskId: f.task.id }]);
      await expect.poll(() => colleague.length).toBe(1);
      await f.settle();
      expect(acting).toEqual([]);
      expect(outsider).toEqual([]);
      expect((await f.h.store.getTask(f.task.id))?.params.archived).toBe(true);

      // A read tells nobody, and neither does a write that was refused.
      await f.request(ana, 'GET', `/api/tasks/${f.task.id}/responsibility`);
      expect((await f.request(eve, 'POST', `/api/tasks/${f.task.id}/archive`, { archived: false })).status).toBeGreaterThanOrEqual(400);
      await f.settle();
      expect(otherTab).toHaveLength(1);
      expect(colleague).toHaveLength(1);
    } finally { await f.close(); }
  });

  it('a task landing tells the project\'s readers its files changed', async () => {
    const f = await fixture(open);
    try {
      const ana = await f.mint('ana', f.organization.id), eve = await f.mint('eve', f.elsewhere.id);
      const [reader, outsider] = [await f.listen(ana), await f.listen(eve)];
      await f.h.store.appendEvent({ taskId: f.task.id, type: 'merge.result', ts: Date.now(), payload: { merged: true, sha: 'abc' } });
      await expect.poll(() => reader.filter((m) => m.area === 'files'), { timeout: 3000 })
        .toEqual([{ type: 'changed', area: 'files', organizationId: f.organization.id, projectId: f.project.id }]);
      await f.settle();
      expect(outsider).toEqual([]);
    } finally { await f.close(); }
  });

  it("reading an inbox ask reaches the person's other tabs and nobody else", async () => {
    const f = await fixture(open);
    try {
      await f.h.store.appendEvent({ taskId: f.task.id, type: 'task.mentioned', ts: Date.now(),
        payload: { recipients: ['user:ana'], by: 'agent:do', text: 'Deployed.' } });
      const [item] = await f.h.store.listInbox('ana', f.organization.id);
      expect(item).toMatchObject({ kind: 'mentioned', unread: true });
      const ana = await f.mint('ana', f.organization.id), ben = await f.mint('ben', f.organization.id);
      const [acting, phone, colleague] = [await f.listen(ana, 'tab_acting01'), await f.listen(ana, 'tab_phone001'), await f.listen(ben)];
      const read = await f.request(ana, 'PATCH', `/api/inbox?organizationId=${f.organization.id}`, { ids: [item!.id] }, 'tab_acting01');
      expect([read.status, read.status === 200 ? '' : await read.text()]).toEqual([200, '']);
      await expect.poll(() => phone).toEqual([{ type: 'changed', area: 'inbox', organizationId: f.organization.id, own: true }]);
      await f.settle();
      expect(acting).toEqual([]);
      expect(colleague).toEqual([]);
      expect((await f.h.store.attentionAsks('ana', f.organization.id)).size).toBe(0);
    } finally { await f.close(); }
  });
});

/**
 * A page out of sight, or whose socket dropped, used to miss what was said
 * meanwhile, and its catch-up re-read some of what it showed and not the rest
 * (#1108's stale review file; #1111). A reconnecting page now names where it
 * stopped and is told what it missed, events and notices, before `hello`.
 */
describe('a reconnecting page is told what it missed', () => {
  it('numbers notices and keeps the last ones of this process', () => {
    const notices = new ChangeNotices(4);
    expect(notices.since(`${notices.epoch}:0`)).toEqual([]);
    for (let n = 1; n <= 7; n++) notices.publish({ area: 'task', organizationId: 'o', taskId: `t${n}` });
    expect(notices.head()).toBe(7);
    expect(notices.since(`${notices.epoch}:5`)?.map((notice) => [notice.seq, notice.taskId])).toEqual([[6, 't6'], [7, 't7']]);
    expect(notices.since(`${notices.epoch}:7`)).toEqual([]);
    expect(notices.since(`${notices.epoch}:1`), 'older than what is kept').toBeUndefined();
    expect(notices.since(`${notices.epoch}:9`), 'ahead of this process').toBeUndefined();
    expect(notices.since('elsewhere:5'), 'another process (a restart)').toBeUndefined();
  });
});

// The replay reads the events table: production is PostgreSQL, so both databases.
describe.each(storeBackends)('a reconnecting socket ($name)', ({ open }) => {
  // A socket's first `hello`, and everything it hears after it (pongs and timing aside).
  const connect = async (f: Awaited<ReturnType<typeof fixture>>, token: string, query = '') => {
    const heard: any[] = [];
    await f.listen(token, 'tab_phone001', query, heard);
    await expect.poll(() => heard.some((message) => message.type === 'hello'), { timeout: 10_000 }).toBe(true);
    return heard;
  };
  const passed = () => new Promise((resolve) => setTimeout(resolve, 700)); // the gateway's log has read it (it polls every 500 ms)

  it('hello names the console the server serves, as /api/meta does: a page out of sight hears of a deploy as it reconnects (#1691)', async () => {
    const web = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-console-'));
    fs.writeFileSync(path.join(web, 'app.js'), '// the console');
    const f = await fixture(open, { staticDir: web });
    try {
      const ana = await f.mint('ana', f.organization.id);
      const before = (await connect(f, ana)).find((message) => message.type === 'hello');
      const meta = await (await fetch(`${f.h.base}/api/meta`)).json() as { consoleRevision?: string };
      expect(before.consoleRevision).toMatch(/\S/);
      expect(before.consoleRevision).toBe(meta.consoleRevision);
      f.sockets.at(-1)!.terminate();
      fs.writeFileSync(path.join(web, 'app.js'), '// the console, deployed again');
      const after = (await connect(f, ana)).find((message) => message.type === 'hello');
      expect(after.consoleRevision).toMatch(/\S/);
      expect(after.consoleRevision).not.toBe(before.consoleRevision);
    } finally { await f.close(); fs.rmSync(web, { recursive: true, force: true }); }
  });

  it('a socket resuming from its cursor hears the events and notices it missed, then hello; one it cannot resume, resync', async () => {
    const f = await fixture(open);
    try {
      const ana = await f.mint('ana', f.organization.id);
      const first: any[] = [];
      await f.listen(ana, 'tab_phone001', '', first);
      await expect.poll(() => first.find((message) => message.type === 'hello')).toBeTruthy();
      const hello = first.find((message) => message.type === 'hello');
      expect(hello).toEqual({ type: 'hello', seq: expect.any(Number), cursor: expect.stringMatching(/^[\w-]+:\d+$/) });
      f.sockets[0]!.terminate();
      // Away: an agent speaks (an event) and someone archives the task (a notice, and an
      // event saying who, so its end is not news to them: KarmaxApi.setArchived).
      await f.h.store.appendEvent({ taskId: f.task.id, type: 'conversation.message', ts: Date.now(), payload: { role: 'agent', text: 'Done.' } });
      expect((await f.request(ana, 'POST', `/api/tasks/${f.task.id}/archive`, { archived: true })).status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 700)); // the gateway's log has passed it (it polls every 500 ms)
      const back: any[] = [];
      await f.listen(ana, 'tab_phone001', `after=${hello.seq}&notices=${encodeURIComponent(hello.cursor)}&project=${f.project.id}&task=${f.task.id}`, back);
      // Notices and events are not ordered with each other; each kind is in order.
      await expect.poll(() => back.map((message) => message.type)).toEqual(['changed', 'conversation.message', 'task.archived', 'hello']);
      expect(back[0]).toMatchObject({ area: 'task', taskId: f.task.id });
      expect(back[1]).toMatchObject({ taskId: f.task.id, payload: { text: 'Done.' }, seq: expect.any(Number) });
      expect(back[2]).toMatchObject({ taskId: f.task.id, payload: { by: 'ana', archived: true } });
      expect(back[3]).toEqual({ type: 'hello', seq: back[2].seq, cursor: back[0].cursor });
      // From another gateway process's cursor nothing can be told: read the page again.
      const lost: any[] = [];
      await f.listen(ana, 'tab_phone001', `after=${back[2].seq}&notices=gone:3`, lost);
      await expect.poll(() => lost.find((message) => message.type === 'hello')).toMatchObject({ resync: true });
    } finally { await f.close(); }
  });

  it(`a socket that missed exactly ${MAX_RESUME_EVENTS} events, some of 100 KB and more, hears them all; one more and it reads again`, async () => {
    const f = await fixture(open);
    try {
      const ana = await f.mint('ana', f.organization.id);
      const hello = (await connect(f, ana)).find((message) => message.type === 'hello');
      f.sockets.at(-1)!.terminate();
      const big = new Map([[100, 100_000], [250, 150_000], [499, 400_000]]);
      for (let index = 0; index < MAX_RESUME_EVENTS; index++)
        await f.h.store.appendEvent({ taskId: f.task.id, type: 'agent.activity', ts: index,
          payload: { index, ...(big.has(index) ? { detail: 'x'.repeat(big.get(index)!) } : {}) } });
      await passed();
      const query = `after=${hello.seq}&notices=${encodeURIComponent(hello.cursor)}&project=${f.project.id}&task=${f.task.id}`;
      const back = await connect(f, ana, query);
      const events = back.filter((message) => message.type === 'agent.activity');
      expect(events.map((event) => event.payload.index)).toEqual(Array.from({ length: MAX_RESUME_EVENTS }, (_, index) => index));
      expect([...big.keys()].map((index) => events[index].payload.detail.length)).toEqual([...big.values()]);
      expect(back.at(-1)).toEqual({ type: 'hello', seq: events.at(-1).seq, cursor: hello.cursor });
      f.sockets.at(-1)!.terminate();
      await f.h.store.appendEvent({ taskId: f.task.id, type: 'agent.activity', ts: 0, payload: { index: MAX_RESUME_EVENTS } });
      await passed();
      const again = await connect(f, ana, query);
      expect(again.map((message) => message.type)).toEqual(['hello']);
      expect(again[0]).toMatchObject({ resync: true });
    } finally { await f.close(); }
  });

  // Past what a socket may hold unsent, the gateway drops it: a replay of 50 MB
  // of steps had the page reconnect 11 times, the log read again each time.
  it(`a socket that missed more than ${MAX_RESUME_BYTES / 1024} KiB of events reads its page again at once`, async () => {
    const f = await fixture(open);
    try {
      const ana = await f.mint('ana', f.organization.id);
      const hello = (await connect(f, ana)).find((message) => message.type === 'hello');
      f.sockets.at(-1)!.terminate();
      for (let index = 0; index < 11; index++)
        await f.h.store.appendEvent({ taskId: f.task.id, type: 'agent.activity', ts: index, payload: { index, detail: 'x'.repeat(100_000) } });
      await passed();
      const back = await connect(f, ana, `after=${hello.seq}&notices=${encodeURIComponent(hello.cursor)}&project=${f.project.id}&task=${f.task.id}`);
      expect(back.map((message) => message.type)).toEqual(['hello']);
      expect(back[0]).toMatchObject({ resync: true });
    } finally { await f.close(); }
  });
});
