import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store/db.js';
import { Gateway } from '../src/gateway/server.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { WorldRegistry } from '../src/world/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { setRolloutStage } from '../src/platform/early-access.js';

/**
 * Show tab through the real gateway, as a signed-in person's console calls it (indike #96, 30 Dec 2026): the
 * person's session for `/api/user/browser/pages` names no project, so it held no organization's rights, and every
 * task outside the installation-wide grants (any organization but the operator's) was dropped as unreadable. The
 * agent's links to its open tabs then said "That tab isn't open in your browser any more." A person is judged
 * where each task is, as opening that task would judge them.
 */
let nextPort = 49_520;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const users = {
  ada: { id: 'ada', name: 'Ada', email: 'ada@example.test', emailVerified: true },
  eve: { id: 'eve', name: 'Eve', email: 'eve@example.test', emailVerified: true },
};

async function boot() {
  const store = await Store.create(':memory:');
  const tokens = new TokenAuthority(store), worlds = new WorldRegistry();
  const client = { workflow: { getHandle: () => ({ query: async () => [] }) } } as any;
  const authorization = await AuthorizationService.create(store);
  const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', authorization });
  const user = (headers: Headers) => Object.values(users).find((u) => headers.get('cookie') === `fixture=${u.id}`);
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization,
    identity: { sessionActive: async (id: string, userId: string) => id === `session-${userId}`,
      connectOrganizationNames: () => {},
      session: async (headers: Headers) => {
        const found = user(headers);
        return found ? { user: found, session: { id: `session-${found.id}` } } : null;
      },
      listUsers: async () => Object.values(users),
      userById: async (id: string) => Object.values(users).find((u) => u.id === id) ?? null,
    } as any,
    taskQueue: 'test', staticDir: 'web', bus: new KarmaxBus(), contributions: new ContributionRegistry(),
    overlays: new Overlays(), agentInfo: { provider: 'mock', reason: 'show tab verification' } });
  const server = await gateway.listen(await findFreePortFrom(nextPort += 10));
  // Ada's tavya browser on her ThinkPad: a CLI sign-in whose browser said hello (what a kept page's device is).
  const grants = (gateway as any).appGrants;
  const thinkpad = await grants.create({ userId: 'ada', kind: 'cli', clientId: 'tavya-cli', name: 'laptop', createdBy: { kind: 'user' } });
  await store.kvSet(`person-browser:device:${thinkpad.id}`, JSON.stringify({ id: 'thinkpad', browser: 'Chrome 150 on Linux', version: '1.22.1', capabilities: ['reveal'],
    app: 'cli', lastSeenAt: Date.now() - 3_600_000 }));
  cleanups.push(async () => { await server.close(); await store.close(); });
  await setRolloutStage(store, 'person-browser', 'on');
  /** An organization Ada owns, a project in it, and a task of hers with a tab left open in tavya's browser on her computer. */
  const place = async (name: string, project: string, page: number) => {
    const organization = await store.createOrganization({ name, ownerUserId: 'ada' });
    await authorization.bootstrapOrganizationOwner('system:test', 'ada', organization.id);
    const created = await store.createProject(project, {}, organization.id);
    const task = await store.createTask({ projectId: created.id, title: 'Draft the user page', workflow: 'just-do', workflowVersion: '1',
      params: { prompt: '' }, createdBy: { kind: 'user', userId: 'ada' } });
    // What Show tab keeps of a browser that is not connected now (BrowserPages.remember).
    await store.kvSet(`person-browser:pages:ada:${task.id}`, JSON.stringify([{ kind: 'computer', device: 'thinkpad', browser: 'Chrome 150 on Linux',
      page, at: Date.now(), title: 'Creating User:Srajma - Wikipedia', site: 'wikipedia.org' }]));
    return { organization, project: created, task };
  };
  const as = (userId: string) => async (route: string, body?: unknown) => {
    const response = await fetch(`${server.url}${route}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', cookie: `fixture=${userId}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  /** Show tab's live view socket: its first answer. */
  const view = (userId: string, taskId: string, page: number) => new Promise<any>((resolve, reject) => {
    const ws = new WebSocket(`${server.url.replace(/^http/, 'ws')}/ws/tab-view?task=${taskId}&page=${page}`, { headers: { cookie: `fixture=${userId}` } });
    ws.on('message', (raw) => { resolve(JSON.parse(String(raw))); ws.close(); });
    ws.on('close', (code, reason) => resolve({ closed: code, reason: String(reason) }));
    ws.on('error', reject);
  });
  return { store, place, as, view, grants, thinkpad };
}

describe('Show tab through the gateway: a person sees their tasks’ open tabs from every organization they belong to', () => {
  it('lists, shows and pictures the tab of a task in an organization that is not the installation’s own (indike #96)', async () => {
    const { place, as, view } = await boot();
    const nisada = await place('Niṣāda', 'indike.org', 2);
    const other = await place('Second', 'pramana', 5);
    const pages = await as('ada')('/api/user/browser/pages');
    expect(pages.status).toBe(200);
    expect(pages.body.tasks[nisada.task.id]).toEqual([expect.objectContaining({ page: 2, site: 'wikipedia.org', online: false })]);
    expect(pages.body.tasks[other.task.id]).toEqual([expect.objectContaining({ page: 5 })]);
    // The path the agent's link names (`<task address>#tab-2`), so the console finds which task a link is to.
    expect(pages.body.paths[nisada.task.id]).toBe(`/${encodeURIComponent(nisada.organization.slug!)}/indike-org/tasks/${nisada.task.num}`);
    // Its browser is not connected: said as such, never "not open any more".
    expect((await as('ada')('/api/user/browser/pages/show', { task: nisada.task.id, page: 2 })).body).toMatchObject({ shown: false, code: 'offline' });
    expect(await view('ada', nisada.task.id, 2)).toMatchObject({ type: 'view', code: 'offline', page: 2 });
  });

  it('a browser signed out since (its sign-in revoked): “isn’t signed in to tavya any more”, with its own last-seen (#1893)', async () => {
    const { place, as, view, grants, thinkpad } = await boot();
    const nisada = await place('Niṣāda', 'indike.org', 2);
    // Its own last hello (an hour ago), never another browser's.
    expect((await as('ada')('/api/user/browser/pages')).body.tasks[nisada.task.id]).toEqual([expect.objectContaining({ online: false,
      seenAt: expect.any(Number) })]);
    expect((await as('ada')('/api/user/browser/pages')).body.tasks[nisada.task.id][0].seenAt).toBeLessThan(Date.now() - 3_000_000);
    await grants.revoke(thinkpad.id, 'ada');
    expect((await as('ada')('/api/user/browser/pages')).body.tasks[nisada.task.id]).toEqual([expect.objectContaining({ online: false, gone: 'signed-out' })]);
    const said = { code: 'gone', reason: 'The browser that opened it isn’t signed in to tavya any more.', fix: { title: 'Ask the agent to open it again.' } };
    expect((await as('ada')('/api/user/browser/pages/show', { task: nisada.task.id, page: 2 })).body).toMatchObject({ shown: false, ...said });
    expect(await view('ada', nisada.task.id, 2)).toMatchObject({ type: 'view', page: 2, ...said });
  });

  it('still lists nothing of a task the person may not read', async () => {
    const { store, place, as } = await boot();
    const nisada = await place('Niṣāda', 'indike.org', 2);
    // Eve's own kept page of Ada's task (as if it had been pointed at her browser): she is no member of that organization.
    await store.kvSet(`person-browser:task-owner:${nisada.task.id}`, 'eve');
    await store.kvSet(`person-browser:pages:eve:${nisada.task.id}`, JSON.stringify([{ kind: 'computer', device: 'laptop', browser: 'Chrome', page: 2, at: Date.now() }]));
    expect((await as('eve')('/api/user/browser/pages')).body.tasks).toEqual({});
    expect((await as('eve')('/api/user/browser/pages/show', { task: nisada.task.id, page: 2 })).body).toMatchObject({ shown: false, code: 'not_found' });
  });
});
