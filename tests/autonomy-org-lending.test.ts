import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { WorldRegistry } from '../src/world/registry.js';
import { JUDGE_TEMPLATE_ID } from '../src/domain/judge.js';
import { autonomyFor } from '../src/platform/autonomy/index.js';
import { organizationAllowsAutoApprove, setOrganizationAutoApprove, setPersonAutoApprove } from '../src/platform/task-authorizer.js';
import { autoApproveOrganizationKey } from '../src/domain/task-authorizer.js';
import { tableOf, type AutonomySettings, type Cell } from '../src/domain/autonomy.js';

/**
 * Lending on the organization's side (phase 4, wiki features/autonomy § Lending): what a task asks that no person
 * lends. The organization's (and its project's) Lending row has three meanings — Ask: members' “Approve all I hold”
 * does not apply and people decide, never the judge; Authorizer: the judge decides (else people), members' own
 * Lending Do still lends what they hold (as before phase 4); Do: an owner's, interactively — approved at once as that
 * owner, within what they hold, while they are an owner. The old switch (kv auto-approve:organization:<org>) is the row.
 */
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

async function fixture() {
  const contentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-org-lending-'));
  dirs.push(contentDir);
  const store = await Store.create(':memory:');
  await store.claimPersonalOrganization('owner');
  for (const userId of ['dev', 'admin']) await store.setOrganizationMembership('org_personal', userId, userId === 'admin' ? 'admin' : 'member');
  const project = await store.createProject('Shop');
  for (const userId of ['dev', 'admin']) await store.setProjectMembership(project.id, { kind: 'user', userId }, 'member');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
  await authorization.grant('system:test', { principalId: 'user:admin', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
  const tokens = new TokenAuthority(store);
  const tokenFor = async (userId: string, projectId: string | null = project.id) => (await tokens.mintPrincipal(
    `user:${userId}`, await authorization.capabilities(`user:${userId}`, projectId ?? undefined, 'org_personal'),
    projectId ?? undefined, undefined, 'org_personal')).token;
  const client = { workflow: {
    getHandle: (id: string) => ({ executeUpdate: async () => ({}), signal: async () => undefined, terminate: async () => undefined,
      cancel: async () => undefined, describe: async () => ({ status: { name: 'TERMINATED' } }), result: async () => undefined,
      query: async () => (await store.getTask(id))?.lastView ?? [] }),
    start: async () => ({}),
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, contentDir, worlds: new WorldRegistry() });
  const owner = await tokenFor('owner', null);
  /** A task of `userId`'s at work, and its Do agent's token (their capabilities as its ceiling). */
  const task = async (userId: string, params: Record<string, unknown> = {}, ceiling?: string[]) => {
    const created = await api.createTask(await tokenFor(userId), { projectId: project.id, prompt: 'Merge the release', draft: true, params });
    await store.saveView(created.id, { taskId: created.id, title: created.title, workflow: created.workflow, stage: 'do', status: 'active',
      messages: [], actions: [], state: {} } as any);
    const caps = ceiling ?? await authorization.capabilities(`user:${userId}`, project.id, 'org_personal');
    const token = (await tokens.mint({ taskId: created.id, profileId: 'do', role: 'do', principal: `task-agent:${created.id}:do`, projectId: project.id,
      organizationId: 'org_personal', ceiling: caps, grantorCaps: caps })).token;
    return { task: created, token };
  };
  /** A developer's agent asks for what only a maintainer holds: who is asked, or granted. */
  const ask = async (userId = 'dev', params: Record<string, unknown> = {}, audience?: string[]) => {
    const { token } = await task(userId, params);
    return api.requestPermission(token, { capabilities: ['review:approve'], reason: 'Approve my release', ...(audience ? { audience } : {}) });
  };
  const tables = () => autonomyFor(store).deps.tables;
  const forget = () => { tables().forget(); autonomyFor(store).forgetTask(); autonomyFor(store).forgetJudge(); };
  const lending = async (scope: { kind: 'organization' | 'project'; id: string }, cell: Cell, by = 'user:owner', opts: { ownerDo?: boolean } = {}) => {
    await tables().change(scope, (settings: AutonomySettings) => ({ ...settings, cells: { ...settings.cells, lending: cell } }),
      { by, via: 'settings', mayLoosen: true, ...opts });
    forget();
  };
  const org = { kind: 'organization' as const, id: 'org_personal' };
  return { store, project, authorization, tokens, tokenFor, api, owner, task, ask, tables, forget, lending, org };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const installJudge = async (f: Fixture) => { const judge = await f.api.runStoreTask(f.owner, f.project.id, JUDGE_TEMPLATE_ID); f.forget(); return judge; };

describe('the organization’s Lending row', () => {
  it('Authorizer (Full, the default): the judge decides what no person lends, as before', async () => {
    const f = await fixture();
    expect(tableOf(await f.tables().get(f.org)).lending).toBe('authorizer');
    const judge = await installJudge(f);
    expect((await f.ask()).audience).toEqual([`avatar:${judge.id}`]);
  });

  it('Ask on the organization or the project: people decide, never the judge; naming it is refused', async () => {
    const f = await fixture();
    const judge = await installJudge(f);
    await f.lending(f.org, 'ask');
    const asked = await f.ask();
    expect(asked.status).toBe('needs_approval');
    expect(asked.audience).not.toContain(`avatar:${judge.id}`);
    expect(asked.audience?.length).toBeGreaterThan(0);
    await expect(f.ask('dev', {}, [`avatar:${judge.id}`])).rejects.toThrow(/leaves this to people \(Lending: Ask\)/);
    // The project's table alone (its organization's says Authorizer) holds it back too: a project is never looser.
    await f.lending(f.org, 'authorizer');
    expect((await f.ask()).audience).toEqual([`avatar:${judge.id}`]);
    await f.lending({ kind: 'project', id: f.project.id }, 'ask');
    expect((await f.ask()).audience).not.toContain(`avatar:${judge.id}`);
  });

  it('a task whose own Autonomy field asks on Lending goes to people, not the judge; Same as mine adds nothing', async () => {
    const f = await fixture();
    const judge = await installJudge(f);
    expect((await f.ask('dev', { autonomy: 'careful' })).audience).not.toContain(`avatar:${judge.id}`);
    expect((await f.ask('dev', { autonomy: 'same' })).audience).toEqual([`avatar:${judge.id}`]);
  });

  it('an authorization request for a held task: Ask skips the judge too', async () => {
    const f = await fixture();
    const judge = await installJudge(f);
    const hold = async () => (await f.api.createTask(await f.tokenFor('dev'), { projectId: f.project.id, prompt: 'Tune the settings', holdForAuthorization: true,
      authorization: { level: 'maintainer', scope: 'projects', projectIds: [f.project.id] } })).authorizationRequest?.audience;
    expect(await hold()).toEqual([`avatar:${judge.id}`]);
    await f.lending(f.org, 'ask');
    const audience = await hold();
    expect(audience).not.toContain(`avatar:${judge.id}`);
    expect(audience?.length).toBeGreaterThan(0);
  });

  it('Ask turns members’ own Lending Do off here; Authorizer leaves it on', async () => {
    const f = await fixture();
    await setPersonAutoApprove(f.store, 'admin', 'org_personal', true);
    f.forget();
    // The admin's own task, attenuated to a developer's authority, asks for what the admin holds: their Lending Do lends it.
    const developer = await f.authorization.capabilities('user:dev', f.project.id, 'org_personal');
    const mine = async () => { const { token } = await f.task('admin', {}, developer); return f.api.requestPermission(token, { capabilities: ['review:approve'], reason: 'Approve' }); };
    expect((await mine()).status).toBe('granted');
    await f.lending(f.org, 'ask');
    expect(await organizationAllowsAutoApprove(f.store, 'org_personal')).toBe(false);
    expect((await mine()).status).toBe('needs_approval');
    await f.lending(f.org, 'authorizer');
    expect((await mine()).status).toBe('granted');
    // The project's Ask holds it back in that project only.
    await f.lending({ kind: 'project', id: f.project.id }, 'ask');
    expect(await organizationAllowsAutoApprove(f.store, 'org_personal', f.project.id)).toBe(false);
    expect(await organizationAllowsAutoApprove(f.store, 'org_personal')).toBe(true);
    expect((await mine()).status).toBe('needs_approval');
  });

  it('Do (an owner’s, interactively): approved at once as that owner, within what they hold; not once they are no owner', async () => {
    const f = await fixture();
    const judge = await installJudge(f);
    // Neither an admin nor an agent may set it; the owner, interactively, may.
    await expect(f.lending(f.org, 'do', 'user:admin')).rejects.toThrow();
    await f.lending(f.org, 'do', 'user:owner', { ownerDo: true });
    expect(await f.tables().get(f.org)).toMatchObject({ backedBy: { lending: 'owner' }, cells: { lending: 'do' } });
    const granted = await f.ask();
    expect(granted).toMatchObject({ status: 'granted', approvedAutomatically: true });
    // Never beyond what the owner holds: what nobody holds still asks.
    const { token } = await f.task('dev');
    expect((await f.api.requestPermission(token, { capabilities: ['installation:admin'], reason: 'x' }).catch((error) => ({ status: 'refused', error })))
      .status).not.toBe('granted');
    // The owner is an owner no more: nothing backs the Do, and the judge decides again.
    await f.store.setOrganizationMembership('org_personal', 'admin', 'owner');
    await f.store.setOrganizationMembership('org_personal', 'owner', 'admin');
    f.forget();
    expect((await f.ask()).audience).toEqual([`avatar:${judge.id}`]);
  });

  it('each Do keeps its own backer: a second owner’s Security Do leaves Lending backed by the first (review #1460)', async () => {
    const f = await fixture();
    await installJudge(f);
    await f.store.setOrganizationMembership('org_personal', 'admin', 'owner');
    await f.lending(f.org, 'do', 'user:owner', { ownerDo: true });
    await f.tables().change(f.org, (s: AutonomySettings) => ({ ...s, cells: { ...s.cells, security: 'do' } }), { by: 'user:admin', via: 'settings', mayLoosen: true, ownerDo: true });
    f.forget();
    expect(await f.tables().get(f.org)).toMatchObject({ backedBy: { lending: 'owner', security: 'admin' } });
    expect(await f.ask()).toMatchObject({ status: 'granted', approvedAutomatically: true });
    // The second owner is no owner now: Lending still stands on the first.
    await f.store.setOrganizationMembership('org_personal', 'admin', 'member');
    f.forget();
    expect(await f.ask()).toMatchObject({ status: 'granted', approvedAutomatically: true });
    // Lending's Do gone: its backer with it; Security's stays.
    await f.lending(f.org, 'authorizer');
    expect((await f.tables().get(f.org)).backedBy).toEqual({ security: 'admin' });
  });

  it('the old switch is the row: off = Ask (an agent may), on = the preset’s, never Do; on again only by a person; the kv follows', async () => {
    const f = await fixture();
    await setOrganizationAutoApprove(f.store, 'org_personal', false, 'task:t1', { mayLoosen: false });
    f.forget();
    expect(await f.tables().get(f.org)).toMatchObject({ preset: 'full', cells: { lending: 'ask' }, updatedBy: 'task:t1' });
    expect(await f.store.kvGet(autoApproveOrganizationKey('org_personal'))).toBe('disabled');
    await expect(setOrganizationAutoApprove(f.store, 'org_personal', true, 'task:t1', { mayLoosen: false })).rejects.toThrow();
    await setOrganizationAutoApprove(f.store, 'org_personal', true, 'user:owner');
    f.forget();
    const after = await f.tables().get(f.org);
    expect(tableOf(after).lending).toBe('authorizer');
    expect(after.cells.lending).toBeUndefined();
    expect(await f.store.kvGet(autoApproveOrganizationKey('org_personal'))).toBeUndefined();
    // History has both, each with who did it.
    const history = await f.store.autonomyChanges('organization', 'org_personal');
    expect(history.map((change) => change.by)).toEqual(expect.arrayContaining(['task:t1', 'user:owner']));
  });

  it('before its table is stored, an organization whose switch is off is Lending Ask (never wider than before)', async () => {
    const f = await fixture();
    await f.store.kvSet(autoApproveOrganizationKey('org_personal'), 'disabled');
    f.forget();
    expect(tableOf(await f.tables().get(f.org)).lending).toBe('ask');
    expect(await organizationAllowsAutoApprove(f.store, 'org_personal')).toBe(false);
  });
});
