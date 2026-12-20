import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, onTestFinished, vi } from 'vitest';
import { storeBackends, type StoreBackend } from './helpers/store-backends.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { ServiceConnections } from '../src/integrations/service-connections.js';
import { CONNECTION_PREFIX, withdrawConnectionRequest } from '../src/integrations/connection-requests.js';
import { RepositoryAccessRequests, withdrawRepositoryAccessRequests } from '../src/integrations/repository-access.js';
import { ELICITATION_OPEN_FOR_MS, McpElicitations, type AskInput } from '../src/platform/mcp-elicitations.js';
import { openRelayRequest, relayRequest, resolveRelayRequest, withdrawRelayRequest } from '../src/platform/relays.js';
import { applyEnvironmentChange, recordEnvironmentChange, updateEnvironmentChange } from '../src/platform/environment-changes.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { AuthorizationRequests } from '../src/platform/authorization-requests.js';
import { AuthorizationService, organizationScope } from '../src/platform/authorization.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TaskNeedsWatch, coarseNeeds, openRequests } from '../src/platform/task-needs.js';
import { taskRequests } from '../src/platform/task-asks.js';
import { openTaskRequests } from '../src/platform/settled-requests.js';
import { fillReportKey } from '../src/domain/fill-reports.js';
import type { Store } from '../src/store/db.js';
import type { TodoRow } from '../src/domain/todos.js';

/**
 * Every kind of request a task can make of people goes through the one rule of
 * task_needs (wiki features/task-status § One label): opened and closed through
 * its own module's records, never hand-written rows, and read back by
 * TaskNeedsWatch, openRequests, openTaskRequests and For me alike. Also: the
 * event-based `hasPendingApprovals` agrees with that rule whenever the events
 * were recorded as production records them (the CEO's "one pending rule"), and
 * a list's search reads each task's needs.
 */

async function fixture(open: StoreBackend['open']) {
  const store = await open();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'task-needs-kinds-'));
  const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
  const organization = await store.createOrganization({ name: 'Team', ownerUserId: 'owner' });
  await store.setOrganizationMembership(organization.id, 'reviewer', 'member');
  const project = await store.createProject('App', {}, organization.id);
  await store.setProjectMembership(project.id, { kind: 'user', userId: 'reviewer' }, 'maintainer');
  // The built-in authorization profiles, as every installation has them (`@maintainers` reads them).
  const authorization = await AuthorizationService.create(store);
  const make = async (title = 'Ship', status = 'waiting', opts: { projectId?: string; stage?: string; waitingFor?: Record<string, unknown> } = {}) => {
    const task = await store.createTask({ projectId: opts.projectId ?? project.id, title, workflow: 'software-dev', workflowVersion: '1.0.0',
      params: { prompt: title }, createdBy: { kind: 'user', userId: 'owner' } });
    const waitingFor = opts.waitingFor ?? (status === 'waiting' ? { kind: 'timer', until: Date.now() + 60_000 } : undefined);
    await store.saveView(task.id, { taskId: task.id, title, workflow: 'software-dev', stage: opts.stage ?? 'do', status, messages: [], actions: [], state: {},
      updatedAt: Date.now(), ...(waitingFor ? { waitingFor } : {}) } as any,
    undefined, undefined, undefined, { lifecycleEvent: false });
    return task;
  };
  const task = await make();
  const watch = new TaskNeedsWatch(store);
  onTestFinished(() => { watch.close(); fs.rmSync(home, { recursive: true, force: true }); });
  /** The For-me approval rows of `userId` for a task. */
  const rows = async (userId: string, taskId = task.id, kind = 'approval-requested') => (await store.listInbox(userId, organization.id))
    .filter((item) => item.taskId === taskId && item.kind === kind);
  const needs = async (taskId = task.id) => (await store.taskNeedsFor([taskId])).get(taskId);
  const event = (taskId: string, type: string, payload: Record<string, unknown>) =>
    store.appendEvent({ taskId, type, ts: Date.now(), payload });
  return { store, broker, authorization, organization, project, task, make, watch, rows, needs, event };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** The event-based rule (db.ts): an approval ask with no decision or dismissal after it. */
const eventPending = (store: Store, taskId: string): Promise<boolean> => (store as any).hasPendingApprovals(taskId);

/** Read the task again, as an event or a Status write would make the watch do, and every reader's answer. */
async function read(f: Fixture, taskId = f.task.id) {
  await f.watch.refresh(taskId);
  const open = await openRequests(f.store, f.organization.id, taskId);
  return {
    needs: await f.needs(taskId), open,
    counted: await openTaskRequests(f.store, f.organization.id, taskId),
    all: await taskRequests(f.store, f.organization.id, taskId),
    pending: await eventPending(f.store, taskId),
  };
}

/** The CEO's one pending rule: the events say an approval is pending exactly when a non-step request is open. */
async function expectAgreement(f: Fixture, taskId = f.task.id) {
  const state = await read(f, taskId);
  expect(state.pending, `hasPendingApprovals vs open requests ${JSON.stringify(state.open.map((r) => [r.kind, r.id]))}`)
    .toBe(state.open.some((request) => !request.step));
}

interface Expect { kind: string; id: string; recipient?: string; taskId?: string; agree?: boolean }

/** Open: listed in task_needs, by openRequests and openTaskRequests, and (when its ask is an approval row) in its recipient's For me. */
async function expectOpen(f: Fixture, { kind, id, recipient, taskId = f.task.id, agree = true }: Expect) {
  const state = await read(f, taskId);
  expect(state.needs?.kinds, `${kind} in task_needs`).toContain(kind);
  expect(state.needs!.open).toBeGreaterThanOrEqual(1);
  expect(state.open.map((request) => request.id)).toContain(id);
  expect(state.counted).toBe(state.open.length);
  expect(state.counted).toBeGreaterThanOrEqual(1);
  if (recipient) expect(await f.rows(recipient, taskId), `${recipient}'s approval row`).toHaveLength(1);
  if (agree) await expectAgreement(f, taskId);
  return state;
}

