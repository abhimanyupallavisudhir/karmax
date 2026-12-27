import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { WorldRegistry } from '../src/world/registry.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { lendingVerdict, personAutoApproves, setOrganizationAutoApprove, setPersonAutoApprove } from '../src/platform/task-authorizer.js';
import { autonomyFor } from '../src/platform/autonomy/index.js';
import { keptCard } from '../src/platform/autonomy/cards.js';
import { PRESETS_ORDER, tableOf, type Preset } from '../src/domain/autonomy.js';
import type { TaskView } from '../src/domain/types.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * Lending on decide() (wiki features/autonomy § Lending): a task asking for
 * authority its person holds — a permission, an authorization, repository
 * access, a spend past its budget within their approval budget — is their
 * Lending row. Do approves it at once as them ("Approve all I hold" before),
 * never beyond what they hold, never for someone else's task (Decision 3); the
 * organization's switch still stops it.
 */
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe.each(storeBackends)('Lending ($name)', ({ open }) => {
  async function fixture() {
    const contentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-task-authorizer-'));
    dirs.push(contentDir);
    const store = await open();
    store.connectUserNames(() => [{ id: 'owner', name: 'Ada Owner' }, { id: 'maint', name: 'Max Maintainer' }, { id: 'dev', name: 'Dana Dev' }]);
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    const project = await store.createProject('Site', {}, organization.id);
    const other = await store.createProject('Ops', {}, organization.id);
    const authorization = await AuthorizationService.create(store);
    await authorization.bootstrapOrganizationOwner('system:test', 'owner', organization.id);
    for (const userId of ['maint', 'dev']) await store.setOrganizationMembership(organization.id, userId, 'member');
    for (const userId of ['maint', 'dev']) await store.setProjectMembership(project.id, { kind: 'user', userId }, 'member');
    await authorization.grant('system:test', { principalId: 'user:maint', scopeKey: projectScope(project.id), profileId: 'maintainer' });
    await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
    await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(organization.id), profileId: 'superadmin' });
    const tokens = new TokenAuthority(store);
    const client = { workflow: {
      getHandle: (id: string) => ({ executeUpdate: async () => ({}), signal: async () => undefined, terminate: async () => undefined,
        cancel: async () => undefined, describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }), result: async () => undefined,
        query: async (name: string) => {
          const view = name === 'view' ? (await store.getTask(id))?.lastView : undefined;
          if (!view) throw new Error('no live query');
          return view;
        } }),
      start: async () => ({}),
    } } as any;
    const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, contentDir, worlds: new WorldRegistry() });
    const human = async (userId: string, projectId: string | undefined = project.id) => (await tokens.mintPrincipal(`user:${userId}`,
      await authorization.capabilities(`user:${userId}`, projectId, organization.id), projectId, undefined, organization.id)).token;
    /** A task created by a person, as it is once started: a view in Do and its start record. */
    const started = async (userId: string, authorizer?: string[] | null, projectId = project.id) => {
      const task = await store.createTask({ projectId, title: `${userId}'s task`, workflow: 'software-dev', workflowVersion: '1.30.0',
        createdBy: { kind: 'user', userId }, params: { prompt: 'work' } });
      await view(task.id);
      // `null`: started before the field existed (a start record without it).
      await store.claimTaskStart(task.id, authorizer === null ? { base: 'main' } : { authorizer: authorizer ?? ['@creator'] }, 'start');
      return (await store.getTask(task.id))!;
    };
    const view = (taskId: string, status = 'active', stage = 'do') => store.saveView(taskId, { taskId, title: 'T', workflow: 'software-dev',
      stage, status, messages: [], actions: [], state: {}, updatedAt: 1 } as unknown as TaskView);
    /** The Do agent of a task, with its person's capabilities as its ceiling (a narrower `caps` when given). */
    const agent = async (taskId: string, userId: string, caps?: string[]) => {
      const held = caps ?? await authorization.capabilities(`user:${userId}`, project.id, organization.id);
      return (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: `task-agent:${taskId}:do`,
        projectId: project.id, organizationId: organization.id, ceiling: held, grantorCaps: held })).token;
    };
    const events = async (taskId: string, type: string) => (await store.eventsSince(taskId, 0)).filter((event) => event.type === type);
    const permissions = () => new PermissionRequests(store, organization.id);
    return { store, organization, project, other, authorization, tokens, api, human, started, view, agent, events, permissions };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  /** A developer-level ceiling: what a task its person attenuated to Developer holds. */
  const developerCaps = async (f: Fixture) => f.authorization.capabilities('user:dev', f.project.id, f.organization.id);

  const preset = (f: Fixture, userId: string, value: Preset) => autonomyFor(f.store).deps.tables.change({ kind: 'user', id: userId },
    (s) => ({ ...s, preset: value, cells: {} }), { by: `user:${userId}`, via: 'profile', mayLoosen: true });

  for (const value of PRESETS_ORDER) {
    it(`${value}: their own task’s permission request ${value === 'full' ? 'is approved at once as them' : 'asks'}`, async () => {
      const f = await fixture();
      await preset(f, 'maint', value);
      const task = await f.started('maint');
      const result = await f.api.requestPermission(await f.agent(task.id, 'maint', await developerCaps(f)), { capabilities: ['review:approve'], reason: 'Approve' });
      expect(result.status).toBe(value === 'full' ? 'granted' : 'needs_approval');
      const verdict = await lendingVerdict(f.store, task, 'maint', f.organization.id, { surface: 'permission', what: 'x' });
      expect(verdict.verdict).toBe(value === 'full' ? 'allow' : 'ask');
    });
  }

  it('one approval is one decide(): one row in “What agents did as you”, one count for the burst brake (routing only looks)', async () => {
    const f = await fixture();
    await preset(f, 'maint', 'full');
    const task = await f.started('maint');
    const result = await f.api.requestPermission(await f.agent(task.id, 'maint', await developerCaps(f)), { capabilities: ['review:approve'], reason: 'Approve' });
    expect(result.status).toBe('granted');
    const actions = autonomyFor(f.store).deps.actions!;
    await actions.flush();
    expect((await actions.list('maint')).actions.map((a) => [a.surface, a.row, a.what])).toEqual([['permission', 'lending', `Give task #${task.num} review:approve`]]);
  });

  it('an approval that then fails is said so in “What agents did as you” (the request waits for them)', async () => {
    const f = await fixture();
    await preset(f, 'maint', 'full');
    const task = await f.started('maint');
    (f.api as unknown as { applyPermissionDecision: () => Promise<never> }).applyPermissionDecision = async () => { throw new Error('they no longer hold it'); };
    const result = await f.api.requestPermission(await f.agent(task.id, 'maint', await developerCaps(f)), { capabilities: ['review:approve'], reason: 'Approve' });
    expect(result.status).toBe('needs_approval');
    const actions = autonomyFor(f.store).deps.actions!;
    await actions.flush();
    expect((await actions.list('maint')).actions.map((a) => [a.surface, a.row, a.what]).sort()).toEqual([
      ['permission', 'lending', `Give task #${task.num} review:approve`], ['permission', 'lending', `Not done: Give task #${task.num} review:approve`]]);
  });

  it('a task stricter than its person asks; the organization’s switch off asks; someone else’s task always asks', async () => {
    const f = await fixture();
    await preset(f, 'maint', 'full');
    await preset(f, 'owner', 'full');
    const careful = await f.started('maint');
    await f.store.patchTaskParams(careful.id, { autonomy: 'careful' });
    autonomyFor(f.store).forgetTask();
    expect((await f.api.requestPermission(await f.agent(careful.id, 'maint', await developerCaps(f)), { capabilities: ['review:approve'], reason: 'a' })).status).toBe('needs_approval');
    // Someone else's task naming a person on Full: Do never lends to it.
    const devs = await f.started('dev', ['user:owner']);
    expect((await f.api.requestPermission(await f.agent(devs.id, 'dev'), { capabilities: ['review:approve'], reason: 'b' })).status).toBe('needs_approval');
    await setOrganizationAutoApprove(f.store, f.organization.id, false, 'user:owner');
    const mine = await f.started('maint');
    expect((await f.api.requestPermission(await f.agent(mine.id, 'maint', await developerCaps(f)), { capabilities: ['review:approve'], reason: 'c' })).status).toBe('needs_approval');
  });

  it('“Approve all I hold” as an old client sets it is their Lending row (a customized cell), and reads back from it', async () => {
    const f = await fixture();
    expect(await personAutoApproves(f.store, 'maint')).toBe(false);
    await setPersonAutoApprove(f.store, 'maint', f.organization.id, true);
    const settings = await autonomyFor(f.store).deps.tables.get({ kind: 'user', id: 'maint' });
    expect(settings).toMatchObject({ preset: 'balanced', cells: { lending: 'do' } });
    expect(await personAutoApproves(f.store, 'maint')).toBe(true);
    await setPersonAutoApprove(f.store, 'maint', f.organization.id, false);
    expect(tableOf(await autonomyFor(f.store).deps.tables.get({ kind: 'user', id: 'maint' })).lending).toBe('ask');
    // Full's Lending is Do: off is a customized Ask.
    await preset(f, 'maint', 'full');
    await setPersonAutoApprove(f.store, 'maint', f.organization.id, false);
    expect((await autonomyFor(f.store).deps.tables.get({ kind: 'user', id: 'maint' })).cells).toEqual({ lending: 'ask' });
  });

  it('an asking request is one ask card: kept with it, Allow once · Deny · Always ▾ for its own person only (wiki features/autonomy § Cards)', async () => {
    const f = await fixture();
    const task = await f.started('maint');
    const result = await f.api.requestPermission(await f.agent(task.id, 'maint', await developerCaps(f)), { capabilities: ['review:approve'], reason: 'Approve the PR' });
    expect(result.status).toBe('needs_approval');
    const [request] = await f.permissions().requests({ taskId: task.id });
    expect(await keptCard(f.store, 'permission', request!.id)).toMatchObject({ row: 'lending', kind: 'lend', decider: 'person', owner: 'maint', why: 'Approve the PR',
      shortcuts: expect.arrayContaining([expect.objectContaining({ kind: 'kind' })]) });
    const item = async (userId: string) => (await f.api.listTodos(await f.human(userId), task.id)).items.find((todo) => todo.requestId === request!.id);
    const mine = await item('maint');
    expect(mine?.actions?.map((a) => a.label)).toEqual(['Allow once', 'Deny']);
    expect(mine?.actions?.[0]?.route).toMatchObject({ method: 'POST', path: `/api/permission-requests/${request!.id}/resolve?organizationId=${f.organization.id}`, body: { action: 'approve' } });
    expect(mine?.shortcuts?.[0]?.route).toMatchObject({ path: '/api/autonomy/shortcut',
      body: { request: 'permission', id: request!.id, task: task.id, organizationId: f.organization.id } });
    // Someone else who may decide it sees its own buttons, never the person's “Always ▾”.
    expect((await item('owner'))?.shortcuts).toBeUndefined();
  });

  it('never approves beyond what the person holds, whatever their table', async () => {
    const f = await fixture();
    await preset(f, 'maint', 'full');
    const task = await f.started('maint');
    const result = await f.api.requestPermission(await f.agent(task.id, 'maint', await developerCaps(f)), { capabilities: ['organization:edit'], reason: 'x' });
    expect(result.status).toBe('needs_approval');
    expect((await new PermissionRequests(f.store, f.organization.id).requests({ taskId: task.id }))[0]).toMatchObject({ status: 'pending' });
  });
});
