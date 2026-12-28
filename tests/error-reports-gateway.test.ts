import fs from 'node:fs';
import WebSocket from 'ws';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Gateway, routeCapability } from '../src/gateway/server.js';
import { consoleBuild } from '../src/gateway/static-assets.js';
import { clientWentAway } from '../src/gateway/error-status.js';
import { AuthorizationService, ORGANIZATION_GRANT_CEILING, projectScope } from '../src/platform/authorization.js';
import { PLATFORM_API_CATALOG } from '../src/platform/catalog.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { Store } from '../src/store/db.js';
import { Overlays } from '../src/store/overlays.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { WorldRegistry } from '../src/world/registry.js';
import { configureErrorReports, ERROR_EVENT_TYPE, errorReporter, FEEDBACK_EVENT_TYPE } from '../src/platform/error-reports.js';
import { eventTypeMatches } from '../src/domain/project-events.js';
import { ERROR_FIXER_TRIGGER } from '../src/platform/error-fixer.js';

/**
 * Error reports through the gateway (wiki features/error-reports): only an
 * installation operator (or an agent with that authority) chooses where they
 * go, choosing makes the fixer with the caller's token, and a request that
 * fails unexpectedly (500) becomes a report; a refusal (4xx) does not.
 */
describe('error reports through the gateway', () => {
  let home: string;
  let store: Store;
  let base: string;
  let close: () => Promise<void>;
  let ops: { id: string };
  const tokens = new TokenAuthority();
  const made: Array<{ token: string; input: any }> = [];
  const tokenFor: Record<string, string> = {};
  const call = (token: string, method: string, route: string, body?: unknown) =>
    fetch(`${base}${route}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-error-reports-'));
    fs.copyFileSync(new URL('../web/index.html', import.meta.url), path.join(home, 'index.html'));
    store = await Store.create(':memory:');
    configureErrorReports(store, { role: 'gateway' });
    ops = await store.createProject('tavya');
    // Every other API call fails as an unexpected bug would. `engine` is the
    // API's permission engine, a property the gateway shares, not a call: with
    // none, the gateway uses the one for its own services.
    const api = new Proxy({
      engine: undefined,
      getTaskView: async (_token: string, taskId: string) => (await store.getTask(taskId))?.lastView,
      createTask: async (token: string, input: any) => {
        made.push({ token, input });
        return store.createTask({ projectId: input.projectId, title: input.title, workflow: 'software-dev', workflowVersion: '1.30.0',
          params: { prompt: input.prompt, ...input.params } });
      },
    }, { get: (target, key) => key in target ? (target as any)[key] : async () => { throw new TypeError('Cannot read properties of undefined (reading \'id\')'); } });
    const gateway = await Gateway.create({
      store, bus: new KarmaxBus(), tokens, contributions: new ContributionRegistry(), overlays: new Overlays(),
      client: {} as any, api, taskQueue: 'test', staticDir: home,
      agentInfo: { provider: 'mock', reason: 'error reports test' }, worlds: new WorldRegistry(),
    } as any);
    const running = await gateway.listen(await findFreePortFrom(48_600));
    base = running.url;
    close = running.close;
    const tenant = await store.createOrganization({ name: 'Tenant', ownerUserId: 'owner' });
    tokenFor.operator = (await tokens.mintPrincipal('user:op', ['*'])).token;
    tokenFor.reader = (await tokens.mintPrincipal('user:reader', ['settings:read'])).token;
    tokenFor.tenantOwner = (await tokens.mintPrincipal('user:owner', ORGANIZATION_GRANT_CEILING, undefined, undefined, tenant.id)).token;
  }, 30_000);

  afterAll(async () => {
    await close?.();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('is installation authority, listed for agents', async () => {
    expect(routeCapability('GET', '/api/settings/error-reports')).toBe('settings:read');
    expect(routeCapability('PUT', '/api/settings/error-reports')).toBe('settings:write');
    expect(PLATFORM_API_CATALOG.installation.some((entry: string) => entry.startsWith('GET|PUT /api/settings/error-reports '))).toBe(true);
    expect((await call(tokenFor.reader!, 'GET', '/api/settings/error-reports')).status).toBe(200);
    for (const who of ['reader', 'tenantOwner'])
      expect((await call(tokenFor[who]!, 'PUT', '/api/settings/error-reports', { projectId: ops.id })).status).toBe(403);
    expect(made).toEqual([]);
  });

  it('sends reports to a project and makes its fixer with the operator\'s token; a 500 becomes a report, a 404 does not', async () => {
    expect((await call(tokenFor.operator!, 'PUT', '/api/settings/error-reports', { projectId: 'proj_missing' })).status).toBe(404);
    const saved = await call(tokenFor.operator!, 'PUT', '/api/settings/error-reports', { projectId: ops.id });
    expect(saved.status).toBe(200);
    const { settings } = await saved.json() as { settings: { projectId: string; fixerTaskId: string } };
    expect(settings).toEqual({ projectId: ops.id, fixerTaskId: expect.stringMatching(/^task_/) });
    expect(made).toEqual([{ token: tokenFor.operator, input: expect.objectContaining({ params: expect.objectContaining({ triggers: [ERROR_FIXER_TRIGGER] }) }) }]);
    expect(await (await call(tokenFor.reader!, 'GET', '/api/settings/error-reports')).json()).toEqual({ settings });

    expect((await call(tokenFor.operator!, 'GET', '/api/no-such-route')).status).toBe(404);
    const failed = await call(tokenFor.operator!, 'GET', `/api/tasks/${settings.fixerTaskId}/follow-up-triggers`);
    expect(failed.status).toBe(500);
    const reports = async () => (await store.listProjectEvents(ops.id)).filter((event) => event.type === ERROR_EVENT_TYPE);
    await expect.poll(reports).toHaveLength(1);
    const [report] = await reports();
    expect(report).toMatchObject({ source: 'tavya', payload: { kind: 'request', name: 'TypeError', process: 'gateway',
      where: 'GET /api/tasks/:id/follow-up-triggers', message: "Cannot read properties of undefined (reading 'id')" } });

    expect((await call(tokenFor.operator!, 'PUT', '/api/settings/error-reports', { projectId: null })).status).toBe(200);
    expect(await (await call(tokenFor.operator!, 'GET', '/api/settings/error-reports')).json()).toEqual({ settings: {} });
  });

  it('lets anyone signed in report an error they saw, counted on one bug, a bounded number of times', async () => {
    expect(routeCapability('POST', '/api/error-reports')).toBe('none');
    // Off: there is nowhere to report to, and the console is told so.
    const off = await call(tokenFor.tenantOwner!, 'POST', '/api/error-reports', { message: 'HTTP 502', where: '/tenant/app/tasks/:n' });
    expect(off.status).toBe(409);
    expect(await (await fetch(`${base}/api/meta`)).json()).toMatchObject({ errorReports: false });
    expect((await call(tokenFor.operator!, 'PUT', '/api/settings/error-reports', { projectId: ops.id })).status).toBe(200);
    expect(await (await fetch(`${base}/api/meta`)).json()).toMatchObject({ errorReports: true });
    for (let i = 0; i < 3; i++)
      expect(await (await call(tokenFor.tenantOwner!, 'POST', '/api/error-reports', { message: 'HTTP 502', where: '/tenant/app/tasks/:n', note: 'while sending a message' })).json()).toMatchObject({ reported: true });
    const reported = (await store.listProjectEvents(ops.id)).filter((event) => event.type === ERROR_EVENT_TYPE && event.payload.kind === 'reported');
    expect(reported).toMatchObject([{ count: 3, source: 'tavya', payload: { name: 'Reported', message: 'HTTP 502', where: '/tenant/app/tasks/:n',
      detail: { reportedBy: 'user:owner', inTheirWords: true, note: 'while sending a message' } } }]);
    // A person may file 20 an hour (the report above that was refused as off counted too).
    for (let i = 0; i < 16; i++) expect((await call(tokenFor.tenantOwner!, 'POST', '/api/error-reports', { message: 'HTTP 502' })).status).toBe(200);
    expect((await call(tokenFor.tenantOwner!, 'POST', '/api/error-reports', { message: 'HTTP 502' })).status).toBe(429);
    expect((await call(tokenFor.operator!, 'PUT', '/api/settings/error-reports', { projectId: null })).status).toBe(200);
  });

  // #1623: a report and its sender's tab are judged against the console this server serves.
  it('stamps a report with the console build it was sent from, counts outdated tabs, and says nothing for other clients', async () => {
    fs.writeFileSync(path.join(home, 'app.js'), "const CONSOLE_BUILD = '__CONSOLE_BUILD__';\n");
    fs.writeFileSync(path.join(home, 'styles.css'), ':root { --tavya-build: "__CONSOLE_BUILD__"; }\n');
    const current = consoleBuild(home)!.id;
    const old = '0123456789abcdef';
    expect(current).toMatch(/^[0-9a-f]{16}$/);
    expect(current).not.toBe(old);
    expect((await call(tokenFor.operator!, 'PUT', '/api/settings/error-reports', { projectId: ops.id })).status).toBe(200);
    const send = (message: string, build?: string) => fetch(`${base}/api/error-reports`, { method: 'POST',
      headers: { authorization: `Bearer ${tokenFor.operator}`, 'content-type': 'application/json', ...(build ? { 'x-tavya-build': build } : {}) },
      body: JSON.stringify({ message }) });
    const sent: Array<[string, string | undefined]> = [['From an old tab', old], ['From a current tab', current], ['From the CLI', undefined], ['Forged build', 'x"}']];
    for (const [message, build] of sent)
      expect((await send(message, build)).status).toBe(200);
    const detail = async (message: string) => (await store.listProjectEvents(ops.id))
      .find((event) => event.type === ERROR_EVENT_TYPE && event.payload.message === message)?.payload.detail;
    expect(await detail('From an old tab')).toMatchObject({ console: { build: old, outdated: true } });
    expect(await detail('From a current tab')).toMatchObject({ console: { build: current, outdated: false } });
    expect(await detail('From the CLI')).not.toHaveProperty('console');
    expect(await detail('Forged build')).not.toHaveProperty('console');
    // Open tabs by build, from their event socket; requests by the header.
    const sockets = await Promise.all([old, current].map((build) => new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?build=${build}`, { headers: { authorization: `Bearer ${tokenFor.operator}` } });
      ws.once('message', () => resolve(ws));
      ws.once('error', reject);
    })));
    const metrics = async () => (await call(tokenFor.operator!, 'GET', '/api/metrics')).text();
    let text = await metrics();
    expect(text).toContain('karmax_console_tabs{build="outdated"} 1\n');
    expect(text).toContain('karmax_console_tabs{build="current"} 1\n');
    expect(text).toMatch(/^karmax_console_requests_total\{build="outdated"\} 1$/m);
    expect(text).toMatch(/^karmax_console_requests_total\{build="current"\} 1$/m);
    expect(text).toMatch(/^karmax_console_requests_total\{build="unknown"\} 1$/m);
    for (const ws of sockets) ws.close();
    await expect.poll(async () => (text = await metrics()).includes('karmax_console_tabs{build="outdated"} 0\n')).toBe(true);
    expect(text).toContain('karmax_console_tabs{build="current"} 0\n');
    fs.rmSync(path.join(home, 'app.js'));
    fs.rmSync(path.join(home, 'styles.css'));
    expect((await call(tokenFor.operator!, 'PUT', '/api/settings/error-reports', { projectId: null })).status).toBe(200);
  });

  // tavya-error 9a1cd9333f3c057a (2026-11-15): a person closed the page while
  // POST /review-action's body was on its way; Node failed the body with
  // ECONNRESET "aborted", which was answered as a 500 and filed as a bug.
  it('counts a report of a task\'s error at when the task failed, not when it was reported', async () => {
    expect((await call(tokenFor.operator!, 'PUT', '/api/settings/error-reports', { projectId: ops.id })).status).toBe(200);
    const project = await store.createProject('legacy');
    const task = await store.createTask({ projectId: project.id, title: 'old', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'p' } });
    const failedAt = Date.parse('2026-09-26T21:40:00Z');
    const error = 'Activity task failed → GitHub API 422: {"message":"Validation Failed"}';
    await store.saveView(task.id, { taskId: task.id, title: 'old', workflow: 'software-dev', stage: 'done', status: 'done', error,
      messages: [], actions: [], state: {}, updatedAt: failedAt } as any);
    expect(await (await call(tokenFor.operator!, 'POST', '/api/error-reports', { taskId: task.id })).json()).toMatchObject({ reported: true });
    const [reported] = (await store.listProjectEvents(ops.id)).filter((event) => event.type === ERROR_EVENT_TYPE && event.payload.taskId === task.id);
    expect(reported).toMatchObject({ occurredAt: failedAt, payload: { kind: 'reported', occurredAt: new Date(failedAt).toISOString() } });
    expect(reported!.payload.revision).toBeUndefined();
    expect((await call(tokenFor.operator!, 'PUT', '/api/settings/error-reports', { projectId: null })).status).toBe(200);
  });

  // 2026-11-17, day one of #965 on tavya.io: a report was dated by the task's view, which
  // keeps changing after its failure; when its status last changed was never read.
  it('dates a report by when the task\'s status changed, when its view changed since', async () => {
    expect((await call(tokenFor.operator!, 'PUT', '/api/settings/error-reports', { projectId: ops.id })).status).toBe(200);
    const project = await store.createProject('later');
    const task = await store.createTask({ projectId: project.id, title: 'old', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'p' } });
    const failedAt = Date.parse('2026-09-27T00:54:56Z');
    await store.saveView(task.id, { taskId: task.id, title: 'old', workflow: 'software-dev', stage: 'do', status: 'blocked', error: 'Activity task failed → boom',
      messages: [], actions: [], state: {}, updatedAt: failedAt + 3 * 86_400_000 } as any);
    await store.db.prepare('UPDATE tasks SET statusChangedAt=? WHERE id=?').run(failedAt, task.id);
    expect(await (await call(tokenFor.operator!, 'POST', '/api/error-reports', { taskId: task.id })).json()).toMatchObject({ reported: true });
    const [reported] = (await store.listProjectEvents(ops.id)).filter((event) => event.type === ERROR_EVENT_TYPE && event.payload.taskId === task.id);
    expect(reported).toMatchObject({ occurredAt: failedAt });
    expect((await call(tokenFor.operator!, 'PUT', '/api/settings/error-reports', { projectId: null })).status).toBe(200);
  });

  it('files no report when the client goes away before its request is read', async () => {
    expect((await call(tokenFor.operator!, 'PUT', '/api/settings/error-reports', { projectId: ops.id })).status).toBe(200);
    const reported = vi.spyOn(errorReporter()!, 'report');
    const failed = vi.spyOn(Gateway.prototype as any, 'fail');
    const { port } = new URL(base);
    // Headers promise a body; part of it arrives, then the connection closes.
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(Number(port), '127.0.0.1', () => {
        socket.write(`POST /api/tasks/task_gone/review-action HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer ${tokenFor.operator}\r\n`
          + 'content-type: application/json\r\ncontent-length: 200\r\n\r\n{"index":');
        setTimeout(() => { socket.destroy(); resolve(); }, 100);
      });
      socket.on('error', reject);
    });
    // The gateway meets the aborted body, and whatever it reports is recorded.
    await expect.poll(() => failed.mock.calls.some(([, error]) => (error as Error)?.message === 'aborted')).toBe(true);
    await Promise.all(reported.mock.results.map((result) => result.value));
    expect(reported).not.toHaveBeenCalled();
    failed.mockRestore();
    reported.mockRestore();
    const events = (await store.listProjectEvents(ops.id)).filter((event) => event.type === ERROR_EVENT_TYPE);
    expect(events.map((event) => (event.payload as { message: string }).message)).not.toContain('aborted');
    expect((await call(tokenFor.operator!, 'PUT', '/api/settings/error-reports', { projectId: null })).status).toBe(200);
  });
});

