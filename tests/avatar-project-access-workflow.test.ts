import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';
import { organizationScope } from '../src/platform/authorization.js';
import { taskAuthorityNow } from '../src/platform/task-authority.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { JUDGE_TEMPLATE_ID } from '../src/domain/judge.js';
import { newId } from '../src/util/id.js';

/**
 * Task #1307 (2026-12-07), end to end — real Temporal, activities and gateway,
 * the mock agent calling request_permission as #1269's did. #1269 (the
 * owner's, Developer in tavya) asked to work in lvpm and thesis too; the
 * organization's authorized agent (Super-administrator, organization-wide) approved;
 * the next turn failed before its agent ran: "delegation is scoped to
 * selected projects <tavya>". The approval re-made the task's authorization
 * from the authorized agent's bearer, which carries no person's delegation, so none was
 * stored; the turn then minted with the delegation the workflow started with,
 * which reached tavya alone.
 */
describe('project access an authorized agent approves for a task under way (#1269)', () => {
  let h: Harness;
  let gateway: Awaited<ReturnType<Harness['startGateway']>>;
  const previous = { floor: process.env.KARMAX_AGENT_MIN_FREE_MB, load: process.env.KARMAX_AGENT_MAX_LOAD_FACTOR };
  beforeAll(async () => {
    process.env.KARMAX_AGENT_MIN_FREE_MB = '0';
    process.env.KARMAX_AGENT_MAX_LOAD_FACTOR = '0';
    h = await bootHarness('mock', undefined, { apiAuthorization: true });
    gateway = await h.startGateway();
    process.env.KARMAX_GATEWAY_URL = gateway.internalUrl;
    await h.store.setOrganizationMembership('org_personal', 'owner', 'member');
    await h.authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
    h.store.connectUserNames(() => [{ id: 'owner', name: 'Ada Owner' }]);
  }, 60_000);
  afterAll(async () => {
    delete process.env.KARMAX_GATEWAY_URL;
    for (const [name, value] of [['KARMAX_AGENT_MIN_FREE_MB', previous.floor], ['KARMAX_AGENT_MAX_LOAD_FACTOR', previous.load]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await gateway?.close();
    await h?.stop();
  });

  const ownerToken = async (projectId?: string) => (await h.tokens.mintPrincipal('user:owner',
    await h.authorization.capabilities('user:owner', projectId, 'org_personal'), projectId, undefined, 'org_personal')).token;
  const minted = async (taskId: string) => {
    const events = (await h.store.eventsSince(taskId, 0)).filter((event) => event.type === 'token.minted');
    // (A turn's token is revoked when it ends: read the row as it was minted.)
    return Promise.all(events.map(async (event) => (await h.store.scopedTokenRowById(String(event.payload.tokenId)))?.record as
      { projectId?: string; projectIds?: string[]; humanSubject?: { userId: string }; principal: string } | undefined));
  };
  /** Wait for a turn minted after `count` earlier ones, and for it to have ended. */
  const nextTurn = async (taskId: string, count: number) => {
    await expect.poll(async () => {
      const events = await h.store.eventsSince(taskId, 0);
      const mints = events.filter((event) => event.type === 'token.minted');
      const lastMint = events.lastIndexOf(mints.at(-1)!);
      const failed = (await h.store.getTask(taskId))?.lastView?.status === 'blocked';
      return failed || (mints.length > count && events.slice(lastMint).some((event) => event.type === 'turn.result'));
    }, { timeout: 90_000, interval: 250 }).toBe(true);
    return (await minted(taskId)).slice(count);
  };

  /** tavya, lvpm and thesis; the organization's authorized agent in the CEO project; the owner's Developer task in tavya. */
  async function setUp(prompt: string | ((ids: { lvpm: string; thesis: string }) => string)) {
    const repo = await h.makeRepo(newId('tavya'));
    const tavya = await h.store.createProject(newId('tavya'), { repos: [repo], worldProvider: 'worktree', defaultBase: 'main', defaultTarget: 'main' });
    const lvpm = await h.store.createProject(newId('lvpm'));
    const thesis = await h.store.createProject(newId('thesis'));
    const { project: ceo } = await h.store.ensureOrganizationCoordinatorProject('org_personal');
    await h.store.setProjectMembership(ceo.id, { kind: 'user', userId: 'owner' }, 'owner');
    const judge = (await h.store.listTasks(ceo.id)).find((task) => task.params.judge)
      ?? await h.api.runStoreTask(await ownerToken(), tavya.id, JUDGE_TEMPLATE_ID, { scope: 'organization' });
    const task = await h.api.createTask(await ownerToken(tavya.id), { projectId: tavya.id, workflow: 'software-dev', title: 'Showcase',
      authorization: { level: 'developer', scope: 'projects', projectIds: [tavya.id] },
      params: { 'agent:do': { provider: 'mock' }, prompt: typeof prompt === 'string' ? prompt : prompt({ lvpm: lvpm.id, thesis: thesis.id }) } });
    return { tavya, lvpm, thesis, ceo, judge, task };
  }

  it('keeps the task the owner\'s and lets its next turn work in every project the authorized agent approved', async () => {
    const { tavya, lvpm, thesis, ceo, judge, task } = await setUp(({ lvpm, thesis }) => `Check the papers.\n@incomplete\n@tool request_permission ${
      JSON.stringify({ projectIds: [lvpm, thesis], reason: 'Inspect the papers for the showcase.' })}`);

    // The agent asks; the request goes to the organization's authorized agent, which is called in.
    await expect.poll(async () => (await new PermissionRequests(h.store, 'org_personal').requests({ taskId: task.id, status: 'pending' })).length,
      { timeout: 90_000, interval: 250 }).toBe(1);
    const [request] = await new PermissionRequests(h.store, 'org_personal').requests({ taskId: task.id, status: 'pending' });
    expect(request).toMatchObject({ projectIds: [lvpm.id, thesis.id], avatarRecipients: [judge.id] });
    const first = await minted(task.id);
    expect(first[0]).toMatchObject({ projectIds: [tavya.id], humanSubject: { userId: 'owner' } });

    // Its decide fork approves, with the authorized agent's authority, as its turn's token does.
    await expect.poll(async () => (await h.store.listTasks(ceo.id)).some((candidate) => candidate.params._avatarRole === 'decide'),
      { timeout: 30_000 }).toBe(true);
    const decider = (await h.store.listTasks(ceo.id)).find((candidate) => candidate.params._avatarRole === 'decide')!;
    const authority = await taskAuthorityNow(h.store, h.authorization, decider);
    const avatarToken = (await h.tokens.mint({ taskId: decider.id, profileId: 'do', role: 'do', principal: `avatar:${judge.id}`,
      organizationId: 'org_personal', ceiling: authority.capabilities, grantorCaps: authority.capabilities })).token;
    expect(await h.api.resolvePermissionRequest(avatarToken, { organizationId: 'org_personal', requestId: request!.id, action: 'approve' }))
      .toMatchObject({ status: 'granted' });
    // Approved by the authorized agent, it is still the owner's task: its grant reaches the projects the
    // authorized agent gave it, and its permission to act for the owner was widened to them.
    const stored = (await h.store.getTask(task.id))!.params._authorization as Record<string, any>;
    expect(stored).toMatchObject({ principal: 'user:owner', projectIds: [tavya.id], approvedProjectIds: [lvpm.id, thesis.id] });
    expect(stored.calledFor).toBeUndefined();
    expect(await h.store.taskPersonUserId(task.id)).toBe('owner');
    expect(await h.tokens.delegationCovers(stored.delegationId, { projectIds: [tavya.id, lvpm.id, thesis.id], organizationId: 'org_personal' }))
      .toBe(true);
    // Sign out everywhere still finds it among what acts for the owner.
    expect((await h.api.personAutomations('owner', 'everywhere')).stopping.map((row) => row.id)).toContain(task.id);

    // The next turn runs, in all three, for the owner, and does not fail before its agent runs.
    const [next] = await nextTurn(task.id, first.length);
    const view = (await h.store.getTask(task.id))!.lastView!;
    expect(view.status).not.toBe('blocked');
    expect(String(view.error ?? '')).not.toMatch(/delegation is scoped/);
    expect(next).toMatchObject({ projectIds: [tavya.id, lvpm.id, thesis.id], principal: 'user:owner', humanSubject: { userId: 'owner' } });
    await h.client.workflow.getHandle(task.id).cancel();
  }, 180_000);

  it('runs a turn whose grant outreaches its person\'s permission where both hold, asks the person once, and their approval restores it', async () => {
    const { tavya, lvpm, task } = await setUp('Start.\n@incomplete');
    const [first] = await nextTurn(task.id, 0);
    expect(first).toMatchObject({ projectIds: [tavya.id] });
    // The stored grant reaches lvpm too while the delegation it carries reaches tavya alone (as #1269's did).
    const stored = (await h.store.getTask(task.id))!.params._authorization as Record<string, unknown>;
    await h.store.patchTaskParams(task.id, { _authorization: { ...stored, projectIds: [tavya.id, lvpm.id] } });
    const signal = (text: string) => h.client.workflow.getHandle(task.id).signal('followUp', { id: newId('f'), role: 'user', ts: Date.now(), text });

    await signal('Go on.\n@incomplete');
    const [narrowed] = await nextTurn(task.id, 1);
    let view = (await h.store.getTask(task.id))!.lastView!;
    expect(view.status).not.toBe('blocked');
    expect(narrowed).toMatchObject({ projectId: tavya.id, humanSubject: { userId: 'owner' } });
    expect(narrowed!.projectIds).toBeUndefined();
    const said = await h.store.eventsOfType(task.id, 'authority.narrowed');
    expect(said).toHaveLength(1);
    expect(said[0]!.payload).toMatchObject({ projectIds: [lvpm.id], kept: [tavya.id], person: 'owner' });
    const asked = await new PermissionRequests(h.store, 'org_personal').requests({ taskId: task.id, status: 'pending' });
    expect(asked).toEqual([expect.objectContaining({ projectIds: [lvpm.id], recipients: ['owner'], requestedBy: 'system:authority' })]);

    // Another turn before they answer: the same request, said once.
    await signal('And again.\n@incomplete');
    await nextTurn(task.id, 2);
    expect(await new PermissionRequests(h.store, 'org_personal').requests({ taskId: task.id, status: 'pending' })).toHaveLength(1);
    expect(await h.store.eventsOfType(task.id, 'authority.narrowed')).toHaveLength(1);

    // The owner approves: the delegation is made again from their permission, and the next turn reaches lvpm.
    expect(await h.api.resolvePermissionRequest(await ownerToken(tavya.id), { organizationId: 'org_personal', requestId: asked[0]!.id, action: 'approve' }))
      .toMatchObject({ status: 'granted' });
    await signal('Now lvpm.\n@incomplete');
    const later = await nextTurn(task.id, 3);
    view = (await h.store.getTask(task.id))!.lastView!;
    expect(view.status).not.toBe('blocked');
    expect(later.at(-1)).toMatchObject({ projectIds: [tavya.id, lvpm.id], humanSubject: { userId: 'owner' } });
    await h.client.workflow.getHandle(task.id).cancel();
  }, 240_000);
});
