import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { KarmaxApi } from '../src/platform/api.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { CONNECTION_PREFIX } from '../src/integrations/connection-requests.js';
import { seedProfiles } from '../src/agent/profiles.js';

/**
 * xatra #20 (2026-12-24): attempt 2's agent asked to work in another project.
 * Its Status card showed the request with only Open and Reply, though the
 * owner could decide it, and Open went to attempt 1, the task's principal.
 * Through the real gateway: a permission request on a later attempt is
 * decided on its Status item (Allow / Deny, in the words every other place
 * uses), and an ask that is answered on the task page opens that attempt.
 */
it('a later attempt\'s permission ask is allowed on its Status item, and Open keeps the attempt', async () => {
  const priorHome = process.env.KARMAX_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-attempt-'));
  process.env.KARMAX_HOME = dir;
  const store = await Store.create(':memory:');
  const tokens = new TokenAuthority();
  const worlds = new WorldRegistry();
  const project = await store.createProject('Xatra');
  const other = await store.createProject('indike.org');
  await seedProfiles(store, 'mock');
  const client = { workflow: { getHandle: () => ({ query: async () => [] }), start: async () => ({}) } } as any;
  // Approving a request that adds a project widens the task's authorization (KarmaxApi.decidePermission).
  const authorization = await AuthorizationService.create(store);
  const api = new KarmaxApi({ store, tokens, worlds, client, taskQueue: 'test', contentDir: dir, authorization });
  const T = Date.now() - 3_600_000;
  const task = { projectId: project.id, title: 'Fix the India map', workflow: 'software-dev', workflowVersion: '1.27.0', params: { prompt: 'Fix it.' } };
  const first = await store.createTask(task);
  // Attempt 2 acts in Xatra only, as Developer (production's xatra #20).
  const scope = { level: 'developer', scope: 'projects' as const, projectIds: [project.id] };
  const second = await store.createTask({ ...task, intentId: first.intentId, params: { ...task.params, _authorization: scope } });
  for (const [attempt, text] of [[first, 'Attempt one.'], [second, 'Attempt two.']] as const)
    await store.saveView(attempt.id, { taskId: attempt.id, status: 'waiting', stage: 'do', actions: [], state: {},
      waitingFor: { kind: 'human', reason: 'input', detail: 'Allow it?' },
      messages: [{ id: 'm0', role: 'user', text: 'Fix it.', ts: T }, { id: 'a1', role: 'agent', text, ts: T + 60_000 }] } as any);
  expect((await store.attemptGroup(first.id))?.principalAttemptId).toBe(first.id);
  const organizationId = project.organizationId!;
  const preq = await new PermissionRequests(store, organizationId).request({ taskId: second.id, projectId: project.id, role: 'do',
    capabilities: [], projectIds: [other.id], baseAuthorization: scope,
    audience: ['@owners'], recipients: ['local'], reason: 'The live map is built in indike.org.', requestedBy: `task-agent:${second.id}:do` });
  // An ask answered on the task page (signing in): its item opens it.
  await store.kvSet(`${CONNECTION_PREFIX}conn_gmail`, JSON.stringify({ id: 'conn_gmail', taskId: second.id, organizationId, toolkit: 'gmail',
    label: 'Gmail', status: 'requested', why: 'Read the map feedback', createdAt: T + 70_000, updatedAt: T + 70_000 }));
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, bus: new KarmaxBus(),
    contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
    agentInfo: { provider: 'mock', reason: 'status attempt test' } });
  const running = await gateway.listen(await findFreePortFrom(49175));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1300, height: 900 } });
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const attemptPage = `/personal/xatra/tasks/${first.num}`;
    await page.goto(`${running.url}${attemptPage}/status?attempt=2`);
    const pane = page.locator('#status-tab');
    const item = pane.locator(`.todo-ov-item[data-todo-id="permission:${preq.id}"]`);
    // Its title is the question every other place asks (For you's row, the conversation's card: GET /api/permission-requests).
    const question = await page.evaluate(async ([taskId, org]) =>
      ((await (await fetch(`/api/permission-requests?taskId=${taskId}&organizationId=${org}`)).json()) as Array<{ ask: { question: string } }>)[0]!.ask.question,
    [second.id, organizationId] as const);
    expect(question).toMatch(/^Let #\d+'s agent work in indike\.org too \(as [Dd]eveloper\)\?$/);
    await expect.poll(() => item.locator('.todo-ov-title').innerText().catch(() => '')).toBe(question);
    await item.locator(`[data-todo-toggle="permission:${preq.id}"]`).click();
    const answers = item.locator('.todo-detail-foot [data-todo-action]');
    await expect.poll(() => answers.allInnerTexts()).toEqual(['Allow', 'Deny']);
    expect(await item.locator('a[data-todo-go]').count()).toBe(0);
    expect(await item.innerText()).toContain('The live map is built in indike.org.');
    if (process.env.KARMAX_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.KARMAX_SCREENSHOTS, 'status-permission-allow.png') });

    // The app connection is answered on the task page: its Open names attempt 2.
    const connection = pane.locator('.todo-ov-item[data-todo-id="connection:conn_gmail"]');
    await connection.locator('[data-todo-toggle="connection:conn_gmail"]').click();
    const open = connection.locator('a[data-todo-go]');
    expect(await open.getAttribute('href')).toBe(`${attemptPage}?attempt=2`);
    await open.click();
    await expect.poll(() => new URL(page.url()).pathname + new URL(page.url()).search).toBe(`${attemptPage}?attempt=2`);
    await page.locator('#ck-thread .msg', { hasText: 'Attempt two.' }).waitFor();
    expect(await page.locator('#ck-thread .msg', { hasText: 'Attempt one.' }).count()).toBe(0);

    // Allow, on the item, through the request's own route: the grant is attempt 2's.
    await page.goto(`${running.url}${attemptPage}/status?attempt=2`);
    await item.locator(`[data-todo-toggle="permission:${preq.id}"]`).click();
    const decided = page.waitForResponse((response) => response.url().includes(`/api/permission-requests/${preq.id}/resolve`));
    await item.locator('.todo-detail-foot [data-todo-action]', { hasText: 'Allow' }).click();
    const answer = await decided;
    expect(answer.ok(), await answer.text()).toBe(true);
    const stored = (await new PermissionRequests(store, organizationId).requests({ taskId: second.id }))[0]!;
    expect(stored).toMatchObject({ id: preq.id, status: 'granted', resolution: { action: 'approve' } });
    expect(new URL(page.url()).search).toBe('?attempt=2');
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await running.close();
    await store.close();
    if (priorHome === undefined) delete process.env.KARMAX_HOME;
    else process.env.KARMAX_HOME = priorHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);