/** Closed: nothing lists it any more, its row is gone, and a put-off one stays decidable. */
async function expectClosed(f: Fixture, { kind, id, recipient, taskId = f.task.id, agree = true }: Expect, putOff = false) {
  const state = await read(f, taskId);
  expect(state.needs?.kinds ?? [], `${kind} left task_needs`).not.toContain(kind);
  expect(state.open.map((request) => request.id)).not.toContain(id);
  expect(state.counted).toBe(state.open.length);
  if (!state.open.length) {
    expect(state.counted).toBe(0);
    expect(state.needs).toBeUndefined();
  }
  if (recipient) expect(await f.rows(recipient, taskId), `${recipient}'s approval row`).toEqual([]);
  const record = state.all.find((request) => request.id === id);
  expect(record, `${kind} ${id} still read by taskRequests`).toBeTruthy();
  if (putOff) {
    expect(record!.state).toBe('closed');
    expect(record!.putOff, 'put off ("Not now"), still decidable').toBeTruthy();
  } else expect(record!.putOff).toBeUndefined();
  if (agree) await expectAgreement(f, taskId);
  return state;
}

/** A form question an MCP server asks during a tool call. */
const question = (f: Fixture, args: Record<string, unknown>): AskInput => ({
  organizationId: f.organization.id, projectId: f.project.id, taskId: f.task.id, role: 'do',
  source: { kind: 'tools', connectionId: 'mcp_mail', label: 'Mail tools', server: 'node' }, deciders: { userId: 'reviewer' },
  tool: 'create_filter', args, waitMs: 20,
  params: { mode: 'form', message: `Create a filter for ${String(args.from)}?`, requestedSchema: { type: 'object', properties: { label: { type: 'string' } } } },
});

/** A Needs-you step on the task's Status card, through the store's own writer. */
const step = (f: Fixture, taskId: string, id: string, change: Partial<TodoRow> = {}) => f.store.changeTodo(taskId, id, (current) => {
  const now = Date.now();
  return { ...(current ?? { id, title: `Do ${id}`, section: 'you', owner: 'you', done: false, createdBy: 'agent', createdAt: now, changedAt: now }),
    updatedAt: now, ...change } as TodoRow;
});