// rw-data #8 (2026-11-21): its owner, signed in to tavya.io, pressed Report on the
// task's error and got "no task task_mwpi9puz60f1a3e38a". A browser session's token
// is minted for the organization its route names, and POST /api/error-reports names
// its task only in the body, so the task was checked against the person's token for
// no organization in particular, which reads no project of any.
describe('reporting a task\'s error from a browser session', () => {
  let home: string;
  let store: Store;
  let base: string;
  let close: () => Promise<void>;
  let ops: { id: string };
  let task: { id: string };
  const operator = { token: '' };
  const browser = (route: string, body: unknown, cookie = 'krmax_session=owner-browser') =>
    fetch(`${base}${route}`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-error-reports-browser-'));
    fs.copyFileSync(new URL('../web/index.html', import.meta.url), path.join(home, 'index.html'));
    store = await Store.create(':memory:');
    configureErrorReports(store, { role: 'gateway' });
    const tokens = new TokenAuthority(store);
    const authorization = await AuthorizationService.create(store);
    // The person's own organization, where their session acts by default, and another they belong to.
    await store.claimPersonalOrganization('owner');
    ops = await store.createProject('tavya');
    const family = await store.createOrganization({ name: 'Family', ownerUserId: 'owner' });
    const data = await store.createProject('rw-data', {}, family.id);
    await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(data.id), profileId: 'maintainer' });
    task = await store.createTask({ projectId: data.id, title: 'collect', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'p' } });
    await store.saveView(task.id, { taskId: task.id, title: 'collect', workflow: 'software-dev', stage: 'setup', status: 'blocked',
      error: 'Activity task failed → restic stopped without finishing', messages: [], actions: [], state: {}, updatedAt: Date.now() } as any);
    const identity = {
      session: async (headers: Headers) => headers.get('cookie')?.includes('krmax_session=owner-browser')
        ? { session: { id: 'owner-browser', userId: 'owner', expiresAt: new Date(Date.now() + 3_600_000) },
          user: { id: 'owner', name: 'Owner', email: 'owner@example.com' } }
        : headers.get('cookie')?.includes('krmax_session=outsider-browser')
          ? { session: { id: 'outsider-browser', userId: 'outsider', expiresAt: new Date(Date.now() + 3_600_000) },
            user: { id: 'outsider', name: 'Outsider', email: 'outsider@example.com' } }
          : undefined,
      providersForUserAsync: async () => [],
      sessionActive: async () => true,
      userById: async (id: string) => ({ id, name: id, email: `${id}@example.com` }),
      listUsers: async () => [],
      connectOrganizationNames: () => undefined,
    };
    const api = new Proxy({
      engine: undefined, // the gateway's permission engine is then the one for its own services
      getTaskView: async (_token: string, taskId: string) => (await store.getTask(taskId))?.lastView,
      createTask: async (_token: string, input: any) => store.createTask({ projectId: input.projectId, title: input.title,
        workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: input.prompt, ...input.params } }),
    }, { get: (target, key) => key in target ? (target as any)[key] : async () => { throw new Error(`unexpected api.${String(key)}`); } });
    const gateway = await Gateway.create({
      store, bus: new KarmaxBus(), tokens, authorization, identity, contributions: new ContributionRegistry(), overlays: new Overlays(),
      client: {} as any, api, taskQueue: 'test', staticDir: home,
      agentInfo: { provider: 'mock', reason: 'error reports test' }, worlds: new WorldRegistry(),
    } as any);
    const running = await gateway.listen(await findFreePortFrom(48_700));
    base = running.url;
    close = running.close;
    operator.token = (await tokens.mintPrincipal('user:op', ['*'])).token;
    const saved = await fetch(`${base}/api/settings/error-reports`, { method: 'PUT',
      headers: { authorization: `Bearer ${operator.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ projectId: ops.id }) });
    expect(saved.status).toBe(200);
  }, 30_000);

  afterAll(async () => {
    await close?.();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('reads the task in its own organization, not the one the session acts in by default', async () => {
    const answer = await browser('/api/error-reports', { taskId: task.id });
    expect(await answer.json()).toMatchObject({ reported: true });
    const [reported] = (await store.listProjectEvents(ops.id)).filter((event) => event.type === ERROR_EVENT_TYPE && event.payload.taskId === task.id);
    expect(reported).toMatchObject({ payload: { kind: 'reported', message: 'Activity task failed → restic stopped without finishing',
      detail: { reportedBy: 'user:owner' } } });
  });

  it('still answers "no task" to someone who cannot read it', async () => {
    const answer = await browser('/api/error-reports', { taskId: task.id }, 'krmax_session=outsider-browser');
    expect(answer.status).toBe(404);
    expect(await answer.json()).toEqual({ error: `no task ${task.id}` });
  });
});

// #1545 (2026-12-17): an agent of another organization reported a landing stuck
// saving its data as {title, description, severity, taskId} and was answered
// {reported: false}, which the catalog said meant "reports go nowhere". The
// route read only `message`; the task named was stuck, not failed, so it had
// no error to report either, and the text was empty. A report now does what
// its sender meant, says plainly why it cannot, and gives a receipt to follow.
describe('reporting a bug or feedback, with a receipt', () => {
  let home: string;
  let store: Store;
  let base: string;
  let close: () => Promise<void>;
  let ops: { id: string };
  let fixerTaskId: string;
  let stuck: { id: string };
  let failed: { id: string };
  let tenantData: { id: string };
  let tenantId: string;
  const sayToTask = vi.fn();
  const tokens = new TokenAuthority();
  const tokenFor: Record<string, string> = {};
  const call = (token: string, method: string, route: string, body?: unknown) =>
    fetch(`${base}${route}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const reportsOn = async (on: boolean) =>
    expect((await call(tokenFor.operator!, 'PUT', '/api/settings/error-reports', { projectId: on ? ops.id : null })).status).toBe(200);

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-error-receipts-'));
    fs.copyFileSync(new URL('../web/index.html', import.meta.url), path.join(home, 'index.html'));
    store = await Store.create(':memory:');
    configureErrorReports(store, { role: 'gateway' });
    ops = await store.createProject('tavya');
    const api = new Proxy({
      engine: undefined,
      getTaskView: async (_token: string, taskId: string) => (await store.getTask(taskId))?.lastView,
      createTask: async (_token: string, input: any) => store.createTask({ projectId: input.projectId, title: input.title,
        workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: input.prompt, ...input.params } }),
      sayToTask: (...args: unknown[]) => sayToTask(...args),
    }, { get: (target, key) => key in target ? (target as any)[key] : async () => { throw new Error(`unexpected api.${String(key)}`); } });
    const gateway = await Gateway.create({
      store, bus: new KarmaxBus(), tokens, contributions: new ContributionRegistry(), overlays: new Overlays(),
      client: {} as any, api, taskQueue: 'test', staticDir: home,
      agentInfo: { provider: 'mock', reason: 'error receipts test' }, worlds: new WorldRegistry(),
    } as any);
    const running = await gateway.listen(await findFreePortFrom(48_800));
    base = running.url;
    close = running.close;
    const tenant = await store.createOrganization({ name: 'Tenant', ownerUserId: 'owner' });
    const data = await store.createProject('data', {}, tenant.id);
    tenantData = data;
    tenantId = tenant.id;
    stuck = await store.createTask({ projectId: data.id, title: 'land the data', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'p' } });
    await store.saveView(stuck.id, { taskId: stuck.id, title: 'land the data', workflow: 'software-dev', stage: 'review', status: 'active',
      messages: [], actions: [], state: { applyingResources: true }, updatedAt: Date.now() } as any);
    failed = await store.createTask({ projectId: data.id, title: 'broke', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'p' } });
    await store.saveView(failed.id, { taskId: failed.id, title: 'broke', workflow: 'software-dev', stage: 'do', status: 'blocked',
      error: 'Activity task failed → restic stopped without finishing', messages: [], actions: [], state: {}, updatedAt: Date.now() } as any);
    tokenFor.operator = (await tokens.mintPrincipal('user:op', ['*'])).token;
    // The tenant's CEO agent, another agent of the same task, and someone else in the tenant.
    tokenFor.agent = (await tokens.mintPrincipal(`task-agent:task_ceo:do`, ORGANIZATION_GRANT_CEILING, undefined, undefined, tenant.id)).token;
    tokenFor.sameTask = (await tokens.mintPrincipal(`task-agent:task_ceo:responder`, ORGANIZATION_GRANT_CEILING, undefined, undefined, tenant.id)).token;
    tokenFor.outsider = (await tokens.mintPrincipal('user:outsider', ORGANIZATION_GRANT_CEILING, undefined, undefined,
      (await store.createOrganization({ name: 'Other', ownerUserId: 'outsider' })).id)).token;
    const saved = await call(tokenFor.operator!, 'PUT', '/api/settings/error-reports', { projectId: ops.id });
    fixerTaskId = (await saved.json() as { settings: { fixerTaskId: string } }).settings.fixerTaskId;
  }, 30_000);

  afterAll(async () => {
    await close?.();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('files what the agent meant: title and description are its message, the stuck task is linked, unknown fields are named', async () => {
    const answer = await call(tokenFor.agent!, 'POST', '/api/error-reports', { title: 'Landing restarts its data save from zero',
      description: 'Every retry starts again at the first folder.', severity: 'high', taskId: stuck.id });
    expect(answer.status).toBe(200);
    const receipt = await answer.json() as Record<string, unknown>;
    expect(receipt).toEqual({ reported: true, kind: 'bug', id: expect.stringMatching(/^rep_[0-9a-f]{16}$/),
      lookup: `/api/error-reports/${receipt.id}`, ignored: ['severity'] });
    const [event] = (await store.listProjectEvents(ops.id)).filter((e) => e.type === ERROR_EVENT_TYPE && e.payload.taskId === stuck.id);
    expect(event).toMatchObject({ source: 'tavya', payload: { kind: 'reported', name: 'Reported',
      message: 'Landing restarts its data save from zero\n\nEvery retry starts again at the first folder.',
      detail: { reportedBy: 'task-agent:task_ceo:do', inTheirWords: true } } });
  });

  it('refuses a report with nothing in it, saying what to send', async () => {
    const empty = await call(tokenFor.agent!, 'POST', '/api/error-reports', { taskId: stuck.id, severity: 'high' });
    expect(empty.status).toBe(400);
    expect((await empty.json() as { error: string }).error).toMatch(/shows no error.*`message`/);
    expect((await call(tokenFor.agent!, 'POST', '/api/error-reports', {})).status).toBe(400);
    expect((await call(tokenFor.agent!, 'POST', '/api/error-reports', { message: 'x', kind: 'praise' })).status).toBe(400);
  });

  it('keeps a task\'s own error as the report, and the sender\'s words as its note', async () => {
    const answer = await call(tokenFor.agent!, 'POST', '/api/error-reports', { taskId: failed.id, message: 'It stopped overnight.' });
    expect(answer.status).toBe(200);
    const [event] = (await store.listProjectEvents(ops.id)).filter((e) => e.type === ERROR_EVENT_TYPE && e.payload.taskId === failed.id);
    expect(event).toMatchObject({ payload: { message: 'Activity task failed → restic stopped without finishing',
      detail: { reportedBy: 'task-agent:task_ceo:do', note: 'It stopped overnight.' } } });
  });

  it('sends feedback to the same project as an event the fixer does not hear', async () => {
    const answer = await call(tokenFor.agent!, 'POST', '/api/error-reports', { kind: 'feedback', title: 'Fetch files when first opened',
      description: 'Data in parts makes every script fetch its folder first.' });
    const receipt = await answer.json() as { id: string; kind: string };
    expect(receipt).toMatchObject({ reported: true, kind: 'feedback', id: expect.stringMatching(/^rep_/) });
    const [event] = (await store.listProjectEvents(ops.id)).filter((e) => e.type === FEEDBACK_EVENT_TYPE);
    expect(event).toMatchObject({ source: 'tavya', payload: { kind: 'feedback', name: 'Feedback',
      message: 'Fetch files when first opened\n\nData in parts makes every script fetch its folder first.', detail: { reportedBy: 'task-agent:task_ceo:do' } } });
    expect(eventTypeMatches(ERROR_FIXER_TRIGGER.type!, FEEDBACK_EVENT_TYPE)).toBe(false);
    expect(await (await call(tokenFor.agent!, 'GET', `/api/error-reports/${receipt.id}`)).json()).toMatchObject({ kind: 'feedback', state: 'received' });
  });

  it('lets its sender (and its task\'s other agents) follow a report to its fix, showing only their own words', async () => {
    expect(routeCapability('GET', '/api/error-reports/rep_0123456789abcdef')).toBe('none');
    const { id } = await (await call(tokenFor.agent!, 'POST', '/api/error-reports', { taskId: failed.id })).json() as { id: string };
    const look = async (who = 'agent') => call(tokenFor[who]!, 'GET', `/api/error-reports/${id}`);
    expect(await (await look()).json()).toEqual({ id, kind: 'bug', state: 'received', at: expect.any(String),
      text: 'Activity task failed → restic stopped without finishing', where: 'stage do', taskId: failed.id });
    expect((await look('sameTask')).status).toBe(200);
    expect((await look('outsider')).status).toBe(404);
    expect((await call(tokenFor.agent!, 'GET', '/api/error-reports/rep_ffffffffffffffff')).status).toBe(404);

    // The fixer took it up, then its change went live.
    const [event] = (await store.listProjectEvents(ops.id)).filter((e) => e.type === ERROR_EVENT_TYPE && e.payload.taskId === failed.id);
    const fixer = await store.createTask({ projectId: ops.id, title: 'Fix: restic stopped (another organization\'s words)', workflow: 'software-dev',
      workflowVersion: '1.30.0', params: { prompt: 'p' } });
    const run = { seriesId: fixerTaskId, key: event!.key, projectId: ops.id, organizationId: 'org_personal', seen: 1 };
    await store.saveKeyedRun({ ...run, taskId: fixer.id, state: 'run' });
    const fixing = await (await look()).json() as Record<string, any>;
    expect(fixing).toMatchObject({ state: 'fixing', fix: { taskId: fixer.id } });
    expect(JSON.stringify(fixing)).not.toContain('another organization');
    await store.updateKeyedRun(fixerTaskId, event!.key, { liveAt: Date.parse('2026-12-18T10:00:00Z') });
    expect(await (await look()).json()).toMatchObject({ state: 'live', fix: { taskId: fixer.id, liveAt: '2026-12-18T10:00:00.000Z' } });
    await store.saveKeyedRun({ ...run, state: 'skipped', reason: 'the customer\'s own credential expired' });
    expect(await (await look()).json()).toMatchObject({ state: 'declined', reason: 'the customer\'s own credential expired' });
  });

  // tavya-error 337d04d85061eaf3 (2026-12-28): a customer's agent asked for a
  // refund in three reports. Each receipt came to say `fixed` and nothing more,
  // while the owner had decided against the refund the first time; two fixers
  // wrote "someone needs to tell the customer" and nobody could. A fixer now
  // answers the report itself, and the answer reaches the task that sent it.
  it('lets the fixer answer a report: kept on its receipt, told to the task that sent it, and its other reports found by key', async () => {
    const said: unknown[][] = [];
    sayToTask.mockImplementation(async (...args: unknown[]) => { said.push(args); });
    const sender = await store.createTask({ projectId: tenantData.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'p' } });
    const reporter = (await tokens.mintPrincipal(`task-agent:${sender.id}:do`, ORGANIZATION_GRANT_CEILING, undefined, undefined, tenantId)).token;
    const words = 'Fly usage booked while no machine of ours ran: please refund it.';
    const { id } = await (await call(reporter, 'POST', '/api/error-reports', { message: words })).json() as { id: string };
    const second = await (await call(reporter, 'POST', '/api/error-reports', { message: words })).json() as { id: string };
    // The event its fixer reads names the receipt to answer.
    const event = (await store.listProjectEvents(ops.id)).find((e) => e.type === ERROR_EVENT_TYPE && e.payload.message === words)!;
    expect(event.payload.detail).toMatchObject({ reportedBy: `task-agent:${sender.id}:do`, reportId: id });
    expect(routeCapability('GET', '/api/error-reports')).toBe('none');
    expect(routeCapability('POST', `/api/error-reports/${id}/answer`)).toBe('none');

    // Its fixer run: an agent of a task in the reports' project.
    const fixer = (await tokens.mintPrincipal('task-agent:task_fixer_run:do', ['project:read', 'task:read', 'task:conversation:message'], ops.id)).token;
    const listed = await (await call(fixer, 'GET', `/api/error-reports?key=${event.key}`)).json() as { reports: Array<Record<string, unknown>> };
    expect(listed.reports.map((report) => [report.id, report.by])).toEqual([[id, `task-agent:${sender.id}:do`], [second.id, `task-agent:${sender.id}:do`]]);
    expect((await call(fixer, 'GET', '/api/error-reports?key=nonsense')).status).toBe(400);
    // Nobody outside the reports' project lists or answers them, the sender included.
    expect((await call(reporter, 'GET', `/api/error-reports?key=${event.key}`)).status).toBe(404);
    expect((await call(reporter, 'POST', `/api/error-reports/${id}/answer`, { text: 'Refunded!' })).status).toBe(404);
    expect((await call(tokenFor.outsider!, 'POST', `/api/error-reports/${id}/answer`, { text: 'x' })).status).toBe(404);
    // A reader of the project who may not message its fixer does not speak for it.
    const reader = (await tokens.mintPrincipal('user:reader', ['project:read', 'task:read'], ops.id)).token;
    expect((await call(reader, 'POST', `/api/error-reports/${id}/answer`, { text: 'x' })).status).toBe(403);
    expect((await call(fixer, 'POST', `/api/error-reports/${id}/answer`, { text: '  ' })).status).toBe(400);
    expect(said).toEqual([]);

    const text = 'It was real machine time: a world our bug left running (fixed, live 26 Dec). The owner decided on 26 Dec not to credit it.';
    const answered = await call(fixer, 'POST', `/api/error-reports/${id}/answer`, { text });
    expect(answered.status).toBe(200);
    expect(await answered.json()).toMatchObject({ answered: true, told: sender.id, status: { id, answers: [{ text, at: expect.any(String) }] } });
    // Told to the sending task at once, as tavya, naming the report in the sender's own words.
    expect(said).toHaveLength(1);
    const [taskId, notice, label, by] = said[0] as [string, string, string, string];
    expect([taskId, label, by]).toEqual([sender.id, 'tavya', 'system:error-reports']);
    expect(notice).toContain(`answer to your report ${id}`);
    expect(notice).toContain(`> ${words}`);
    expect(notice).toContain(text);
    // And on its lookup, without who wrote it.
    const look = await (await call(reporter, 'GET', `/api/error-reports/${id}`)).json() as Record<string, unknown>;
    expect(look.answers).toEqual([{ text, at: expect.any(String) }]);
    expect(JSON.stringify(look)).not.toContain('task_fixer_run');
    // The other report is answered on its own.
    expect((await (await call(reporter, 'GET', `/api/error-reports/${second.id}`)).json() as Record<string, unknown>).answers).toBeUndefined();
    sayToTask.mockReset();
  });

  it('keeps an answer to a person\'s report on its receipt, telling no task', async () => {
    sayToTask.mockReset();
    const person = (await tokens.mintPrincipal('user:owner', ORGANIZATION_GRANT_CEILING, undefined, undefined, tenantId)).token;
    const { id } = await (await call(person, 'POST', '/api/error-reports', { message: 'The bill doubled overnight.' })).json() as { id: string };
    const fixer = (await tokens.mintPrincipal('task-agent:task_fixer_run:do', ['project:read', 'task:read', 'task:conversation:message'], ops.id)).token;
    expect(await (await call(fixer, 'POST', `/api/error-reports/${id}/answer`, { text: 'A pack renewed; nothing was charged twice.' })).json())
      .toMatchObject({ answered: true, status: { answers: [{ text: 'A pack renewed; nothing was charged twice.' }] } });
    expect(sayToTask).not.toHaveBeenCalled();
  });

  it('says reports are off with 409 instead of an answer that reads as accepted', async () => {
    await reportsOn(false);
    const off = await call(tokenFor.agent!, 'POST', '/api/error-reports', { message: 'HTTP 502' });
    expect(off.status).toBe(409);
    expect(await off.json()).toMatchObject({ code: 'feature_off', error: expect.stringMatching(/sends error reports nowhere/) });
    await reportsOn(true);
  });

  it('is described for agents: both kinds, the aliases and the receipt', () => {
    const entry = (Object.values(PLATFORM_API_CATALOG).flat() as unknown[]).find((line): line is string => typeof line === 'string' && line.startsWith('POST /api/error-reports'))!;
    for (const word of ['feedback', 'title', 'description', 'receipt', 'lookup']) expect(entry).toContain(word);
    const lines = (Object.values(PLATFORM_API_CATALOG).flat() as unknown[]).filter((line): line is string => typeof line === 'string');
    expect(lines.find((line) => line.startsWith('GET /api/error-reports/:id '))).toContain('answers?');
    expect(lines.some((line) => line.startsWith('GET /api/error-reports?key='))).toBe(true);
    expect(lines.some((line) => line.startsWith('POST /api/error-reports/:id/answer {text}'))).toBe(true);
  });
});

