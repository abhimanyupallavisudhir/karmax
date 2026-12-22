import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Store } from '../src/store/db.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { DELEGATION_NO_EXPIRY, HumanDelegationWithdrawn, TokenAuthority, connectLiveAuthority } from '../src/platform/tokens.js';
import { personGrantNow } from '../src/platform/task-authority.js';
import { allows } from '../src/platform/capabilities.js';
import { EventRunRefused } from '../src/domain/project-events.js';
import type { TaskRecord, TaskView } from '../src/domain/types.js';
import { isDelegationWithdrawal } from '../src/domain/escalation.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * A task's permission to act for the person who authorized it (its human
 * delegation) is as strong as that person's live authority, and no stronger or
 * weaker (SPEC §8.2; wiki incidents/lessons #1078/#1080, 8209137dc12067d1):
 * - it never lapses by the clock, and one that lapsed only by the old 30-day
 *   clock is re-made from its task's recorded grant, with nobody acting;
 * - each mint and use checks the person still has access where the task acts,
 *   and acts with no more than they can do now;
 * - it is revoked when they are removed, deprovisioned or close their account,
 *   or when they (or someone who may) stop it by hand — and then stays so.
 */
describe.each(storeBackends)('a task\'s human delegation ($name)', ({ open }) => {
  let store: Store;
  let tokens: TokenAuthority;
  let authorization: AuthorizationService;
  let api: KarmaxApi;
  let organizationId: string;
  let projectId: string;
  let signals: Array<{ taskId: string; name: string }>;

  beforeEach(async () => {
    store = await open();
    tokens = new TokenAuthority(store);
    authorization = await AuthorizationService.create(store);
    connectLiveAuthority(tokens, authorization);
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'alice' });
    organizationId = organization.id;
    projectId = (await store.createProject('Site', {}, organizationId)).id;
    await store.setProjectMembership(projectId, { kind: 'user', userId: 'alice' }, 'owner');
    await store.setOrganizationMembership(organizationId, 'bob', 'member');
    await store.setProjectMembership(projectId, { kind: 'user', userId: 'bob' }, 'admin');
    signals = [];
    const client = { workflow: {
      getHandle: (id: string) => ({
        describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }),
        query: async () => (await store.getTask(id))?.lastView,
        signal: async (name: string) => { signals.push({ taskId: id, name }); },
        executeUpdate: async () => undefined,
      }),
      start: async () => ({}),
    } } as any;
    api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization });
  });
  afterEach(() => { vi.useRealTimers(); });

  const task = (title: string, params: Record<string, unknown> = {}) => store.createTask({ projectId, title,
    workflow: 'software-dev', workflowVersion: '1.30.0', createdBy: { kind: 'user', userId: 'alice' }, params: { prompt: title, ...params } });
  const person = async (userId: string, caps = ['task:read', 'task:create', 'task:signal']) =>
    (await tokens.mintPrincipal(`user:${userId}`, caps, projectId, 60_000, organizationId)).token;
  const turn = (taskId: string, delegationId: string, userId = 'alice') => tokens.mint({ taskId, profileId: 'do', role: 'do',
    principal: `user:${userId}`, projectId, organizationId, ceiling: ['task:read'], grantorCaps: ['task:read'], delegationId });
  const delegationOf = async (taskId: string) =>
    ((await store.getTask(taskId))!.params._authorization as { delegationId: string }).delegationId;
  /** As tasks record a person's grant when they authorize it. */
  const authorized = async (record: TaskRecord, userId = 'alice', extra: Record<string, unknown> = {}) => {
    const delegation = (await tokens.delegateHuman(await person(userId), { taskId: record.id, projectId, organizationId,
      externalIdentities: { githubAccountId: '42' } }))!;
    await store.updateTaskParams(record.id, { ...record.params, _githubAccountId: '42', ...extra, _authorization: { level: 'developer',
      scope: 'projects', projectIds: [projectId], organizationId, principal: `user:${userId}`, capabilities: ['task:read'], delegationId: delegation.id } });
    return delegation;
  };
  const blocked = (taskId: string, error: string) => store.saveView(taskId, { taskId, title: 'Run', workflow: 'software-dev', stage: 'do',
    status: 'blocked', error, messages: [], actions: [{ kind: 'signal', name: 'retry', label: 'Retry' }], state: { turnsSeen: 0 }, updatedAt: 1 } as unknown as TaskView);
  /** What the retention sweep did to every delegation that reached its 30 days before 2026-11-17 12:39. */
  const purge = (delegationId: string) => store.db.prepare('DELETE FROM human_delegations WHERE id=?').run(delegationId);

  // #1080 (2026-11-28): the armed series "Repair GitHub workflow {{workflow}}" (#676)
  // held dlg_7ae1b2ba…, issued with it on 2026-10-17 for 30 days and deleted by the
  // sweep once it expired. Every github.workflow.failed made a run that named it,
  // came up, and stopped before its first turn: "…has lapsed. It is renewed when
  // that person presses Retry…".
  it('lets an event run of a series whose delegation lapsed by the old clock act for its person (#1080)', async () => {
    const series = await task('Repair GitHub workflow {{workflow}}', { repeatable: true, triggerState: 'armed' });
    const lapsed = await authorized(series);
    await purge(lapsed.id);

    const dispatcher = (await tokens.mintPrincipal('system:triggers', ['*'])).token;
    const { startedTaskId: run } = await api.fireTriggeredTask(dispatcher, series.id, 'clone');

    const minted = await turn(run, await delegationOf(run));
    expect(minted.record.humanSubject).toMatchObject({ userId: 'alice', externalIdentities: { githubAccountId: '42' } });
    // The series' own was re-made, keeping its person, scope and GitHub account; said so.
    expect(await delegationOf(series.id)).not.toBe(lapsed.id);
    expect((await turn(series.id, await delegationOf(series.id))).record.humanSubject?.userId).toBe('alice');
    expect((await store.eventsSince(series.id, 0)).map((event) => event.type)).toContain('delegation.restored');
  });

  // #1078 and #1080 as production holds them: blocked on the person, naming the series' purged delegation.
  it('resumes a task that stopped on a delegation that lapsed by the old clock, with nobody acting (#1078)', async () => {
    const series = await task('Repair GitHub workflow {{workflow}}', { repeatable: true, triggerState: 'armed' });
    const lapsed = await authorized(series);
    const stranded = await task('Repair GitHub workflow CI', { runOf: series.id, _githubAccountId: '42',
      _authorization: (await store.getTask(series.id))!.params._authorization });
    await purge(lapsed.id);
    await blocked(stranded.id, 'Activity task failed → This task\'s permission to act for the person who authorized it has lapsed. '
      + 'It is renewed when that person presses Retry or sends the task a message.');
    // An expired tombstone (the sweep from 2026-11-17 kept how it lapsed) is restored the same way.
    const waiting = await task('Waiting since October');
    const expired = await authorized(waiting);
    await store.db.prepare('UPDATE human_delegations SET json=?, expiresAt=? WHERE id=?').run('{}', Date.parse('2026-11-01'), expired.id);

    // Stopped on the lapse over a week ago: its event is stale, so it is restored but left for its person's Retry.
    const stale = await task('Repair GitHub workflow Deploy', { runOf: series.id, _githubAccountId: '42',
      _authorization: (await store.getTask(series.id))!.params._authorization });
    await blocked(stale.id, 'Activity task failed → This task\'s permission to act for the person who authorized it has lapsed. '
      + 'It is renewed when that person presses Retry or sends the task a message.');
    await store.db.prepare('UPDATE tasks SET statusChangedAt=? WHERE id=?').run(Date.now() - 8 * 24 * 3600_000, stale.id);

    const repaired = await api.repairLapsedDelegations();

    expect(repaired.restored.sort()).toEqual([series.id, stranded.id, stale.id, waiting.id].sort());
    expect(repaired.retried).toEqual([stranded.id]);
    expect(repaired.held).toEqual([stale.id]);
    expect(signals).toEqual([{ taskId: stranded.id, name: 'retry' }]);
    for (const id of [stranded.id, stale.id, waiting.id]) expect((await turn(id, await delegationOf(id))).record.humanSubject?.userId).toBe('alice');
    // Idempotent: nothing more to do at the next boot.
    expect(await api.repairLapsedDelegations()).toEqual({ restored: [], retried: [], held: [] });
  });

  it('never re-makes one that was withdrawn, whose person lost access, or whose grant was not recorded', async () => {
    const stopped = await task('Stopped by hand');
    const stoppedDelegation = await authorized(stopped);
    await api.revokeTaskDelegation(await person('alice'), stopped.id);
    await store.purgeHumanDelegations();
    const removed = await task('Bob\'s');
    const bobs = await authorized(removed, 'bob');
    await purge(bobs.id);
    await store.removeProjectMembership(projectId, { kind: 'user', userId: 'bob' });
    await store.removeOrganizationMembership(organizationId, 'bob');
    const unrecorded = await task('Grant never recorded');
    const bare = await authorized(unrecorded);
    await store.updateTaskParams(unrecorded.id, { ...(await store.getTask(unrecorded.id))!.params, _authorization: { principal: 'user:alice', delegationId: bare.id } });
    await purge(bare.id);

    expect((await api.repairLapsedDelegations()).restored).toEqual([]);
    const failure = async (taskId: string, userId = 'alice') => (await turn(taskId, await delegationOf(taskId), userId).catch((error: unknown) => error)) as HumanDelegationWithdrawn;
    expect((await failure(stopped.id)).reason).toBe('revoked');
    expect(await delegationOf(stopped.id)).toBe(stoppedDelegation.id);
    expect((await failure(removed.id, 'bob')).reason).toBe('unrecorded');
    expect((await failure(unrecorded.id)).reason).toBe('unrecorded');
    // A withdrawal is a person's doing, not reported as tavya's error; a grant gone missing is.
    expect(isDelegationWithdrawal((await failure(stopped.id)).message)).toBe(true);
    expect(isDelegationWithdrawal((await failure(unrecorded.id)).message)).toBe(false);
  });

  it('checks on every mint and use that its person still has access where the task acts', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const bobs = await task('Bob\'s');
    const delegation = await authorized(bobs, 'bob');
    const live = await turn(bobs.id, delegation.id, 'bob');
    expect(live.record.humanSubject?.userId).toBe('bob');

    // Removed without anything revoking his delegations (no deprovisioning):
    // the live check alone refuses them — before this, a token was still
    // minted with his human subject and GitHub account, only with no capabilities.
    await store.removeProjectMembership(projectId, { kind: 'user', userId: 'bob' });
    await store.removeOrganizationMembership(organizationId, 'bob');
    vi.setSystemTime(Date.now() + 6_000);
    const refused = await turn(bobs.id, delegation.id, 'bob').catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(HumanDelegationWithdrawn);
    expect((refused as HumanDelegationWithdrawn).reason).toBe('no-access');
    expect(isDelegationWithdrawal((refused as Error).message)).toBe(true);
    expect(await tokens.verify(live.token)).toBeUndefined();

    // Back in the project: it acts for him again (nothing revoked it).
    await store.setOrganizationMembership(organizationId, 'bob', 'member');
    await store.setProjectMembership(projectId, { kind: 'user', userId: 'bob' }, 'admin');
    vi.setSystemTime(Date.now() + 6_000);
    expect((await turn(bobs.id, delegation.id, 'bob')).record.humanSubject?.userId).toBe('bob');

    // A closed account: refused at once, whatever the check last said.
    await store.kvSet('account-closed:bob', '1');
    await expect(turn(bobs.id, delegation.id, 'bob')).rejects.toThrow(HumanDelegationWithdrawn);
  });

  it('is revoked when its person is deprovisioned from the organization, and only there', async () => {
    const elsewhere = await store.createOrganization({ name: 'Elsewhere', ownerUserId: 'bob' });
    const otherProject = (await store.createProject('Other', {}, elsewhere.id)).id;
    const here = await task('Here');
    const hereDelegation = await authorized(here, 'bob');
    const there = await store.createTask({ projectId: otherProject, title: 'There', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'bob' }, params: { prompt: 'x' } });
    const thereDelegation = (await tokens.delegateHuman((await tokens.mintPrincipal('user:bob', ['task:read'], otherProject, 60_000, elsewhere.id)).token,
      { taskId: there.id, projectId: otherProject, organizationId: elsewhere.id }))!;

    await store.deprovisionOrganizationUser(organizationId, 'bob');

    expect((await store.humanDelegationRow(hereDelegation.id))?.revokedAt).toBeDefined();
    expect((await store.humanDelegationRow(thereDelegation.id))?.revokedAt).toBeUndefined();
    // Re-invited later, his old task here does not start acting for him again.
    await store.setOrganizationMembership(organizationId, 'bob', 'member');
    await store.setProjectMembership(projectId, { kind: 'user', userId: 'bob' }, 'admin');
    await expect(turn(here.id, hereDelegation.id, 'bob')).rejects.toThrow(/was withdrawn/);
  });

  it('is revoked, and stays so, when a closed account\'s data is erased', async () => {
    const closing = await task('Closing');
    const delegation = await authorized(closing, 'bob');
    // As AccountErasure.clearAccess does.
    const { AccountErasureService } = await import('../src/privacy/account-erasure.js');
    await (AccountErasureService.prototype as any).clearAccess.call({ store }, 'bob');
    await store.kvSet('account-closed:bob', '1');
    expect((await store.humanDelegationRow(delegation.id))).toMatchObject({ revokedAt: expect.any(Number) });
    expect((await store.humanDelegationRow(delegation.id))?.record).toBeUndefined();
    expect((await api.repairLapsedDelegations()).restored).toEqual([]);
  });

  it('can be stopped by hand by its person or by someone who may edit the task, who is recorded, and a series is disarmed', async () => {
    await store.setOrganizationMembership(organizationId, 'carol', 'member');
    store.connectUserNames(() => [{ id: 'alice', name: 'Alice' }, { id: 'bob', name: 'Bob' }]);
    const series = await task('Nightly report', { repeatable: true, triggerState: 'armed', triggers: [{ kind: 'schedule', cron: '0 3 * * *' }] });
    const delegation = await authorized(series);
    // Being able to create tasks there is not enough to stop someone else's automation.
    for (const caps of [['task:read'], ['task:read', 'task:create', 'task:signal'], ['task:read', 'task:create', 'task:manage-own']]) {
      expect(await api.taskDelegationState(await person('carol', caps), series.id)).toEqual({ active: true, revocable: false });
      await expect(api.revokeTaskDelegation(await person('carol', caps), series.id)).rejects.toMatchObject({ missing: 'task:edit' });
    }
    expect((await store.humanDelegationRow(delegation.id))?.revokedAt).toBeUndefined();

    // Its person may, with nothing more than reading it.
    expect(await api.taskDelegationState(await person('alice', ['task:read']), series.id)).toEqual({ active: true, revocable: true });
    expect(await api.revokeTaskDelegation(await person('alice', ['task:read']), series.id)).toEqual({ revoked: 1, disarmed: true });
    const after = (await store.getTask(series.id))!;
    expect(after.params.draft).toBe(true);
    expect(after.params.triggerState).toBeUndefined();
    expect(after.params._authorization).toMatchObject({ principal: 'user:alice', revokedBy: { principal: 'user:alice' } });
    expect((await store.humanDelegationRow(delegation.id))?.revokedAt).toBeDefined();
    expect(await api.taskDelegationState(await person('alice', ['task:read']), series.id)).toEqual({ active: false, revocable: false });
    const [audit] = await store.auditRecentByActionPrefix('task.delegation.revoked');
    expect(audit).toMatchObject({ principalId: 'user:alice', detail: { taskId: series.id, by: 'user:alice', disarmed: true } });
    // Nothing starts from it until someone authorizes it again.
    const dispatcher = (await tokens.mintPrincipal('system:triggers', ['*'])).token;
    await expect(api.fireTriggeredTask(dispatcher, series.id, 'clone')).rejects.toThrow(EventRunRefused);

    // Someone who may edit the task (a maintainer or admin there) stops another person's, and the task says who.
    const other = await task('Alice\'s other');
    await authorized(other);
    expect(await api.taskDelegationState(await person('bob', ['task:read', 'task:edit']), other.id)).toEqual({ active: true, revocable: true });
    expect((await api.revokeTaskDelegation(await person('bob', ['task:read', 'task:edit']), other.id)).revoked).toBe(1);
    await expect(turn(other.id, await delegationOf(other.id))).rejects.toThrow(/was revoked by Bob\./);

    // A developer may on a task of their own (task:manage-own), even one someone else authorized.
    const carols = await store.createTask({ projectId, title: 'Carol\'s', workflow: 'software-dev', workflowVersion: '1.30.0',
      createdBy: { kind: 'user', userId: 'carol' }, params: { prompt: 'x' } });
    await authorized(carols);
    expect((await api.revokeTaskDelegation(await person('carol', ['task:read', 'task:create', 'task:manage-own']), carols.id)).revoked).toBe(1);
  });

  it('never lapses by the clock, and a run derived from it acts as long', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const series = await task('Series');
    const delegation = (await tokens.delegateHuman(await person('alice'), { taskId: series.id, projectId, organizationId }))!;
    expect(delegation.expiresAt).toBe(DELEGATION_NO_EXPIRY);
    vi.setSystemTime(Date.now() + 5 * 365 * 86_400_000);
    expect((await turn(series.id, delegation.id)).record.humanSubject?.userId).toBe('alice');
    const run = await task('Run');
    const derived = await tokens.deriveHumanDelegation(delegation.id, { taskId: run.id, projectId, organizationId });
    expect((await turn(run.id, derived.id)).record.humanSubject?.userId).toBe('alice');
  });

  // task_mwhwdr1i47e5d65f20, 2026-11-15: a run's delegation derived from its series'
  // must not die with the series being deleted.
  it('outlives the task it was derived from being deleted', async () => {
    const series = await task('Monthly link check', { repeatable: true });
    const run = await task('Monthly link check', { runOf: series.id });
    const seriesDelegation = (await tokens.delegateHuman(await person('alice'), { taskId: series.id, projectId, organizationId,
      externalIdentities: { githubAccountId: '42' } }))!;
    const runDelegation = await tokens.deriveHumanDelegation(seriesDelegation.id, { taskId: run.id, projectId, organizationId });
    const child = await task('Sub-task');
    const childDelegation = await tokens.deriveHumanDelegation(runDelegation.id, { taskId: child.id, projectId, organizationId });

    await store.deleteTask(series.id);
    await store.purgeHumanDelegations();

    expect((await turn(run.id, runDelegation.id)).record.humanSubject).toMatchObject({ userId: 'alice', externalIdentities: { githubAccountId: '42' } });
    expect((await turn(child.id, childDelegation.id)).record.humanSubject?.userId).toBe('alice');
    await store.deleteTask(run.id);
    await store.purgeHumanDelegations();
    expect((await turn(child.id, childDelegation.id)).record.humanSubject?.userId).toBe('alice');
    await expect(turn(run.id, runDelegation.id)).rejects.toThrow(HumanDelegationWithdrawn);
  });

  it('is still revoked with a scope it lies in', async () => {
    const series = await task('Series');
    const run = await task('Run');
    const seriesDelegation = (await tokens.delegateHuman(await person('alice'), { taskId: series.id, projectId, organizationId }))!;
    const runDelegation = await tokens.deriveHumanDelegation(seriesDelegation.id, { taskId: run.id, projectId, organizationId });
    await store.revokeHumanDelegations({ organizationId });
    await expect(turn(run.id, runDelegation.id)).rejects.toThrow();
  });

  it('is repaired by the retention sweep when its parent was already purged', async () => {
    const run = await task('Run');
    const now = Date.now();
    await store.putHumanDelegation('dlg_orphan', { id: 'dlg_orphan', taskId: run.id, humanUserId: 'alice', projectId, organizationId,
      parentDelegationId: 'dlg_purged', issuedAt: now, expiresAt: DELEGATION_NO_EXPIRY }, DELEGATION_NO_EXPIRY);
    const parent = await task('Parent');
    await store.putHumanDelegation('dlg_revoked', { id: 'dlg_revoked', taskId: parent.id, humanUserId: 'alice', projectId, organizationId,
      issuedAt: now, expiresAt: DELEGATION_NO_EXPIRY }, DELEGATION_NO_EXPIRY);
    const sibling = await task('Sibling');
    await store.putHumanDelegation('dlg_sibling', { id: 'dlg_sibling', taskId: sibling.id, humanUserId: 'alice', projectId, organizationId,
      parentDelegationId: 'dlg_revoked', issuedAt: now, expiresAt: DELEGATION_NO_EXPIRY }, DELEGATION_NO_EXPIRY);
    await store.db.prepare('UPDATE human_delegations SET revokedAt=? WHERE id=?').run(now, 'dlg_revoked');
    await expect(turn(run.id, 'dlg_orphan')).rejects.toThrow();

    await store.purgeHumanDelegations();

    expect((await turn(run.id, 'dlg_orphan')).record.humanSubject?.userId).toBe('alice');
    expect((await turn(sibling.id, 'dlg_sibling')).record.humanSubject?.userId).toBe('alice');
    // The revoked one keeps only that it was, and for which task, while that task exists.
    expect((await store.db.prepare('SELECT json FROM human_delegations WHERE id=?').get('dlg_revoked') as { json: string }).json)
      .toBe(JSON.stringify({ taskId: parent.id }));
    await store.deleteTask(parent.id);
    await store.purgeHumanDelegations();
    expect(await store.humanDelegationRow('dlg_revoked')).toBeUndefined();
  });

  it('made before delegations stopped expiring, is made to last, but not a revoked one', async () => {
    const make = async (title: string, expiresAt: number) => {
      const record = await task(title);
      const id = `dlg_${title.toLowerCase()}`;
      await store.putHumanDelegation(id, { id, taskId: record.id, humanUserId: 'alice', projectId, organizationId, issuedAt: 1, expiresAt }, expiresAt);
      return { record, id };
    };
    const lapsed = await make('Lapsed', Date.now() - 86_400_000);
    const live = await make('Live', Date.now() + 86_400_000);
    const revoked = await make('Revoked', Date.now() + 86_400_000);
    await store.revokeHumanDelegationsForTask(revoked.record.id);
    expect(await store.extendDelegationsWithoutExpiry()).toBe(2);
    expect((await turn(lapsed.record.id, lapsed.id)).record.humanSubject?.userId).toBe('alice');
    expect((await turn(live.record.id, live.id)).record.humanSubject?.userId).toBe('alice');
    await expect(turn(revoked.record.id, revoked.id)).rejects.toThrow(/was withdrawn/);
  });

  it('acts with no more than its person can do now, a grant saved without a level too', async () => {
    const selection = { level: 'maintainer', scope: 'projects' as const, projectIds: [projectId] };
    const granted = (await authorization.taskGrant('user:bob', projectId, selection)).capabilities;
    const stored = { ...selection, principal: 'user:bob', capabilities: granted };
    expect(await personGrantNow(authorization, stored, projectId)).toEqual(granted);

    await store.setProjectMembership(projectId, { kind: 'user', userId: 'bob' }, 'reviewer');
    const lowered = await personGrantNow(authorization, stored, projectId);
    expect(lowered.length).toBeLessThan(granted.length);
    expect(granted.filter((capability) => !allows(lowered, capability)).length).toBeGreaterThan(0);
    // An older grant without a level is bounded the same way (it was left as it was).
    const legacy = await personGrantNow(authorization, { principal: 'user:bob', capabilities: granted }, projectId);
    expect(legacy.length).toBeLessThan(granted.length);

    await store.removeProjectMembership(projectId, { kind: 'user', userId: 'bob' });
    await store.removeOrganizationMembership(organizationId, 'bob');
    expect(await personGrantNow(authorization, stored, projectId)).toEqual([]);
    expect(await personGrantNow(authorization, { principal: 'user:bob', capabilities: granted }, projectId)).toEqual([]);
    // An Authorizer's grant is checked against the Authorizer (avatars.ts), not here.
    expect(await personGrantNow(authorization, { ...stored, principal: 'avatar:x' }, projectId)).toEqual(granted);
  });
});