describe.each(storeBackends)('task needs of every request kind ($name)', ({ open }) => {
  it('credential (vault access): open, put off, denied, withdrawn', async () => {
    const f = await fixture(open);
    const vault = new VaultItems(f.store, undefined, undefined, f.organization.id);
    const asked = await vault.request({ taskId: f.task.id, projectId: f.project.id, caps: [], domain: 'billing.example.com', why: 'To pay the invoice' });
    expect(asked.status).toBe('not_in_vault');
    const id = asked.requestId!;
    // Announced by the module itself (credential.approval-requested): its task's creator and the organization's owners.
    const expectation = { kind: 'credential', id, recipient: 'owner' };
    await expectOpen(f, expectation);
    // "Not now" (the gateway's Ignore records credential.approval-dismissed).
    await vault.dismiss(id, 'user:owner');
    await f.event(f.task.id, 'credential.approval-dismissed', { requestId: id });
    await expectClosed(f, expectation, true);
    // Decided from its folded item: done, never put off again.
    await vault.resolve(id, { action: 'deny', by: 'user:owner' });
    await f.event(f.task.id, 'credential.approval-resolved', { requestId: id, action: 'deny', resumed: false });
    const denied = await expectClosed(f, expectation);
    expect(denied.all.find((request) => request.id === id)).toMatchObject({ state: 'done', declined: true });
    // Taken back by its task (withdraw_ask records credential.approval-resolved with action withdraw).
    const again = await vault.request({ taskId: f.task.id, projectId: f.project.id, caps: [], domain: 'bank.example.com', why: 'Statements' });
    await expectOpen(f, { ...expectation, id: again.requestId! });
    await vault.withdraw(again.requestId!, `task:${f.task.id}`, 'not needed');
    await f.event(f.task.id, 'credential.approval-resolved', { requestId: again.requestId, action: 'withdraw', resolvedBy: `task:${f.task.id}`, reason: 'not needed' });
    await expectClosed(f, { ...expectation, id: again.requestId! });
  });

  it('app connection (kv connection:): open, put off, denied (agreeing once the sweep records connection.resolved), withdrawn', async () => {
    const f = await fixture(open);
    const service = new ServiceConnections(f.store, f.broker, () => { throw new Error('Composio used'); });
    const card = await service.request(f.organization.id, 'gmail', f.task.id, 'do', 'Read the invoices');
    expect(card).toMatchObject({ status: 'requested' });
    const expectation = { kind: 'connection', id: card.id, recipient: 'owner' };
    await expectOpen(f, expectation);
    await service.dismiss(f.organization.id, card.id, 'user:owner');
    await expectClosed(f, expectation, true);
    // Declined from its folded item: the record says denied at once.
    await service.disconnect(f.organization.id, card.id, 'owner');
    await expectClosed(f, expectation);

    // Declined while still asking: its save records only connection.updated; the
    // gateway's sweep records connection.resolved once it tells the agent
    // (see the divergence case below for the window in between).
    const slack = await service.request(f.organization.id, 'slack', f.task.id, 'do', 'Post the summary');
    await expectOpen(f, { ...expectation, id: slack.id });
    await service.disconnect(f.organization.id, slack.id, 'owner');
    await expectClosed(f, { ...expectation, id: slack.id, agree: false });
    await f.event(f.task.id, 'connection.resolved', { requestId: slack.id, connectionId: slack.id, status: 'denied' });
    await expectAgreement(f);

    const notion = await service.request(f.organization.id, 'notion', f.task.id, 'do', 'Read the notes');
    await expectOpen(f, { ...expectation, id: notion.id });
    await withdrawConnectionRequest(f.store, notion.id, `task:${f.task.id}`, 'not needed');
    await expectClosed(f, { ...expectation, id: notion.id });
  });

  it('a person\'s account (sign in again): open, put off, declined by its owner', async () => {
    const f = await fixture(open);
    const service = new ServiceConnections(f.store, f.broker, () => { throw new Error('Composio used'); });
    // The owner's connected account (fixture state, not a request): shared with the project.
    const now = Date.now();
    await f.store.kvSet(`${CONNECTION_PREFIX}conn_owner_notion`, JSON.stringify({ id: 'conn_owner_notion', organizationId: f.organization.id,
      ownerId: 'owner', toolkit: 'notion', label: 'Notion', projectIds: [f.project.id], status: 'active', sessionId: 'session', createdAt: now, updatedAt: now }));
    const card = await service.requestReconnect(f.organization.id, 'conn_owner_notion', f.task.id, f.project.id, 'do', 'It lacks the pages scope');
    expect(card).toMatchObject({ status: 'requested', ownerId: 'owner', reconnects: 'conn_owner_notion' });
    const expectation = { kind: 'account', id: card.id, recipient: 'owner' };
    await expectOpen(f, expectation);
    await service.dismiss(f.organization.id, card.id, 'user:owner');
    await expectClosed(f, expectation, true);
    await service.disconnect(f.organization.id, card.id, 'owner');
    expect(JSON.parse((await f.store.kvGet(CONNECTION_PREFIX + card.id))!)).toMatchObject({ status: 'denied' });
    await expectClosed(f, expectation);
  });

  it('MCP elicitation: open, put off then accepted, declined, and expired after ELICITATION_OPEN_FOR_MS', async () => {
    const f = await fixture(open);
    const elicitations = new McpElicitations({ store: f.store, broker: f.broker, pollMs: 5, waitMs: 20,
      emit: (event) => f.store.appendEvent(event) });
    const first = await elicitations.ask(question(f, { from: 'github.com' }));
    expect('waiting' in first).toBe(true);
    const id = (first as { waiting: { id: string } }).waiting.id;
    const expectation = { kind: 'elicitation', id, recipient: 'reviewer' };
    await expectOpen(f, expectation);
    await elicitations.dismiss(f.task.id, id, 'reviewer');
    await expectClosed(f, expectation, true);
    await elicitations.answer(f.task.id, id, 'reviewer', 'accept', { label: 'GitHub' });
    await expectClosed(f, expectation);

    const second = (await elicitations.ask(question(f, { from: 'gitlab.com' })) as { waiting: { id: string } }).waiting.id;
    await expectOpen(f, { ...expectation, id: second });
    await elicitations.answer(f.task.id, second, 'reviewer', 'decline');
    await expectClosed(f, { ...expectation, id: second });

    // Unanswered for a week: closed by its age alone, before anything marks it expired.
    const third = (await elicitations.ask(question(f, { from: 'example.org' })) as { waiting: { id: string } }).waiting.id;
    await expectOpen(f, { ...expectation, id: third });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ELICITATION_OPEN_FOR_MS + 60_000 });
    try {
      // (No event says so yet: hasPendingApprovals disagrees until a read marks it; see the divergence case.)
      await expectClosed(f, { ...expectation, id: third, agree: false });
      // The module's own read expires it and records mcp.elicitation-resolved: the rules agree again.
      expect((await elicitations.get(f.task.id, third))?.status).toBe('expired');
      await expectClosed(f, { ...expectation, id: third });
    } finally { vi.useRealTimers(); }
  });

  it('browsing relay approval: open, put off then allowed, denied, withdrawn', async () => {
    const f = await fixture(open);
    // As KarmaxApi.requestRelay records it: the request, then its ask to the relay's owner.
    const ask = async () => {
      const { request } = await openRelayRequest(f.store, { taskId: f.task.id, projectId: f.project.id, organizationId: f.organization.id,
        owner: 'reviewer', requester: 'owner', why: 'The bank blocks data-centre IPs' });
      await f.event(f.task.id, 'relay.approval-requested', { requestId: request.id, ownerUserId: 'reviewer', audience: ['user:reviewer'], ask: 'Browse through a computer' });
      return request;
    };
    // As KarmaxApi.decideRelayRequest records each answer.
    const decide = async (id: string, action: 'task' | 'deny' | 'dismiss') => {
      await resolveRelayRequest(f.store, (await relayRequest(f.store, id))!, action, 'user:reviewer');
      await f.event(f.task.id, action === 'dismiss' ? 'relay.approval-dismissed' : 'relay.approval-resolved',
        { requestId: id, ownerUserId: 'reviewer', action, by: 'user:reviewer' });
    };
    const request = await ask();
    const expectation = { kind: 'relay', id: request.id, recipient: 'reviewer' };
    // While it is open hasPendingApprovals does not see it (BUG, db.ts TURN_ON_ASK; the
    // agreement case below keeps it): every other reader does.
    await expectOpen(f, { ...expectation, agree: false });
    await decide(request.id, 'dismiss');
    await expectClosed(f, expectation, true);
    await decide(request.id, 'task');
    await expectClosed(f, expectation);

    const denied = await ask();
    await expectOpen(f, { ...expectation, id: denied.id, agree: false });
    await decide(denied.id, 'deny');
    await expectClosed(f, { ...expectation, id: denied.id });

    const withdrawn = await ask();
    await expectOpen(f, { ...expectation, id: withdrawn.id, agree: false });
    await withdrawRelayRequest(f.store, withdrawn.id, `task:${f.task.id}`, 'not needed');
    await f.event(f.task.id, 'relay.approval-resolved', { requestId: withdrawn.id, ownerUserId: 'reviewer', action: 'withdraw', reason: 'not needed' });
    await expectClosed(f, { ...expectation, id: withdrawn.id });
  });

  it('relay turn-on (want: online, from before the one step per person) is a step: kinds [step], open 0; closed when carried into that step, or put aside', async () => {
    const f = await fixture(open);
    // As KarmaxApi.askRelayOnline recorded it before wiki features/person-devices. Its ask is a `needs-you` step row, not an
    // approval-requested row, so the approval-row check is skipped (its step row is checked instead).
    const ask = async () => {
      const { request } = await openRelayRequest(f.store, { taskId: f.task.id, projectId: f.project.id, organizationId: f.organization.id,
        owner: 'reviewer', requester: 'owner', want: 'online' });
      await f.event(f.task.id, 'relay.approval-requested', { requestId: request.id, ownerUserId: 'reviewer', audience: ['user:reviewer'],
        ask: 'Turn on browsing through your computer', want: 'online' });
      return request;
    };
    const request = await ask();
    const state = await read(f);
    expect(state.needs).toEqual({ kinds: ['step'], open: 0, urgency: expect.any(Number) });
    expect(state.open.map((r) => [r.kind, r.id, r.step])).toEqual([['relay', request.id, true]]);
    expect(state.counted).toBe(1);
    expect(await f.rows('reviewer')).toEqual([]);
    expect(await f.rows('reviewer', f.task.id, 'needs-you')).toHaveLength(1);
    await expectAgreement(f);
    // Carried into the person's one step at boot (KarmaxApi.adoptRelayOnlineAsks): withdrawn, with its event.
    await withdrawRelayRequest(f.store, request.id, 'system:person-devices', 'carried');
    await f.event(f.task.id, 'relay.approval-resolved', { requestId: request.id, ownerUserId: 'reviewer', action: 'withdraw', by: 'system:person-devices' });
    await expectClosed(f, { kind: 'step', id: request.id });
    expect(await f.rows('reviewer', f.task.id, 'needs-you')).toEqual([]);

    const again = await ask();
    expect((await read(f)).needs).toMatchObject({ kinds: ['step'], open: 0 });
    await resolveRelayRequest(f.store, (await relayRequest(f.store, again.id))!, 'dismiss', 'user:reviewer');
    await f.event(f.task.id, 'relay.approval-dismissed', { requestId: again.id, ownerUserId: 'reviewer', action: 'dismiss', by: 'user:reviewer' });
    await expectClosed(f, { kind: 'step', id: again.id }, true);
  });

  it('environment change via approval: open, put off then applied, declined', async () => {
    const f = await fixture(open);
    // As KarmaxApi.proposeEnvironmentChange records one asking for approval.
    const propose = async (boot: string) => {
      const { change } = await recordEnvironmentChange(f.store, { taskId: f.task.id, projectId: f.project.id, organizationId: f.organization.id,
        change: { boot: [boot] }, before: {}, checks: [], via: 'approval', audience: ['@maintainers'], why: 'Start the dev server' });
      await f.event(f.task.id, 'environment.approval-requested', { requestId: change.id, audience: ['@maintainers'], ask: 'Change Boot in the project\'s environment' });
      return change;
    };
    const change = await propose('npm run dev');
    const expectation = { kind: 'environment', id: change.id, recipient: 'reviewer' };
    await expectOpen(f, expectation);
    // As KarmaxApi.decideEnvironmentChange: Ignore, then apply, then decline.
    await updateEnvironmentChange(f.store, f.task.id, change.id, (current) => ({ ...current, dismissed: true }));
    await f.event(f.task.id, 'environment.approval-dismissed', { requestId: change.id, by: 'user:reviewer' });
    await expectClosed(f, expectation, true);
    const applied = await applyEnvironmentChange(f.store, change, 'user:reviewer');
    expect(applied.status).toBe('applied');
    await f.event(f.task.id, 'environment.approval-resolved', { requestId: change.id, action: 'apply', by: 'user:reviewer' });
    await expectClosed(f, expectation);

    const other = await propose('npm run worker');
    await expectOpen(f, { ...expectation, id: other.id });
    await updateEnvironmentChange(f.store, f.task.id, other.id, (current) =>
      ({ ...current, status: 'declined', resolution: { action: 'decline', by: 'user:reviewer', at: Date.now() } }));
    await f.event(f.task.id, 'environment.approval-resolved', { requestId: other.id, action: 'decline', by: 'user:reviewer' });
    await expectClosed(f, { ...expectation, id: other.id });
  });

  it('GitHub repository access: open, put off then approved, denied, withdrawn', async () => {
    const f = await fixture(open);
    const repository = await f.store.upsertRepository({ organizationId: f.organization.id, provider: 'github', owner: 'acme', name: 'site',
      sshUrl: 'git@github.com:acme/site.git', defaultBranch: 'main', private: true });
    const added: string[] = [];
    // GitHub: the reviewer administers acme/site as @rev-admin.
    const githubApp = {
      listUserAccounts: async (userId: string) => userId === 'reviewer' ? [{ id: 'gh_rev', login: 'rev-admin' }] : [],
      repositoryCollaborators: async () => [{ login: 'rev-admin', role: 'admin' }],
      addRepositoryCollaborator: async (_repo: unknown, login: string) => { added.push(login); return {}; },
      acceptRepositoryInvitation: async () => undefined,
    } as unknown as ConstructorParameters<typeof RepositoryAccessRequests>[0]['githubApp'];
    const access = new RepositoryAccessRequests({ store: f.store, githubApp });
    const ask = async () => (await access.request({ taskId: f.task.id, repository, userId: 'owner', login: 'owner-gh' }))!;
    const request = await ask();
    expect(request).toMatchObject({ status: 'pending', recipients: ['reviewer'] });
    const expectation = { kind: 'repository-access', id: request.id, recipient: 'reviewer' };
    await expectOpen(f, expectation);
    await access.dismiss({ organizationId: f.organization.id, requestId: request.id, userId: 'reviewer' });
    await expectClosed(f, expectation, true);
    await access.resolve({ organizationId: f.organization.id, requestId: request.id, userId: 'reviewer', action: 'approve' });
    expect(added).toEqual(['owner-gh']);
    await expectClosed(f, expectation);

    const denied = await ask();
    await expectOpen(f, { ...expectation, id: denied.id });
    await access.resolve({ organizationId: f.organization.id, requestId: denied.id, userId: 'reviewer', action: 'deny' });
    await expectClosed(f, { ...expectation, id: denied.id });

    const withdrawn = await ask();
    await expectOpen(f, { ...expectation, id: withdrawn.id });
    // As withdraw_ask (KarmaxApi.withdrawAsk) records it.
    for (const gone of await withdrawRepositoryAccessRequests(f.store, f.organization.id, f.task.id))
      await f.event(f.task.id, 'repository-access.approval-resolved', { requestId: gone.id, action: 'withdraw', reason: 'not needed' });
    await expectClosed(f, { ...expectation, id: withdrawn.id });
  });

  it('permission: open, put off then approved, denied, withdrawn', async () => {
    const f = await fixture(open);
    const requests = new PermissionRequests(f.store, f.organization.id);
    const ask = async (reason: string) => {
      const request = await requests.request({ taskId: f.task.id, projectId: f.project.id, role: 'developer', capabilities: ['task:read' as never],
        audience: ['user:reviewer'], recipients: ['user:reviewer'], reason, requestedBy: 'user:owner' });
      // As KarmaxApi.requestPermission announces it.
      await f.event(f.task.id, 'permission.approval-requested', { requestId: request.id, recipients: ['reviewer'] });
      return request;
    };
    const request = await ask('To read it');
    const expectation = { kind: 'permission', id: request.id, recipient: 'reviewer' };
    await expectOpen(f, expectation);
    // Ignore (the gateway's dismiss route records permission.approval-dismissed).
    await requests.dismiss(request.id, 'user:reviewer');
    await f.event(f.task.id, 'permission.approval-dismissed', { requestId: request.id });
    await expectClosed(f, expectation, true);
    await requests.resolve(request.id, { action: 'approve', by: 'user:reviewer', alreadyAuthorized: true });
    await f.event(f.task.id, 'permission.approval-resolved', { requestId: request.id, action: 'approve' });
    await expectClosed(f, expectation);

    const denied = await ask('To read it again');
    await expectOpen(f, { ...expectation, id: denied.id });
    await requests.resolve(denied.id, { action: 'deny', by: 'user:reviewer', alreadyAuthorized: true });
    await f.event(f.task.id, 'permission.approval-resolved', { requestId: denied.id, action: 'deny' });
    await expectClosed(f, { ...expectation, id: denied.id });

    const withdrawn = await ask('Once more');
    await expectOpen(f, { ...expectation, id: withdrawn.id });
    await requests.withdraw(withdrawn.id, `task:${f.task.id}`, 'not needed');
    await f.event(f.task.id, 'permission.approval-resolved', { requestId: withdrawn.id, action: 'withdraw' });
    await expectClosed(f, { ...expectation, id: withdrawn.id });
  });

  it('authorization: open, put off then approved, denied, withdrawn', async () => {
    const f = await fixture(open);
    const requests = new AuthorizationRequests(f.store, f.organization.id);
    const ask = async (reason: string) => {
      const request = await requests.request({ projectId: f.project.id, target: { kind: 'task', taskId: f.task.id } as never,
        authorization: { level: 'developer' } as never, capabilities: ['task:read' as never], missingCapabilities: ['task:read' as never],
        audience: ['user:reviewer'], recipients: ['user:reviewer'], reason, requestedBy: 'user:owner' } as never);
      await f.event(f.task.id, 'authorization.approval-requested', { requestId: request.id, recipients: ['reviewer'] });
      return request;
    };
    const request = await ask('To run');
    const expectation = { kind: 'authorization', id: request.id, recipient: 'reviewer' };
    await expectOpen(f, expectation);
    await requests.dismiss(request.id, 'user:reviewer');
    await f.event(f.task.id, 'authorization.approval-dismissed', { requestId: request.id });
    await expectClosed(f, expectation, true);
    await requests.resolve(request.id, 'approve', 'user:reviewer');
    await f.event(f.task.id, 'authorization.approval-resolved', { requestId: request.id, action: 'approve' });
    await expectClosed(f, expectation);

    const denied = await ask('To run again');
    await expectOpen(f, { ...expectation, id: denied.id });
    await requests.resolve(denied.id, 'deny', 'user:reviewer');
    await f.event(f.task.id, 'authorization.approval-resolved', { requestId: denied.id, action: 'deny' });
    await expectClosed(f, { ...expectation, id: denied.id });

    const withdrawn = await ask('Once more');
    await expectOpen(f, { ...expectation, id: withdrawn.id });
    await requests.withdraw(withdrawn.id, `task:${f.task.id}`, 'not needed');
    await f.event(f.task.id, 'authorization.approval-resolved', { requestId: withdrawn.id, action: 'withdraw' });
    await expectClosed(f, { ...expectation, id: withdrawn.id });
  });

  it('spend: open, put off (Not now) through its Status item, then approved; denied; expired', async () => {
    const f = await fixture(open);
    await f.store.createCard({ id: 'card_team', provider: 'mock', scope: 'organization', scopeId: f.organization.id, label: 'Team',
      cap: 100_000, available: 100_000, createdAt: Date.now() });
    // The organization's owner with payment authority there (payment:write on the organization's card).
    await f.authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(f.organization.id), profileId: 'superadmin' });
    const tokens = new TokenAuthority(f.store);
    const api = new KarmaxApi({ store: f.store, client: {} as never, taskQueue: 'test', tokens, authorization: f.authorization });
    onTestFinished(() => api.taskNeeds.close());
    const owner = (await tokens.mintPrincipal('user:owner', await f.authorization.capabilitiesAsync('user:owner', f.project.id, f.organization.id),
      f.project.id, undefined, f.organization.id)).token;
    const ask = async (amount: number) => {
      const spend = await f.store.createPaymentSpendRequest({ organizationId: f.organization.id, projectId: f.project.id, taskId: f.task.id,
        cardId: 'card_team', amount, status: 'pending_approval', merchant: 'shop.example' });
      await f.event(f.task.id, 'spend.approval-requested', { requestId: spend.id, audience: ['user:owner'] });
      return spend as { id: string };
    };
    const spend = await ask(500);
    const expectation = { kind: 'spend', id: spend.id, recipient: 'owner' };
    await expectOpen(f, expectation);
    // "Not now" on its Needs-you item: the item's own dismissRoute (POST /api/tasks/:id/todos/spend:<id>/dismiss).
    const item = (await api.listTodos(owner, f.task.id)).items.find((candidate) => candidate.id === `spend:${spend.id}`);
    expect(item?.dismissRoute?.path).toMatch(new RegExp(`^/api/tasks/${f.task.id}/todos/.*/dismiss$`));
    await api.dismissTodo(owner, f.task.id, `spend:${spend.id}`);
    await expectClosed(f, expectation, true);
    // Still decidable from its folded item: its buttons are there.
    const folded = (await api.listTodos(owner, f.task.id)).items.find((candidate) => candidate.id === `spend:${spend.id}`);
    expect(folded).toMatchObject({ done: false, mayDecide: true });
    expect(folded?.actions?.map((action) => action.label)).toEqual(expect.arrayContaining(['Approve', 'Deny']));
    // Approved from it (the payments route records spend.approval-resolved, whoever owns the card).
    await f.store.updatePaymentSpendRequest(spend.id, { status: 'settled', resolvedBy: 'user:owner' } as never);
    await f.event(f.task.id, 'spend.approval-resolved', { requestId: spend.id, action: 'approve' });
    await expectClosed(f, expectation);

    // Reported never charged (wiki features/payments § Payments that didn't go through): the settled payment asks
    // again. Its approval's earlier "Not now" does not put the new question off; a new Not now does, and leaves
    // Not charged on its folded item; Charged closes it.
    await f.store.kvSet(fillReportKey(spend.id), JSON.stringify({ reason: '3-D Secure failed', at: Date.now(), by: `task:${f.task.id}` }));
    await f.event(f.task.id, 'spend.fill-reported', { requestId: spend.id, reason: '3-D Secure failed' });
    await api.announceFillReport({ id: spend.id, taskId: f.task.id, organizationId: f.organization.id, amount: 500, currency: 'usd', merchant: 'shop.example' },
      { id: 'card_team', scope: 'organization', scopeId: f.organization.id, label: 'Team' }, '3-D Secure failed');
    await expectOpen(f, expectation);
    await api.dismissTodo(owner, f.task.id, `spend:${spend.id}`);
    await expectClosed(f, expectation, true);
    const reported = (await api.listTodos(owner, f.task.id)).items.find((candidate) => candidate.id === `spend:${spend.id}`);
    expect(reported?.actions?.map((action) => action.label)).toEqual(expect.arrayContaining(['Not charged', 'Charged']));
    await f.store.kvDelete(fillReportKey(spend.id));
    await f.event(f.task.id, 'spend.approval-resolved', { requestId: spend.id, status: 'kept' });
    await expectClosed(f, expectation);

    const denied = await ask(700);
    await expectOpen(f, { ...expectation, id: denied.id });
    await f.store.updatePaymentSpendRequest(denied.id, { status: 'denied', resolvedBy: 'user:owner' } as never);
    await f.event(f.task.id, 'spend.approval-resolved', { requestId: denied.id, action: 'deny' });
    await expectClosed(f, { ...expectation, id: denied.id });

    const expired = await ask(900);
    await expectOpen(f, { ...expectation, id: expired.id });
    await f.store.updatePaymentSpendRequest(expired.id, { status: 'expired' } as never);
    await f.event(f.task.id, 'spend.approval-resolved', { requestId: expired.id, action: 'expire' });
    // An expired spend nobody decided is no ask at all: not even read as a closed one.
    const after = await read(f);
    expect(after.open).toEqual([]);
    expect(after.needs).toBeUndefined();
    expect(after.all.some((request) => request.id === expired.id)).toBe(false);
    expect(await f.rows('owner')).toEqual([]);
    await expectAgreement(f);
  });

  it('a project\'s account (sign in again): open, put off, declined', async () => {
    const f = await fixture(open);
    const service = new ServiceConnections(f.store, f.broker, () => { throw new Error('Composio used'); });
    const now = Date.now();
    // The project's own connected account (fixture state, not a request).
    await f.store.kvSet(`${CONNECTION_PREFIX}conn_project_notion`, JSON.stringify({ id: 'conn_project_notion', organizationId: f.organization.id,
      ownerProjectId: f.project.id, signedInBy: 'owner', toolkit: 'notion', label: 'Notion', projectIds: [f.project.id], status: 'active',
      sessionId: 'session', createdAt: now, updatedAt: now }));
    const card = await service.requestReconnect(f.organization.id, 'conn_project_notion', f.task.id, f.project.id, 'do', 'It lacks the pages scope');
    expect(card).toMatchObject({ status: 'requested', ownerProjectId: f.project.id });
    const expectation = { kind: 'project-account', id: card.id };
    await expectOpen(f, expectation);
    await service.dismiss(f.organization.id, card.id, 'user:owner');
    await expectClosed(f, expectation, true);
    await service.disconnect(f.organization.id, card.id, 'owner');
    await expectClosed(f, expectation);
  });

  it('a Status step: kinds [step] while open, nothing once ticked done or dropped', async () => {
    const f = await fixture(open);
    await step(f, f.task.id, 'dns');
    expect((await read(f)).needs).toEqual({ kinds: ['step'], open: 0, urgency: 1 });
    expect(await openTaskRequests(f.store, f.organization.id, f.task.id)).toBe(0);
    await step(f, f.task.id, 'dns', { done: true, doneBy: 'user:owner', doneAt: Date.now() });
    expect((await read(f)).needs).toBeUndefined();
    await step(f, f.task.id, 'redirect');
    expect((await read(f)).needs).toEqual({ kinds: ['step'], open: 0, urgency: 1 });
    await step(f, f.task.id, 'redirect', { status: 'dropped', note: 'Not needed' });
    expect((await read(f)).needs).toBeUndefined();
    await expectAgreement(f);
  });

  it('a Review is the task\'s wait, not a request: task_needs stays empty for a task in stage review', async () => {
    // computeTaskNeeds reads only request records and Status steps; a person's
    // Review is the task's own wait (its waitingFor), listed by For me as review-requested.
    const f = await fixture(open);
    const inReview = await f.make('Review me', 'waiting', { stage: 'review', waitingFor: { kind: 'human' } });
    const state = await read(f, inReview.id);
    expect(state.needs).toBeUndefined();
    expect(state.open).toEqual([]);
    expect(state.counted).toBe(0);
  });

  describe('agreement: one pending rule', () => {
    it('openStatusStepCount equals the openStatusSteps rows of a task, across open, done, dropped and deleted steps', async () => {
      const f = await fixture(open);
      const other = await f.make('Other');
      const agree = async () => {
        const steps = await f.store.openStatusSteps([f.project.id]);
        for (const taskId of [f.task.id, other.id])
          expect(await f.store.openStatusStepCount(taskId), taskId).toBe(steps.filter((s) => s.taskId === taskId).length);
        return steps;
      };
      await step(f, f.task.id, 'open-a');
      await step(f, f.task.id, 'open-b');
      await step(f, other.id, 'other-open');
      expect((await agree()).map((s) => s.id).sort()).toEqual(['open-a', 'open-b', 'other-open']);
      await step(f, f.task.id, 'done', { done: true, doneBy: 'user:owner', doneAt: Date.now() });
      await step(f, f.task.id, 'dropped', { status: 'dropped', note: 'Not needed' });
      await step(f, f.task.id, 'deleted', { deletedAt: Date.now() });
      // Not a step: the agent's own work.
      await step(f, f.task.id, 'work', { section: 'work', owner: 'agent', status: 'todo' });
      expect((await agree()).filter((s) => s.taskId === f.task.id)).toHaveLength(2);
      await step(f, f.task.id, 'open-a', { done: true, doneBy: 'user:owner', doneAt: Date.now() });
      await step(f, f.task.id, 'open-b', { status: 'dropped' });
      expect((await agree()).filter((s) => s.taskId === f.task.id)).toHaveLength(0);
      await step(f, f.task.id, 'open-b', { status: undefined });
      expect((await agree()).filter((s) => s.taskId === f.task.id)).toHaveLength(1);
      await step(f, f.task.id, 'open-b', { deletedAt: Date.now() });
      expect((await agree()).filter((s) => s.taskId === f.task.id)).toHaveLength(0);
    });

    // DIVERGENCE (connection): a denied connection request's save records only
    // `connection.updated`, which is no approval silencer (db.ts APPROVAL_SILENCERS).
    // `connection.resolved` comes only from the gateway's sweep, and only if it could
    // resume the task (gateway/server.ts connectionSweep: a done/failed task returns
    // true with no event). Until then (for a finished task: for good)
    // hasPendingApprovals says pending while the record says denied.
    it('a connection request declined through its record agrees before the sweep records connection.resolved', async () => {
      const f = await fixture(open);
      const service = new ServiceConnections(f.store, f.broker, () => { throw new Error('Composio used'); });
      const card = await service.request(f.organization.id, 'gmail', f.task.id, 'do', 'Read the invoices');
      await expectAgreement(f);
      await service.disconnect(f.organization.id, card.id, 'owner');
      await expectAgreement(f);
    });

    // DIVERGENCE (MCP elicitation expiry, by design of the record rule): a question
    // older than ELICITATION_OPEN_FOR_MS reads as closed from its createdAt alone
    // (task-asks.ts), but no event says so until McpElicitations reads it (expire)
    // or the task settles; until then hasPendingApprovals still says pending.
    it('an MCP question past ELICITATION_OPEN_FOR_MS agrees before anything reads it', async () => {
      const f = await fixture(open);
      const elicitations = new McpElicitations({ store: f.store, broker: f.broker, pollMs: 5, waitMs: 20,
        emit: (event) => f.store.appendEvent(event) });
      await elicitations.ask(question(f, { from: 'github.com' }));
      await expectAgreement(f);
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ELICITATION_OPEN_FOR_MS + 60_000 });
      try { await expectAgreement(f); } finally { vi.useRealTimers(); }
    });

    // BUG (db.ts TURN_ON_ASK, ~line 314): `NOT (e.type='relay.approval-requested' AND
    // json_extract(e.payload, '$.want')='online')` is NULL, not true, for a relay
    // approval (no `want`): SQL's three-valued logic drops every relay approval ask
    // from hasPendingApprovals (and from the boot sweep's same NOT EXISTS query).
    it('an open relay approval reads as pending to hasPendingApprovals', async () => {
      const f = await fixture(open);
      const { request } = await openRelayRequest(f.store, { taskId: f.task.id, projectId: f.project.id, organizationId: f.organization.id,
        owner: 'reviewer', requester: 'owner' });
      await f.event(f.task.id, 'relay.approval-requested', { requestId: request.id, ownerUserId: 'reviewer', audience: ['user:reviewer'], ask: 'Browse through a computer' });
      expect((await read(f)).open.map((r) => r.id)).toEqual([request.id]);
      await expectAgreement(f);
    });

    // The same bug, as people see it: another request of the task decided, the
    // store's discharge asks hasPendingApprovals, hears "nothing pending", and drops
    // every approval row of the task, the relay owner's still-open one with it
    // (db.ts, materialisation: `if (!(await this.hasPendingApprovals(task.id))) deleteInbox(...)`).
    // The needs watch cannot bring the row back.
    it('deciding another request keeps the For-me row of a still-open relay approval', async () => {
      const f = await fixture(open);
      const { request } = await openRelayRequest(f.store, { taskId: f.task.id, projectId: f.project.id, organizationId: f.organization.id,
        owner: 'reviewer', requester: 'owner' });
      await f.event(f.task.id, 'relay.approval-requested', { requestId: request.id, ownerUserId: 'reviewer', audience: ['user:reviewer'], ask: 'Browse through a computer' });
      const vault = new VaultItems(f.store, undefined, undefined, f.organization.id);
      const asked = await vault.request({ taskId: f.task.id, projectId: f.project.id, caps: [], domain: 'billing.example.com', why: 'To pay' });
      await f.watch.refresh(f.task.id);
      expect(await f.rows('reviewer')).toHaveLength(1);
      await vault.resolve(asked.requestId!, { action: 'deny', by: 'user:owner' });
      await f.event(f.task.id, 'credential.approval-resolved', { requestId: asked.requestId, action: 'deny', resumed: false });
      await f.watch.refresh(f.task.id);
      expect((await f.needs())?.kinds).toEqual(['relay']);
      expect(await f.rows('reviewer'), "the relay owner's row").toHaveLength(1);
    });
  });

  describe('lists read needs (search path)', () => {
    it('taskNeedsIn maps two projects\' tasks, and search carries full needs for a maintainer, coarse ones for a viewer', async () => {
      const f = await fixture(open);
      const second = await f.store.createProject('Site', {}, f.organization.id);
      const third = await f.store.createProject('Elsewhere', {}, f.organization.id);
      await f.store.setProjectMembership(second.id, { kind: 'user', userId: 'reviewer' }, 'maintainer');
      await f.store.setOrganizationMembership(f.organization.id, 'viewer', 'member');
      await f.store.setProjectMembership(f.project.id, { kind: 'user', userId: 'viewer' }, 'viewer');
      // App: a permission request; Site: a Status step; Elsewhere: a request nobody here lists; one task needs nothing.
      const requests = new PermissionRequests(f.store, f.organization.id);
      const permission = await requests.request({ taskId: f.task.id, projectId: f.project.id, role: 'developer', capabilities: ['task:read' as never],
        audience: ['user:reviewer'], recipients: ['user:reviewer'], reason: 'To read it', requestedBy: 'user:owner' });
      await f.event(f.task.id, 'permission.approval-requested', { requestId: permission.id, recipients: ['reviewer'] });
      const quiet = await f.make('Quiet');
      const site = await f.make('Site task', 'waiting', { projectId: second.id });
      await step(f, site.id, 'dns');
      const far = await f.make('Far', 'waiting', { projectId: third.id });
      await step(f, far.id, 'far');
      for (const id of [f.task.id, quiet.id, site.id, far.id]) await f.watch.refresh(id);

      const both = await f.store.taskNeedsIn({ projectIds: [f.project.id, second.id] });
      expect(Object.fromEntries(both)).toEqual({
        [f.task.id]: { kinds: ['permission'], open: 1, urgency: expect.any(Number) },
        [site.id]: { kinds: ['step'], open: 0, urgency: 1 },
      });
      expect([...(await f.store.taskNeedsIn({ projectIds: [second.id] })).keys()]).toEqual([site.id]);
      expect((await f.store.taskNeedsIn({ projectIds: [] })).size).toBe(0);
      expect([...(await f.store.taskNeedsIn({ organizationId: f.organization.id })).keys()].sort()).toEqual([f.task.id, site.id, far.id].sort());

      // KarmaxApi.searchTasks, with tokens as the gateway mints them.
      const authorization = f.authorization;
      const tokens = new TokenAuthority(f.store);
      const api = new KarmaxApi({ store: f.store, client: {} as never, taskQueue: 'test', tokens, authorization });
      onTestFinished(() => api.taskNeeds.close());
      const tokenFor = async (userId: string, projectId: string) => (await tokens.mintPrincipal(`user:${userId}`,
        await authorization.capabilitiesAsync(`user:${userId}`, projectId, f.organization.id), projectId, undefined, f.organization.id)).token;

      const maintainer = await api.searchTasks(await tokenFor('reviewer', f.project.id), f.project.id, '');
      expect(maintainer.tasks.map((task) => task.id)).toEqual(expect.arrayContaining([f.task.id, quiet.id]));
      expect(maintainer.needs).toEqual({ [f.task.id]: { kinds: ['permission'], open: 1, urgency: expect.any(Number) } });
      const siteList = await api.searchTasks(await tokenFor('reviewer', second.id), second.id, '');
      expect(siteList.needs).toEqual({ [site.id]: { kinds: ['step'], open: 0, urgency: 1 } });

      // A viewer (no task:edit) learns only that it needs someone.
      const viewer = await api.searchTasks(await tokenFor('viewer', f.project.id), f.project.id, '');
      expect(viewer.tasks.map((task) => task.id)).toContain(f.task.id);
      expect(viewer.needs).toEqual({ [f.task.id]: { kinds: [], open: 1, urgency: expect.any(Number) } });
      expect(viewer.needs![f.task.id]).toEqual(coarseNeeds(maintainer.needs![f.task.id]!));
    });
  });
});