describe('clientWentAway', () => {
  const gone = { socket: { destroyed: true } } as unknown as http.IncomingMessage;
  const here = { socket: { destroyed: false } } as unknown as http.IncomingMessage;
  const reset = Object.assign(new Error('aborted'), { code: 'ECONNRESET' });
  it('is a dropped connection failing the request, never the same code while the client still waits', () => {
    expect(clientWentAway(reset, gone)).toBe(true);
    expect(clientWentAway(Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }), gone)).toBe(true);
    // An upstream tavya called reset its connection: the client is still there to be told.
    expect(clientWentAway(reset, here)).toBe(false);
    // A bug that happens to run after the client left is still a bug.
    expect(clientWentAway(new TypeError("Cannot read properties of undefined (reading 'id')"), gone)).toBe(false);
    expect(clientWentAway(reset, undefined)).toBe(false);
  });
});

// #1545: the agent that could not report had only describe_platform's catalog
// line to go on, and guessed the body. Every agent is told how, in one line.
describe('what agents are told about reporting to tavya', () => {
  it('names the route, both kinds and the receipt, with and without a computer', async () => {
    const { assemblePrompt } = await import('../src/agent/prompt.js');
    const task = { taskId: 'task_7', projectId: 'proj_1', title: 'T', prompt: 'P', project: {} } as any;
    for (const kind of ['memory', 'none']) {
      const prompt = assemblePrompt({ profile: { id: 'p', provider: 'mock' } as any, role: 'do', task,
        world: { kind, root: '/w', branch: 'b', base: 'main' } as any });
      expect(prompt).toContain('To report a bug in tavya itself, or feedback');
      expect(prompt).toContain('platform_request(POST, "/api/error-reports"');
      expect(prompt).toMatch(/"kind": "bug" \| "feedback"/);
      expect(prompt).toContain('receipt: GET its `lookup`');
    }
  });
});

