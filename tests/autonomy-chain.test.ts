import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootHarness, type Harness } from './helpers/harness.js';
import { organizationScope } from '../src/platform/authorization.js';
import { JUDGE_TEMPLATE_ID } from '../src/domain/judge.js';
import { organizationJudge, projectJudge } from '../src/platform/judge.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { AuthorizationRequests } from '../src/platform/authorization-requests.js';
import { ServiceConnections, type ConnectionBackend } from '../src/integrations/service-connections.js';
import { newId } from '../src/util/id.js';

/**
 * Autonomy without friction (task #1177): a chain of agents' tasks gets what it
 * needs with nobody asked. A CEO makes task A, A makes sub-task B, and B asks
 * for what A cannot give it — a permission, a vault credential, an app account.
 * Each is decided by an agent — the authorized agent (the Task store's "Approve agent
 * requests on your behalf"), or a task up the chain that holds it — and never
 * waits for a person. Real Temporal, activities and gateway; the mock agent
 * acts on a script (KARMAX_MOCK_SCRIPT) that answers each ask as a competent
 * agent would: A's CEO approves what it holds, the authorized agent's forks approve what
 * is routed to them.
 *
 * (a) an autonomous organization: its CEO (Super-administrator) works from the
 *     CEO project and makes A in another project, which has no authorized agent of its
 *     own — the organization's decides there.
 * (b) an ordinary project with the store's authorized agent (approves on, callable by
 *     @project) and a CEO a person started with developer authority: nobody in
 *     the chain holds what B asks for, so every request goes to the authorized agent.
 */
