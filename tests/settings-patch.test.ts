import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { KarmaxApi } from '../src/platform/api.js';
import { seedProfiles } from '../src/agent/profiles.js';
import type { Project } from '../src/domain/types.js';

/**
 * A settings save changes only the fields it names (PATCH): a value sets a
 * field, null removes it, and every other stored field stays as it was. On
 * 2026-12-07 a Task defaults save of "Allow several branches per task" also
 * removed the organization's base and target branch, because the console
 * replaced the whole row with what its form held (wiki incidents/lessons).
 */
describe('settings PATCH changes only the fields it names', () => {
  let dir: string, store: Store, project: Project, base: string, close: () => Promise<void>, token: string | null;
  let priorHome: string | undefined;

  beforeAll(async () => {
    priorHome = process.env.KARMAX_HOME;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-patch-'));
    process.env.KARMAX_HOME = dir;
    store = await Store.create(':memory:');
    await seedProfiles(store, 'mock');
    const tokens = new TokenAuthority();
    const worlds = new WorldRegistry();
    const client = { workflow: { getHandle: () => ({ query: async () => [] }), start: async () => ({}) } } as any;
    const providerConnections = { available: async () => false, list: async () => [] } as any;
    const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: dir, providerConnections });
    project = await store.createProject('Patch', { repos: [] });
    const gateway = await Gateway.create({ store, tokens, worlds, client, api, bus: new KarmaxBus(), providerConnections,
      contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
      agentInfo: { provider: 'mock', reason: 'settings patch test' } });
    const running = await gateway.listen(await findFreePortFrom(49110));
    base = running.url;
    close = running.close;
    // The console's own session (a loopback installation needs no sign-in).
    token = ((await (await fetch(`${base}/api/session`)).json()) as { token?: string }).token ?? null;
  });
  afterAll(async () => {
    await close?.();
    if (priorHome === undefined) delete process.env.KARMAX_HOME; else process.env.KARMAX_HOME = priorHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const request = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${route}`, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
    return { status: res.status, etag: res.headers.get('etag'), body: await res.json() as Record<string, unknown> };
  };
  const send = (method: string, route: string, values: Record<string, unknown>, headers?: Record<string, string>) =>
    request(method, route, { values }, headers);
  const stored = {
    base: 'master', target: 'master', remote: 'pr', landingAuthority: 'external', otherAttempts: 'cancel',
    responder: { kind: 'human', audience: ['@creator'] }, confirm: { layers: [{ kind: 'human', audience: ['@all'] }] },
  };

  it.each([
    ['organization', () => '/api/organizations/org_personal/settings/__common__', () => 'organization:org_personal'],
    ['project', () => `/api/settings/project/${project.id}/__common__`, () => project.id],
    ['installation', () => '/api/settings/global/__common__', () => 'global'],
  ])('%s Task defaults: saving one field leaves every other stored field as it was', async (_name, route, scope) => {
    await store.setSettings(scope(), '__common__', stored);
    const saved = await send('PATCH', route(), { multiPr: true });
    expect(saved.status).toBe(200);
    expect(await store.getSettings(scope(), '__common__')).toEqual({ ...stored, multiPr: true });
    // null resets a field to what it inherits; the rest stay.
    expect((await send('PATCH', route(), { base: null, multiPr: false })).status).toBe(200);
    const { base: _base, ...rest } = stored;
    expect(await store.getSettings(scope(), '__common__')).toEqual({ ...rest, multiPr: false });
  });

  it('checks a patched row as a full save would', async () => {
    await store.setSettings(project.id, '__common__', stored);
    const refused = await send('PATCH', `/api/settings/project/${project.id}/__common__`, { otherAttempts: 'sometimes' });
    expect(refused.status).toBe(400);
    expect(await store.getSettings(project.id, '__common__')).toEqual(stored);
  });

  it('routes a shared field patched into a workflow row to the shared row, null included', async () => {
    await store.setSettings(project.id, '__common__', stored);
    await store.setSettings(project.id, 'software-dev', { maxRevisions: 3 });
    expect((await send('PATCH', `/api/settings/project/${project.id}/software-dev`, { target: null, maxRevisions: 5 })).status).toBe(200);
    expect(await store.getSettings(project.id, 'software-dev')).toEqual({ maxRevisions: 5 });
    const { target: _target, ...rest } = stored;
    expect(await store.getSettings(project.id, '__common__')).toEqual(rest);
  });

  it('two saves of different fields at once both land', async () => {
    await store.setSettings('organization:org_personal', '__common__', stored);
    const route = '/api/organizations/org_personal/settings/__common__';
    await Promise.all([send('PATCH', route, { multiPr: false }), send('PATCH', route, { landingAuthority: 'auto' })]);
    expect(await store.getSettings('organization:org_personal', '__common__')).toEqual({ ...stored, multiPr: false, landingAuthority: 'auto' });
  });

  it('the same field saved twice: the last save wins', async () => {
    await store.setSettings('organization:org_personal', '__common__', stored);
    const route = '/api/organizations/org_personal/settings/__common__';
    await send('PATCH', route, { target: 'release' });
    await send('PATCH', route, { target: 'hotfix' });
    expect(await store.getSettings('organization:org_personal', '__common__')).toEqual({ ...stored, target: 'hotfix' });
  });

  it.each([
    ['organization', () => '/api/organizations/org_personal/settings/__common__', () => 'organization:org_personal'],
    ['project', () => `/api/settings/project/${project.id}/__common__`, () => project.id],
    ['installation', () => '/api/settings/global/__common__', () => 'global'],
  ])('%s: a whole-row PUT may not remove fields it did not load', async (_name, route, scope) => {
    await store.setSettings(scope(), '__common__', stored);
    // An old console sending only what its form held: refused, nothing changes.
    const refused = await send('PUT', route(), { remote: 'push', multiPr: true });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/would remove .*base.*target/);
    expect(await store.getSettings(scope(), '__common__')).toEqual(stored);
    // Every stored field included: it replaces them.
    expect((await send('PUT', route(), { ...stored, remote: 'push' })).status).toBe(200);
    expect(await store.getSettings(scope(), '__common__')).toEqual({ ...stored, remote: 'push' });
    // With If-Match naming the version read, a PUT may replace the whole row…
    const read = await request('GET', route());
    expect(read.etag).toMatch(/^".+"$/);
    expect((await send('PUT', route(), { remote: 'pr' }, { 'if-match': read.etag! })).status).toBe(200);
    expect(await store.getSettings(scope(), '__common__')).toEqual({ remote: 'pr' });
    // …but not once someone else changed it.
    const stale = await send('PUT', route(), { remote: 'push' }, { 'if-match': read.etag! });
    expect(stale.status).toBe(412);
    expect(await store.getSettings(scope(), '__common__')).toEqual({ remote: 'pr' });
  });

  it('the Environment recipe: PATCH changes only what it names; PUT may not drop the rest', async () => {
    const route = `/api/projects/${project.id}/environment`;
    expect((await request('PUT', route, { image: 'node:22', setup: ['apt-get update'], install: { app: ['npm ci'], api: ['pip install -r requirements.txt'] }, boot: ['npm run migrate'] })).status).toBe(200);
    // One install changed, another removed, nothing else named: the rest stays.
    const patched = await request('PATCH', route, { install: { app: ['npm ci --prefer-offline'], api: [] } });
    expect(patched.status).toBe(200);
    expect(patched.body.spec).toEqual({ image: 'node:22', setup: ['apt-get update'], install: { app: ['npm ci --prefer-offline'] }, boot: ['npm run migrate'] });
    expect((await request('PATCH', route, { image: null, includeDocker: true })).body.spec)
      .toEqual({ setup: ['apt-get update'], install: { app: ['npm ci --prefer-offline'] }, boot: ['npm run migrate'], includeDocker: true });
    const refused = await request('PUT', route, { setup: [] });
    expect(refused.status).toBe(409);
    expect((await request('GET', route)).body.spec).toEqual({ setup: ['apt-get update'], install: { app: ['npm ci --prefer-offline'] }, boot: ['npm run migrate'], includeDocker: true });
  });

  it('notification preferences: a save changes only the fields it sends', async () => {
    const route = '/api/inbox/preferences?organizationId=org_personal';
    const off = await request('PUT', route, { browser: false, routine: false });
    expect(off.status).toBe(200);
    const saved = await request('PUT', route, { pushUrgencies: { critical: true } });
    expect(saved.body).toMatchObject({ browser: false, routine: false, pushUrgencies: { critical: true } });
  });

  it('an agent default saved from the console keeps the prompt template it does not show', async () => {
    const route = `/api/profiles?projectId=${project.id}`;
    expect((await request('PUT', route, { role: 'do', projectId: project.id, provider: 'claude', model: 'claude-opus-5-5', promptTemplate: 'Be brief.' })).status).toBe(200);
    const saved = await request('PUT', route, { role: 'do', projectId: project.id, provider: 'claude', model: 'claude-sonnet-5-5' });
    expect(saved.body).toMatchObject({ model: 'claude-sonnet-5-5', promptTemplate: 'Be brief.' });
    const cleared = await request('PUT', route, { role: 'do', projectId: project.id, provider: 'claude', model: 'claude-sonnet-5-5', promptTemplate: null });
    expect(cleared.body.promptTemplate).toBeUndefined();
  });
});