// tavya-error 337d04d85061eaf3: the answer must reach the agent that reported,
// through the real message queue: at once while its task works, as tavya's
// words; never continuing a task that has finished.
describe('an answer reaching the task that reported', () => {
  it('is delivered to a working task as tavya\'s notice, and continues no finished task', async () => {
    const { KarmaxApi } = await import('../src/platform/api.js');
    const { reportAnswerNotice } = await import('../src/platform/error-reports.js');
    const store = await Store.create(':memory:');
    const tenant = await store.createOrganization({ name: 'Tenant', ownerUserId: 'owner' });
    const project = await store.createProject('secy', {}, tenant.id);
    const signals: Array<{ id: string; name: string; args: unknown[] }> = [];
    const api = new KarmaxApi({ store, taskQueue: 'test', tokens: new TokenAuthority(store),
      client: { workflow: { getHandle: (id: string) => ({ signal: async (name: string, ...args: unknown[]) => { signals.push({ id, name, args }); },
        query: async () => undefined, describe: async () => ({ status: { name: 'RUNNING' } }) }) } } as any } as any);
    const task = async (status: string) => {
      const made = await store.createTask({ projectId: project.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'p' } });
      await store.saveView(made.id, { taskId: made.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.30.0', stage: status === 'done' ? 'done' : 'do',
        status, messages: [], state: {}, updatedAt: Date.now(),
        // What the console offers: a working task takes a follow-up; a finished one offers to carry its work on.
        actions: [status === 'done' ? { name: 'followUp', kind: 'signal', label: 'Continue', enabled: true }
          : { name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }] } as any);
      return made;
    };
    const notice = reportAnswerNotice({ id: 'rep_0123456789abcdef', text: 'Please refund the Fly charges.' }, 'No credit: the owner decided so on 26 Dec.');
    const working = await task('active');
    await api.sayToTask(working.id, notice, 'tavya', 'system:error-reports');
    const delivered = signals.filter((signal) => signal.id === working.id);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.args[0]).toMatchObject({ role: 'user', authorLabel: 'tavya', text: notice });
    const finished = await task('done');
    await api.sayToTask(finished.id, notice, 'tavya', 'system:error-reports');
    expect(signals.filter((signal) => signal.id === finished.id)).toEqual([]);
    expect((await store.listTasks(project.id)).map((one) => one.id).sort()).toEqual([working.id, finished.id].sort()); // no continuation made
    store.close();
  });
});