describe('autonomy without friction: CEO → A → B, B’s requests decided with no person (real Temporal + gateway, mock agent)', () => {
  let h: Harness;
  let gateway: Awaited<ReturnType<Harness['startGateway']>>;
  let connections: ServiceConnections;
  let scriptDir: string;
  const script = () => path.join(scriptDir, 'script.json');
  beforeAll(async () => {
    scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-autonomy-chain-'));
    process.env.KARMAX_MOCK_SCRIPT = script();
    fs.writeFileSync(script(), '[]');
    h = await bootHarness('mock', undefined, { apiAuthorization: true });
    // Composio stand-in: a sign-in URL, and the account live once signed in.
    const backend: ConnectionBackend = { catalog: async () => [{ slug: 'gmail', name: 'Gmail' }],
      authorize: async () => ({ id: newId('acct'), url: 'https://connect.composio.dev/link/test' }),
      active: async () => true, session: async () => 'session', tools: async () => [], execute: async () => ({}), disconnect: async () => {} };
    connections = new ServiceConnections(h.store, h.broker, () => backend);
    await connections.configure('test-key');
    gateway = await h.startGateway({ serviceConnections: connections });
    process.env.KARMAX_GATEWAY_URL = gateway.internalUrl;
    await h.store.setOrganizationMembership('org_personal', 'owner', 'owner');
    await h.authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
  }, 60_000);
  afterAll(async () => {
    delete process.env.KARMAX_GATEWAY_URL;
    delete process.env.KARMAX_MOCK_SCRIPT;
    await gateway?.close();
    await h?.stop();
    fs.rmSync(scriptDir, { recursive: true, force: true });
  });

  const tokenFor = async (userId: string, projectId?: string) => (await h.tokens.mintPrincipal(`user:${userId}`,
    await h.authorization.capabilities(`user:${userId}`, projectId, 'org_personal'), projectId, undefined, 'org_personal')).token;
  const project = async (name: string) => {
    const repo = await h.makeRepo(newId(name.toLowerCase()));
    return h.store.createProject(newId(name), { repos: [repo], worldProvider: 'worktree', defaultBase: 'main', defaultTarget: 'main' });
  };
  const titled = async (projectId: string, title: string) => (await h.store.listTasks(projectId)).find((task) => task.title === title);

  /** The agents' script: the CEO makes A in `shop`, A makes B, B asks for all
   * three; whoever is asked to decide approves. */
  function writeScript(shop: string, itemId: string, passOnTo?: string, also: Array<{ match: string; directives: string }> = []) {
    const tool = (name: string, args: unknown) => `@tool ${name} ${JSON.stringify(args)}`;
    fs.writeFileSync(script(), JSON.stringify([
      ...also,
      // A told its sub-task's last request came through it: it passes them all on, with its note.
      ...(passOnTo ? [{ match: 'asks people for permission to .* through you.* task_id: "([^"]+)"',
        directives: `@tool escalate {"to":["${passOnTo}"],"note":"B takes the shop's orders: it needs these.","task_id":"{{1}}"}` }] : []),
      { match: '^Run the firm', directives: tool('create_task', { project_id: shop, title: 'Task A', prompt: 'Task A: build the shop.',
        authorization: { level: 'developer', scope: 'projects', projectIds: [shop] } }) },
      // A also makes B2 with more authority than it holds, and a vault credential:
      // B2 waits for that to be approved, then reads what it holds in its own turn.
      { match: '^Task A:', directives: `${tool('create_task', { project_id: shop, title: 'Task B2', prompt: 'Task B2: tune the settings.',
        authorization: { level: 'maintainer', scope: 'projects', projectIds: [shop] },
        credential_grants: [`use-credential:item:${itemId}`] })}\n@subtask Task B :: Task B: take orders.\n@wait` },
      { match: '^Task B2:', directives: tool('my_authorization', {}) },
      { match: '^Task B:', directives: [
        tool('request_credential', { item_id: itemId, why: 'Sign in to the payment provider' }),
        tool('request_connection', { toolkit: 'gmail', why: 'Answer customers' }),
        tool('request_permission', { capabilities: ['project:settings:write'], reason: 'Set the shop’s webhook secret' }),
      ].join('\n') },
      // A task asked to grant what it holds (askTaskToGrant), or an authorized agent's fork asked to decide.
      { match: 'platform_request\\(POST, "(/api/permission-requests/[^"]+)", \\{"action": "approve"\\}\\)',
        directives: '@tool platform_request {"method":"POST","path":"{{1}}","body":{"action":"approve"}}' },
      { match: 'POST (/api/permission-requests/\\S+) and body \\{"action":"approve"\\}',
        directives: '@tool platform_request {"method":"POST","path":"{{1}}","body":{"action":"approve"}}' },
      { match: 'POST (/api/authorization-requests/\\S+) and body \\{"action":"approve"\\}',
        directives: '@tool platform_request {"method":"POST","path":"{{1}}","body":{"action":"approve"}}' },
      { match: 'POST (/api/vault/requests/\\S+) and body \\{"action":"once"\\}',
        directives: '@tool platform_request {"method":"POST","path":"{{1}}","body":{"action":"task"}}' },
      { match: 'POST (/api/connections/connect\\?projectId=\\S+) with body (\\{.*?\\})\\. If',
        directives: '@tool platform_request {"method":"POST","path":"{{1}}","body":{{2}}}' },
      // A decision reaching B: it reads what it may do now.
      { match: 'permission decision', directives: '@tool my_authorization {}' },
    ]));
  }

  /** Everything B asked for, once decided, and by whom. */
  async function decisions(shopId: string) {
    const b = await titled(shopId, 'Task B');
    if (!b) return undefined;
    const permission = (await new PermissionRequests(h.store, 'org_personal').requests({ taskId: b.id }))[0];
    const credential = (await new VaultItems(h.store, h.broker, undefined, 'org_personal').requests({ taskId: b.id }))[0];
    const connection = (await connections.all()).find((candidate) => candidate.taskId === b.id);
    const b2 = await titled(shopId, 'Task B2');
    const authorization = b2 ? (await new AuthorizationRequests(h.store, 'org_personal').requests({ taskId: b2.id }))[0] : undefined;
    return { b, permission, credential, connection, b2, authorization };
  }
  /** What a task's agent holds in its own turn: its `my_authorization` answer
   * (the token that turn was minted, not the stored authorization). */
  async function heldInTurn(taskId: string): Promise<{ capabilities: string[]; missing: string[] } | undefined> {
    const view = await h.client.workflow.getHandle(taskId).query<any>('view').catch(() => undefined);
    for (const message of view?.messages ?? []) {
      const line = String(message.text ?? '').split('\n').find((candidate) => candidate.startsWith('my_authorization: '));
      if (line) return JSON.parse(line.slice('my_authorization: '.length));
    }
    return undefined;
  }
  /** B2 runs with exactly what was approved: maintainer's reach and the vault credential. */
  async function expectB2Holds(b2Id: string, itemId: string, ...projectIds: string[]) {
    const held = await expect.poll(() => heldInTurn(b2Id), { timeout: 90_000, interval: 1_000 }).toBeDefined()
      .then(() => heldInTurn(b2Id)).catch(async (error) => { await dump(...projectIds); throw error; });
    expect(held!.capabilities).toContain(`use-credential:item:${itemId}`);
    // Maintainer: it reads the project and its tasks and sets the project's settings.
    for (const capability of ['project:read', 'task:read', 'project:settings:write']) expect(held!.missing).not.toContain(capability);
  }
  /** What every task of these projects did, for a failure's message. */
  async function dump(...projectIds: string[]) {
    for (const projectId of projectIds) for (const task of await h.store.listTasks(projectId)) {
      const view = await h.client.workflow.getHandle(task.id).query<any>('view').catch(() => task.lastView);
      const events = (await h.store.eventsSince(task.id, 0)).filter((event) => !event.type.startsWith('agent.'))
        .map((event) => (event.payload as any)?.error ? `${event.type}(${String((event.payload as any).error).slice(0, 300)})` : event.type);
      console.log(`== ${task.title} (${task.id}) ${view?.stage}/${view?.status} waiting=${JSON.stringify(view?.waitingFor ?? null)}\n`
        + `events: ${events.slice(-25).join(', ')}\n`
        + (view?.messages ?? []).slice(-12).map((m: any) => `  [${m.author ?? m.role}] ${String(m.text).slice(0, 600)}`).join('\n'));
    }
  }
  /** Every task called in to decide finished by itself: nothing to review, nobody to wait for. */
  async function decidersFinished(projectId: string, count: number) {
    const deciders = (await h.store.listTasks(projectId)).filter((task) => task.params._avatarRole === 'decide');
    expect(deciders).toHaveLength(count);
    for (const task of deciders) expect(await h.client.workflow.getHandle(task.id).result()).toMatchObject({ stage: 'done' });
  }
  const humanDecided = (by: string | undefined) => !!by && by.startsWith('user:');
  /** The authorized agent that made a decision: as its principal, or a task it called in to decide (`_avatarRole: decide`). */
  const forkedBy = async (by: string | undefined) => {
    if (by?.startsWith('avatar:')) return by.slice(7);
    const task = await h.store.getTask(by?.match(/^task-agent:([^:]+):/)?.[1] ?? '');
    return task?.params._avatarRole === 'decide' ? (task.params['agent:do'] as any)?.resumeFrom?.taskId : undefined;
  };

  it('(a) autonomous organization: the CEO grants what it holds, the organization’s authorized agent decides the credential and the app in another project', async () => {
    const { project: hq } = await h.store.ensureOrganizationCoordinatorProject('org_personal');
    await h.store.setProjectMembership(hq.id, { kind: 'user', userId: 'owner' }, 'owner');
    const owner = await tokenFor('owner', hq.id);
    const autonomy = await h.api.makeAutonomous(owner, hq.id, 'organization');
    const shop = await project('Shop');
    const vault = new VaultItems(h.store, h.broker, undefined, 'org_personal');
    // An organization's own item: only an organization-wide authority can let a task use it.
    const item = await vault.save({ type: 'note', label: 'Payment provider', domains: ['pay.example'], policy: { use: 'ask', reveal: 'never' } });
    // The CEO also starts a project that runs itself, as its role says it should.
    writeScript(shop.id, item.id, undefined, [{ match: '^Run the firm', directives:
      '@tool platform_request {"method":"POST","path":"/api/organizations/org_personal/projects","body":{"name":"Lab","autonomous":true}}' }]);

    // Its owner sets it going, as they would: the CEO runs the firm.
    await h.api.updateArmedParams(owner, autonomy.coordinatorTaskId, { prompt: 'Run the firm.' }, { keepArmed: false });
    await h.api.queueTask(owner, autonomy.coordinatorTaskId);

    await expect.poll(async () => {
      const d = await decisions(shop.id);
      return [d?.permission?.status, d?.credential?.status, d?.connection?.status, d?.authorization?.status];
    }, { timeout: 180_000, interval: 1_000 }).toEqual(['granted', 'granted', expect.stringMatching(/^(connecting|active)$/), 'granted'])
      .catch(async (error) => { await dump(hq.id, shop.id); throw error; });
    const d = (await decisions(shop.id))!;
    // Nobody: the CEO's agent granted the permission it holds; the authorized agent's forks decided the rest.
    expect(d.permission!.resolution?.by).toMatch(new RegExp(`^task-agent:${autonomy.coordinatorTaskId}:`));
    expect(await forkedBy(d.credential!.resolution?.by)).toBe(autonomy.avatarTaskId);
    expect(d.connection).toMatchObject({ ownerProjectId: shop.id });
    for (const by of [d.permission!.resolution?.by, d.credential!.resolution?.by]) expect(humanDecided(by)).toBe(false);
    // B2's authorization too: the organization's authorized agent approved it, and B2 runs with it.
    expect(await forkedBy(d.authorization!.resolution?.by)).toBe(autonomy.avatarTaskId);
    await expect.poll(async () => (await h.store.getTask(d.b2!.id))?.params._authorization, { timeout: 60_000 })
      .toMatchObject({ level: 'maintainer' });
    // …and holds it in its turn: the authorized agent is in the CEO project, B2 in Shop (#1185 ran with task:escalate only).
    await expectB2Holds(d.b2!.id, item.id, hq.id, shop.id);
    // The organization's authorized agent decided in its own (CEO) project, for tasks of another.
    await decidersFinished(hq.id, 3);
    // The project the CEO made runs itself: its authorized agent decides (active), for every task of it.
    const lab = (await h.store.listProjects()).find((candidate) => candidate.name === 'Lab')!;
    const labJudge = (await projectJudge(h.store, lab.id))!;
    expect(labJudge).toMatchObject({ active: true, duties: { approves: true } });
    // Its Responder and Reviewer are plain agents: nobody waits for a person, and nobody answers or reviews with the authorized agent's authority.
    expect(await h.store.getSettings(lab.id, '__common__')).toMatchObject({ responder: { kind: 'agent' }, confirm: { layers: [{ kind: 'agent', maxRevisions: 3 }] } });
    expect(labJudge.task.params.avatar).toMatchObject({ callableBy: ['@everyone'] });
    expect(await h.store.taskPersonUserId(labJudge.task.id)).toBe('owner');
    // B now holds it, in a turn of its own.
    await expect.poll(async () => JSON.stringify((await h.client.workflow.getHandle(d.b.id).query<any>('view')).messages),
      { timeout: 60_000 }).toMatch(/project:settings:write/);
    for (const id of [d.b.id, (await titled(shop.id, 'Task A'))!.id, autonomy.coordinatorTaskId])
      await h.client.workflow.getHandle(id).cancel().catch(() => undefined);
  }, 300_000);

  it('(b) ordinary project with the store’s authorized agent: a developer CEO’s B gets the permission, the credential and the app from the authorized agent', async () => {
    const shop = await project('Firm');
    await h.store.setProjectMembership(shop.id, { kind: 'user', userId: 'owner' }, 'owner');
    const owner = await tokenFor('owner', shop.id);
    const judge = await h.api.runStoreTask(owner, shop.id, JUDGE_TEMPLATE_ID,
      { params: { judge: { approves: true } } });
    expect(judge.params.avatar).toMatchObject({ callableBy: ['@project'] });
    const vault = new VaultItems(h.store, h.broker, undefined, 'org_personal');
    const item = await vault.save({ type: 'note', label: 'Payment provider', domains: ['pay.example'], ownerProjectId: shop.id,
      policy: { use: 'ask', reveal: 'never' } });
    writeScript(shop.id, item.id);

    // A person starts a CEO with a developer's authority: nobody below holds more.
    const ceo = await h.api.createTask(owner, { projectId: shop.id, workflow: 'software-dev', title: 'CEO', prompt: 'Run the firm.',
      authorization: { level: 'developer', scope: 'projects', projectIds: [shop.id] }, params: { coordinator: { wakeHours: 24 } } });

    await expect.poll(async () => {
      const d = await decisions(shop.id);
      return [d?.permission?.status, d?.credential?.status, d?.connection?.status, d?.authorization?.status];
    }, { timeout: 180_000, interval: 1_000 }).toEqual(['granted', 'granted', expect.stringMatching(/^(connecting|active)$/), 'granted'])
      .catch(async (error) => { await dump(shop.id); throw error; });
    const d = (await decisions(shop.id))!;
    expect(d.permission!.audience).toEqual([`avatar:${judge.id}`]);
    expect(await forkedBy(d.permission!.resolution?.by)).toBe(judge.id);
    expect(await forkedBy(d.credential!.resolution?.by)).toBe(judge.id);
    expect(d.connection).toMatchObject({ ownerProjectId: shop.id });
    expect(await forkedBy(d.authorization!.resolution?.by)).toBe(judge.id);
    await expectB2Holds(d.b2!.id, item.id, shop.id);
    await decidersFinished(shop.id, 4);
    await expect.poll(async () => JSON.stringify((await h.client.workflow.getHandle(d.b.id).query<any>('view')).messages),
      { timeout: 60_000 }).toMatch(/project:settings:write/);
    for (const id of [d.b.id, (await titled(shop.id, 'Task A'))!.id, ceo.id])
      await h.client.workflow.getHandle(id).cancel().catch(() => undefined);
  }, 300_000);

  it('(c) escalated up: an authorized agent nothing routes to gets all three of B’s requests from A, which passes them on, and decides them', async () => {
    const shop = await project('Studio');
    await h.store.setProjectMembership(shop.id, { kind: 'user', userId: 'owner' }, 'owner');
    const owner = await tokenFor('owner', shop.id);
    // An ordinary authorized agent (no judge here): nothing is routed to it by itself.
    const treasurer = await h.api.createTask(owner, { projectId: shop.id, draft: true, title: 'Treasurer', prompt: 'You decide requests.',
      authorization: { level: 'maintainer', scope: 'projects', projectIds: [shop.id] }, credentialGrants: ['use-credential:*'],
      params: { avatar: { callableBy: ['@project'], roles: ['confirm'] } } });
    const vault = new VaultItems(h.store, h.broker, undefined, 'org_personal');
    const item = await vault.save({ type: 'note', label: 'Payment provider', domains: ['pay.example'], ownerProjectId: shop.id,
      policy: { use: 'ask', reveal: 'never' } });
    // The organization's authorized agent (scenario a) would decide for this project too: here it approves nothing.
    const organizationAvatar = await organizationJudge(h.store, shop.id);
    if (organizationAvatar) await h.api.updateArmedParams(await tokenFor('owner', organizationAvatar.projectId), organizationAvatar.id,
      { judge: { approves: false } }, { keepArmed: false });
    writeScript(shop.id, item.id, `avatar:${treasurer.id}`);
    const ceo = await h.api.createTask(owner, { projectId: shop.id, workflow: 'software-dev', title: 'CEO', prompt: 'Run the firm.',
      authorization: { level: 'developer', scope: 'projects', projectIds: [shop.id] }, params: { coordinator: { wakeHours: 24 } } });

    await expect.poll(async () => {
      const d = await decisions(shop.id);
      return [d?.permission?.status, d?.credential?.status, d?.connection?.status];
    }, { timeout: 180_000, interval: 1_000 }).toEqual(['granted', 'granted', expect.stringMatching(/^(connecting|active)$/)])
      .catch(async (error) => { await dump(shop.id); throw error; });
    const d = (await decisions(shop.id))!;
    const a = (await titled(shop.id, 'Task A'))!;
    // Each came through A, with its note, and was decided by the Treasurer's forks.
    expect(d.permission!.via, JSON.stringify(await new PermissionRequests(h.store, 'org_personal').requests({ taskId: d.b.id })))
      .toMatchObject({ taskId: a.id, note: expect.stringMatching(/needs these/) });
    expect(await forkedBy(d.permission!.resolution?.by)).toBe(treasurer.id);
    expect(await forkedBy(d.credential!.resolution?.by)).toBe(treasurer.id);
    expect(d.connection).toMatchObject({ ownerProjectId: shop.id });
    await decidersFinished(shop.id, 3);
    for (const id of [d.b.id, a.id, ceo.id]) await h.client.workflow.getHandle(id).cancel().catch(() => undefined);
  }, 300_000);
});
