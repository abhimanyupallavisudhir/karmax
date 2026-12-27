import { afterEach, describe, expect, it } from 'vitest';
import { KarmaxBus } from '../src/contrib/bus.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { PermissionRequests } from '../src/platform/permission-requests.js';
import { AuthorizationRequests } from '../src/platform/authorization-requests.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { PersonDevices } from '../src/platform/person-devices.js';
import type { Store } from '../src/store/db.js';
import { storeBackends } from './helpers/store-backends.js';

/**
 * "It should always be possible for agents to withdraw requests of any form"
 * (the owner, 2026-12-27; wiki features/task-status § Withdrawing an ask).
 * One rule, one path: any agent working in a task — its main agent, its
 * Responder (also a fork of another task's agent, as #1601's was of the CEO),
 * its Reviewer, an agent called in — and the agent of the task that created
 * it may withdraw every open ask of the task, whichever of its agents asked
 * it. Each case asks one thing, withdraws it as one of them, and reads that it
 * is closed for the person asked: off their Status card and their inbox.
 */

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const step of cleanup.reverse()) await step(); cleanup = []; });

const ORG = 'org_personal';
const CAPS = ['task:read', 'task:conversation:message', 'task:escalate'] as any;
const DO_ACTIONS = [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }];
const PROMPT = { id: 'm0', role: 'user', text: 'Make the Profile page cleaner', ts: 1, author: 'user:owner', authorLabel: 'Ann' };
const DESIGN_FORM = '```form\n' + JSON.stringify({ title: 'Profile & Vault design', fields: [
  { name: 'decision', label: 'Build this design?', type: 'choice', options: ['Approve as shown', 'Rework'] }] }) + '\n```';

async function fixture(open: () => Promise<Store>, opts: { createdByPerson?: boolean } = {}) {
  const store = await open();
  cleanup.push(() => store.close());
  await store.claimPersonalOrganization('owner');
  store.connectUserNames(() => [{ id: 'owner', name: 'Ann' }]);
  const project = await store.createProject('Design');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'maintainer' });
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope(ORG), profileId: 'superadmin' });
  await store.setOrganizationMembership(ORG, 'dev', 'member');
  await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(project.id), profileId: 'developer' });
  const tokens = new TokenAuthority(store);
  const signals: unknown[][] = [];
  const client = { workflow: {
    getHandle: () => ({ signal: async (...args: unknown[]) => { signals.push(args); }, query: async () => undefined }),
    start: async () => ({}),
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, bus: new KarmaxBus() });
  const person = async (userId: string) => (await tokens.mintPrincipal(`user:${userId}`,
    await authorization.capabilities(`user:${userId}`, project.id, ORG), project.id, undefined, ORG)).token;
  const task = (title: string, extra: Record<string, unknown> = {}) => store.createTask({ projectId: project.id, title, workflow: 'software-dev',
    workflowVersion: '1.30.0', createdBy: { kind: 'user', userId: 'owner' }, params: { prompt: title, 'agent:do': { provider: 'mock' } } as any, ...extra } as any);
  // The CEO (a person's task), and the task its agent created — the task whose asks these are.
  const ceo = await task('CEO');
  const asking = await task('Cleaner Profile', opts.createdByPerson ? {} : { createdBy: { kind: 'task-agent', taskId: ceo.id, role: 'do' }, parentTaskId: ceo.id });
  const stranger = await task('Another task');
  const save = (over: Record<string, unknown> = {}) => store.saveView(asking.id, { taskId: asking.id, title: 'Cleaner Profile', workflow: 'software-dev',
    stage: 'do', status: 'active', messages: [PROMPT], actions: DO_ACTIONS, state: {}, updatedAt: Date.now(), ...over } as any);
  await save();
  const agent = async (taskId: string, participant: string, role = participant.replace(/-\d+$/, ''), principal = `task-agent:${taskId}`) =>
    (await tokens.mint({ taskId, profileId: role, role, participant, principal, projectId: project.id, organizationId: ORG,
      ceiling: CAPS, grantorCaps: CAPS })).token;
  return { store, api, tokens, project, ceo, asking, stranger, save, agent, person, signals };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Who withdraws: each agent working in the task, and its creator's agent. */
const WITHDRAWERS: Record<string, (f: Fixture) => Promise<string>> = {
  'main agent': (f) => f.agent(f.asking.id, 'do'),
  // A Responder that is a fork of the CEO's agent acts with its own authority, yet holds this task's token.
  'Responder (a fork of the CEO)': (f) => f.agent(f.asking.id, 'responder', 'responder', `task:${f.ceo.id}`),
  Reviewer: (f) => f.agent(f.asking.id, 'confirm-1', 'confirm'),
  'agent called in': (f) => f.agent(f.asking.id, 'agent-2', 'do'),
  "creator's agent": (f) => f.agent(f.ceo.id, 'do'),
};

/** An ask of each kind, raised as its own record and event (so the person's inbox lists it); returns its id. */
type Kind = { id: string; asker: string; seed(f: Fixture): Promise<void> };
const now = () => Date.now();
const raised = async (f: Fixture, type: string, payload: Record<string, unknown>) =>
  f.store.appendEvent({ taskId: f.asking.id, type, ts: now(), payload: { recipients: ['owner'], audience: ['user:owner'], ...payload } });
const connection = (f: Fixture, over: Record<string, unknown>) => f.store.kvSet(`service-connection:${over.id}`, JSON.stringify({ organizationId: ORG,
  toolkit: 'gmail', label: 'Gmail', projectIds: [f.project.id], taskId: f.asking.id, role: 'do', why: 'To read invoices', status: 'requested',
  createdAt: now(), updatedAt: now(), ...over }));
const elicitation = (f: Fixture, id: string, source: Record<string, unknown>, message: string) =>
  f.store.kvSet(`mcp-elicitation:${f.asking.id}:${id}`, JSON.stringify({ id, organizationId: ORG, projectId: f.project.id, taskId: f.asking.id,
    role: 'do', source, deciders: { userId: 'owner' }, request: { mode: 'form', message, requestedSchema: { type: 'object', properties: {} } },
    fingerprint: id, status: 'open', createdAt: now() }));

const KINDS: Record<string, Kind> = {
  // pause(needs_input): the main agent's question, the one its wait is on.
  'question (pause needs_input)': { id: 'question:ask-5', asker: 'main agent', seed: async (f) => {
    await f.save({ status: 'waiting', waitingFor: { kind: 'human', reason: 'input', detail: 'Which region?', participant: 'do' },
      messages: [PROMPT, { id: 'ask-5', role: 'agent', text: 'Which region?', ts: 10, asks: true }] });
    await raised(f, 'task.escalated', {});
  } },
  // A form in a final response — #1601's, posted by its Responder (a fork of the CEO).
  'form in a reply (by the Responder)': { id: 'form:responder-7:0', asker: 'Responder', seed: async (f) => {
    await f.save({ messages: [PROMPT, { id: 'responder-7', role: 'agent', participant: 'responder', text: `The design is ready.\n\n${DESIGN_FORM}`, ts: 10 }] });
    await raised(f, 'task.escalated', {});
  } },
  // escalate_to_human: asked of people by name.
  'escalate_to_human (by an agent called in)': { id: 'question:esc-3', asker: 'agent-2', seed: async (f) => {
    await f.save({ messages: [PROMPT, { id: 'esc-3', role: 'agent', participant: 'agent-2', text: 'Ann, may we drop the Billing pane?', ts: 10, asks: true,
      people: ['user:owner'] }] });
    await raised(f, 'task.escalated', {});
  } },
  permission: { id: 'permission:*', asker: 'main agent', seed: async (f) => {
    const request = await new PermissionRequests(f.store, ORG).request({ taskId: f.asking.id, projectId: f.project.id, role: 'do',
      capabilities: ['github:actions:write'] as any, audience: ['@creator'], recipients: ['owner'], reason: 'To re-run CI', requestedBy: `task-agent:${f.asking.id}:do` });
    await raised(f, 'permission.approval-requested', { requestId: request.id });
  } },
  // The task's own authorization (a Reviewer asked for it to merge).
  authorization: { id: 'authorization:*', asker: 'Reviewer', seed: async (f) => {
    const request = await new AuthorizationRequests(f.store, ORG).request({ target: { kind: 'task', taskId: f.asking.id }, projectId: f.project.id,
      authorization: { level: 'maintainer', scope: 'projects', projectIds: [f.project.id] } as any, capabilities: [], missingCapabilities: [],
      audience: ['@creator'], recipients: ['owner'], reason: 'To merge', requestedBy: `task-agent:${f.asking.id}:confirm` } as any);
    await raised(f, 'authorization.approval-requested', { requestId: request.id });
  } },
  'vault credential': { id: 'credential:*', asker: 'main agent', seed: async (f) => {
    const request = await new VaultItems(f.store, undefined, undefined, ORG).request({ taskId: f.asking.id, projectId: f.project.id, caps: [],
      itemId: 'deploy-key', why: 'To deploy' });
    await raised(f, 'credential.approval-requested', { requestId: (request as any).id ?? (request as any).requestId });
  } },
  // A fill-in card: no item matched, so the person is asked to fill one in.
  'vault credential (fill-in card)': { id: 'credential:*', asker: 'Responder', seed: async (f) => {
    const request = await new VaultItems(f.store, undefined, undefined, ORG).request({ taskId: f.asking.id, projectId: f.project.id, caps: [],
      domain: 'fly.io', why: 'To sign in to Fly.io', wants: { type: 'api-key', label: 'Fly.io API token', envVar: 'FLY_API_TOKEN' } as any });
    await raised(f, 'credential.approval-requested', { requestId: (request as any).id ?? (request as any).requestId });
  } },
  'app connection': { id: 'connection:conn_new', asker: 'main agent', seed: async (f) => {
    await connection(f, { id: 'conn_new' });
    await raised(f, 'connection.requested', { requestId: 'conn_new' });
  } },
  // A person's own account, while they are signing in (refused before: "Someone is signing in to it now").
  'own app account, mid sign-in': { id: 'account:conn_mine', asker: 'main agent', seed: async (f) => {
    await connection(f, { id: 'conn_mine', ownerId: 'owner', reconnects: 'conn_old', status: 'connecting' });
    await raised(f, 'connection.requested', { requestId: 'conn_mine' });
  } },
  "project's app account": { id: 'project-account:conn_project', asker: 'main agent', seed: async (f) => {
    await connection(f, { id: 'conn_project', ownerProjectId: f.project.id });
    await raised(f, 'connection.requested', { requestId: 'conn_project' });
  } },
  'GitHub repository access': { id: 'repository-access:racc_1', asker: 'main agent', seed: async (f) => {
    await f.store.kvSet(`repository-access:request:${ORG}:${f.asking.id}:racc_1`, JSON.stringify({ id: 'racc_1', type: 'repository-access',
      organizationId: ORG, taskId: f.asking.id, projectId: f.project.id, repositoryId: 'repo', slug: 'acme/site', userId: 'dev', login: 'dev-gh',
      role: 'push', approvers: [{ userId: 'owner', login: 'ann-gh' }], recipients: ['owner'], status: 'pending', createdAt: now() }));
    await raised(f, 'repository-access.approval-requested', { requestId: 'racc_1' });
  } },
  'spend (before any card fill)': { id: 'spend:*', asker: 'main agent', seed: async (f) => {
    const request = await f.store.createPaymentSpendRequest({ organizationId: ORG, projectId: f.project.id, taskId: f.asking.id, amount: 1200,
      currency: 'USD', merchant: 'Fly.io', why: 'A bigger machine', status: 'pending_approval' });
    await raised(f, 'spend.approval-requested', { requestId: request.id });
  } },
  // A payment its agent reported the merchant never charged: taking the report back keeps it as charged.
  'spend (a payment reported failed)': { id: 'spend:*', asker: 'main agent', seed: async (f) => {
    const request = await f.store.createPaymentSpendRequest({ organizationId: ORG, projectId: f.project.id, taskId: f.asking.id, amount: 1200,
      currency: 'USD', merchant: 'Fly.io', why: 'A bigger machine', status: 'settled', resolvedBy: 'user:owner' } as any);
    await f.store.kvSet(`spend-fill-report:${request.id}`, JSON.stringify({ by: `task-agent:${f.asking.id}`, at: now(), reason: 'The checkout said declined' }));
    await raised(f, 'spend.approval-requested', { requestId: request.id });
  } },
  'browsing through a person\'s computer': { id: 'relay:rrq_1', asker: 'main agent', seed: async (f) => {
    await f.store.kvSet('relay:request:rrq_1', JSON.stringify({ id: 'rrq_1', taskId: f.asking.id, projectId: f.project.id, organizationId: ORG,
      owner: 'owner', requester: 'owner', why: 'The shop blocks cloud servers', status: 'pending', createdAt: now(), updatedAt: now() }));
    await raised(f, 'relay.approval-requested', { requestId: 'rrq_1', ownerUserId: 'owner' });
  } },
  'environment change': { id: 'environment:env_1', asker: 'main agent', seed: async (f) => {
    await f.store.kvSet(`environment-change:${f.asking.id}:env_1`, JSON.stringify({ id: 'env_1', taskId: f.asking.id, projectId: f.project.id,
      organizationId: ORG, change: { setup: ['apt-get install -y texlive'] }, before: { setup: [] }, checks: [], checkState: 'passed',
      via: 'approval', status: 'pending', audience: ['user:owner'], createdAt: now(), updatedAt: now() }));
    await raised(f, 'environment.approval-requested', { requestId: 'env_1' });
  } },
  // An app's question during a tool call (refused before: "An app asked this, not you").
  "an app's question": { id: 'elicitation:el_app', asker: 'main agent', seed: async (f) => {
    await elicitation(f, 'el_app', { kind: 'account', connectionId: 'conn_mine', label: 'Gmail', server: 'gmailmcp.googleapis.com' },
      'Create a filter for mail from github.com?');
    await raised(f, 'mcp.elicitation-requested', { requestId: 'el_app' });
  } },
  // A card in the person's own browser.
  "a person's browser card": { id: 'elicitation:el_browser', asker: 'agent-2', seed: async (f) => {
    await elicitation(f, 'el_browser', { kind: 'browser', connectionId: 'browser:owner', label: 'Your browser', server: 'browser' },
      'Click “Publish” on chrome.google.com in your browser?');
    await raised(f, 'mcp.elicitation-requested', { requestId: 'el_browser' });
  } },
  // A Needs-you step an agent put on the card (one the creator's agent added too).
  'Status card Needs-you step': { id: 'dns-step', asker: 'main agent', seed: async (f) => {
    await f.api.addTodo(await f.agent(f.asking.id, 'do'), f.asking.id, { id: 'dns-step', title: 'Add the DNS record', section: 'you',
      body: 'At one.com, add a TXT record `_tavya` with the value shown.' } as any);
  } },
  "Status card Needs-you step (added by the creator's agent)": { id: 'card-step', asker: 'CEO', seed: async (f) => {
    await f.api.addTodo(await f.agent(f.ceo.id, 'do'), f.asking.id, { id: 'card-step', title: 'Verify the domain', section: 'you',
      body: 'Open Google Search Console and click Verify.' } as any);
  } },
};

/** The ask's id as the person's card lists it (`kind:*` names the one request of that kind). */
async function itemOf(f: Fixture, kind: Kind) {
  const items = (await f.api.listTodos(await f.person('owner'), f.asking.id)).items;
  const [prefix] = kind.id.split(':');
  return items.find((item) => kind.id.endsWith(':*') ? item.kind === prefix : item.id === kind.id);
}
const open = (item: any) => !!item && !item.done && !item.dismissed && !item.replaced && !item.withdrawn && item.status !== 'dropped' && item.open !== false;
const inboxRows = async (f: Fixture) => (await f.store.listInbox('owner', ORG))
  .filter((row: any) => row.taskId === f.asking.id && ['approval-requested', 'escalated'].includes(row.kind));

describe.each(storeBackends)('withdraw_ask: every ask of a task, by any of its agents ($name)', ({ open: openStore }) => {
  for (const [kindName, kind] of Object.entries(KINDS)) {
    it(`${kindName}: each of its agents and its creator's agent withdraw it; it closes everywhere`, async () => {
      for (const [who, tokenOf] of Object.entries(WITHDRAWERS)) {
        const f = await fixture(openStore);
        await kind.seed(f);
        const item = await itemOf(f, kind);
        expect(open(item), `${kindName}: asked`).toBe(true);
        const steps = kind.id.includes(':');
        if (steps) expect((await inboxRows(f)).length, `${kindName}: in the person's inbox`).toBeGreaterThan(0);
        const withdrawn = await f.api.withdrawAsk(await tokenOf(f), item!.id, { reason: 'Not needed after all',
          ...(who === "creator's agent" ? { task: f.asking.id } : {}) });
        expect(withdrawn.id, `${kindName} by ${who}`).toBe(item!.id);
        expect(open(await itemOf(f, kind)), `${kindName} by ${who}: still open on the card`).toBe(false);
        expect(await inboxRows(f), `${kindName} by ${who}: still in the inbox`).toEqual([]);
        // Said again, it is answered as it is now: closed.
        expect(open(await f.api.withdrawAsk(await tokenOf(f), item!.id, who === "creator's agent" ? { task: f.asking.id } : {})), `${kindName} by ${who}: again`).toBe(false);
      }
    });
  }

  it('refuses everyone else: another task\'s agent, a person who did not create the task', async () => {
    const f = await fixture(openStore);
    await KINDS['form in a reply (by the Responder)']!.seed(f);
    await expect(f.api.withdrawAsk(await f.agent(f.stranger.id, 'do'), 'form:responder-7:0', { task: f.asking.id }))
      .rejects.toThrow(/Only the task's own agents, or whoever created it/);
    // Its own task's id, without task_id: no such ask there.
    await expect(f.api.withdrawAsk(await f.agent(f.stranger.id, 'do'), 'form:responder-7:0')).rejects.toThrow(/no question or request/);
    // The person the CEO acts for did not create this task (the CEO's agent did): they answer or put it aside instead.
    await expect(f.api.withdrawAsk(await f.person('owner'), 'form:responder-7:0', { task: f.asking.id }))
      .rejects.toThrow(/Only the task's own agents, or whoever created it/);
    await expect(f.api.withdrawAsk(await f.person('owner'), 'form:responder-7:0')).rejects.toThrow(/Name the task/);
    expect(open(await itemOf(f, KINDS['form in a reply (by the Responder)']!))).toBe(true);
  });

  it('the person who created a task withdraws its asks too, as its creator\'s agent does', async () => {
    const f = await fixture(openStore);
    await KINDS.permission!.seed(f);
    await f.store.saveView(f.ceo.id, { taskId: f.ceo.id, title: 'CEO', workflow: 'software-dev', stage: 'do', status: 'active',
      messages: [{ id: 'q1', role: 'agent', text: 'Which org?', ts: 5, asks: true }], actions: DO_ACTIONS, state: {}, updatedAt: Date.now() } as any);
    const withdrawn = await f.api.withdrawAsk(await f.person('owner'), 'question:q1', { task: f.ceo.id, reason: 'I set it myself' });
    expect(withdrawn).toMatchObject({ withdrawn: { by: 'user:owner', byLabel: 'Ann', reason: 'I set it myself' } });
  });

  it('a question withdrawn by another agent: the asker\'s pause ends, and the creator\'s withdrawal is named on the card', async () => {
    const f = await fixture(openStore);
    await KINDS['question (pause needs_input)']!.seed(f);
    const item = await f.api.withdrawAsk(await f.agent(f.ceo.id, 'do'), 'question:ask-5', { task: f.asking.id, reason: 'I decided: EU' });
    expect(item.withdrawn).toMatchObject({ by: `task:${f.ceo.id}`, reason: 'I decided: EU' });
    // The main agent, paused on it, is told at once: nobody will answer it.
    const told = f.signals.filter(([signal]) => signal === 'followUp');
    expect(told.at(-1)?.[2]).toBe('do');
    expect(String((told.at(-1)?.[1] as any)?.text)).toMatch(/withdrew your question "Which region\?": I decided: EU\. Nobody will answer it/);
  });

  it('withdraw_permission_request is the same path: any request id of the task, by any of its agents', async () => {
    const f = await fixture(openStore);
    await KINDS['vault credential']!.seed(f);
    const item = await itemOf(f, KINDS['vault credential']!);
    // Agents passed a vault request's id to it (2 of the 12 refusals on tavya.io, Nov–Dec 2026).
    const withdrawn = await f.api.withdrawPermissionRequest(await f.agent(f.asking.id, 'responder'), { requestId: item!.requestId! });
    expect(withdrawn).toMatchObject({ id: item!.id, open: false });
    expect(open(await itemOf(f, KINDS['vault credential']!))).toBe(false);
  });

  it('a person\'s step to turn their device on: the task leaves it, and it closes once no task waits on it', async () => {
    const f = await fixture(openStore);
    const devices = new PersonDevices({ store: f.store, wake: async () => {} });
    f.api.setPersonDevices(devices);
    await devices.ask({ user: 'owner', kind: 'browser' }, f.asking.id, { explicit: true });
    expect(await devices.openAsk('owner', 'browser')).toBeDefined();
    const item = await f.api.withdrawAsk(await f.agent(f.asking.id, 'agent-2', 'do'), 'device:browser', { reason: 'Done in the cloud browser' });
    expect(item).toMatchObject({ id: 'device:browser', open: false, withdrawn: { reason: 'Done in the cloud browser' } });
    expect(await devices.openAsk('owner', 'browser')).toBeUndefined();
    expect(await devices.waitingFor(f.asking.id)).toEqual([]);
    // Its Do wait parked on the step looks again at once, and goes on without it.
    expect(f.signals.map(([name]) => name)).toContain('connectionsChanged');
  });

  // tavya-error 30025cdc780b9978 (admin-docs #13): the person put the task's
  // wait aside (Not now), the agent was told to carry on, and the device step
  // still held the task in Do as before, with only Cancel offered.
  it('Not now on the wait of a task parked on a person\'s device step: the task stops waiting on it, other tasks keep it', async () => {
    const f = await fixture(openStore);
    const devices = new PersonDevices({ store: f.store, wake: async () => {} });
    f.api.setPersonDevices(devices);
    await devices.ask({ user: 'owner', kind: 'browser', minVersion: '1.3.0' }, f.stranger.id, { explicit: true });
    await devices.ask({ user: 'owner', kind: 'browser', minVersion: '1.3.0' }, f.asking.id, { explicit: true });
    const [held] = await devices.asksFor(f.asking.id);
    const detail = `Waiting for Ann: ${held!.ask.title}. This task resumes by itself once their browser is back.`;
    await f.save({ status: 'waiting', waitingFor: { kind: 'human', reason: 'request', detail } });
    const owner = await f.person('owner');
    const wait = (await f.api.listTodos(owner, f.asking.id)).items.find((item) => item.wait);
    expect(wait).toMatchObject({ id: 'question:wait', dismiss: 'not-now' });
    await f.api.dismissTodo(owner, f.asking.id, wait!.id);
    // The wait no longer holds it: core.pendingRelayAsk answers null.
    expect(await devices.asksFor(f.asking.id)).toEqual([]);
    expect(await devices.waitingFor(f.asking.id)).toEqual([]);
    expect(f.signals.map(([name]) => name)).toContain('connectionsChanged');
    // Put aside on this task's card, not on the step: another task waiting on it still does.
    expect((await devices.openAsk('owner', 'browser'))?.tasks.map((t) => t.taskId)).toEqual([f.stranger.id]);
    expect(await devices.asksFor(f.stranger.id)).toHaveLength(1);
  });

  it('not asks to withdraw: an error tavya holds the task on, and a person\'s own step', async () => {
    const f = await fixture(openStore);
    await f.save({ status: 'waiting', waitingFor: { kind: 'human', reason: 'error', detail: 'The deploy keeps failing.' } });
    await expect(f.api.withdrawAsk(await f.agent(f.asking.id, 'do'), 'question:wait')).rejects.toThrow(/holding the task on an error/);
    await f.api.addTodo(await f.person('owner'), f.asking.id, { id: 'mine', title: 'Call the bank', section: 'you' } as any);
    await expect(f.api.withdrawAsk(await f.agent(f.asking.id, 'do'), 'mine')).rejects.toThrow(/a person added for themselves/);
  });
});

describe.each(storeBackends)('Status card: agents keep each other\'s items current (#1601) ($name)', ({ open: openStore }) => {
  it('a fork of the CEO working as another task\'s Responder edits the CEO\'s own item; a person\'s words stay theirs', async () => {
    const f = await fixture(openStore);
    const ceoAgent = await f.agent(f.ceo.id, 'do');
    await f.api.addTodo(ceoAgent, f.ceo.id, { id: 'profile-cleanup', title: 'Cleaner Profile and Settings → Vault and payments', section: 'work', status: 'working' } as any);
    // #1601's Responder (a fork of the CEO) holds #1601's token: on the CEO's card it is another task's agent.
    const fork = await f.agent(f.asking.id, 'responder', 'responder', `task:${f.ceo.id}`);
    const item = await f.api.updateTodo(fork, f.ceo.id, 'profile-cleanup', { body: 'Design ready: waits on the owner\'s approval (#1601).', status: 'blocked',
      note: 'Owner approves the design' } as any);
    expect(item).toMatchObject({ body: 'Design ready: waits on the owner\'s approval (#1601).', status: 'blocked' });
    // A person's item: its words are theirs, whoever edits.
    await f.api.addTodo(await f.person('owner'), f.ceo.id, { id: 'ann', title: 'Ask the accountant', section: 'work' } as any);
    await expect(f.api.updateTodo(ceoAgent, f.ceo.id, 'ann', { title: 'Ask the bank' } as any)).rejects.toThrow(/only whoever added "Ask the accountant" may edit it/);
    await expect(f.api.updateTodo(await f.person('owner'), f.ceo.id, 'profile-cleanup', { title: 'Mine now' } as any))
      .rejects.toThrow(/only whoever added .* may edit it/);
    // …and an agent's item is any agent's to delete.
    await f.api.deleteTodo(fork, f.ceo.id, 'profile-cleanup');
    expect((await f.api.listTodos(ceoAgent, f.ceo.id)).items.some((i) => i.id === 'profile-cleanup')).toBe(false);
  });
});

// admin-docs #13 (tavya-error 30025cdc780b9978, rep_eba82f51de294ea2): its agent
// asked the owner's browser for a saved login, which needed the tavya extension
// 1.3.0 ("Update the tavya extension", a step shared with another task). The work
// was then done another way and open_pr called three times, yet the task stayed
// in Do on that step: the owner had put the wait aside (Not now, recorded by the
// release before as a dismissal that hid the wait without leaving the step), the
// agent's get_task mid-turn showed no wait, and withdraw_ask found nothing.
describe.each(storeBackends)('a device step nobody can see never holds a task (admin-docs #13) ($name)', ({ open: openStore }) => {
  const step = (f: Fixture) => async () => {
    const { makeCoreActivities } = await import('../src/activities/core.js');
    const { ProfileResolver } = await import('../src/agent/profiles.js');
    return makeCoreActivities({ store: f.store, worlds: {} as any, adapters: new Map(), profiles: new ProfileResolver(f.store, 'mock') });
  };
  const asked = async (f: Fixture) => {
    const devices = new PersonDevices({ store: f.store, wake: async () => {}, nudge: async (taskId) => { await f.api.connectionsChanged(taskId); } });
    f.api.setPersonDevices(devices);
    // Another task (#1566 then) is on the owner's step first; this one joins it.
    await devices.ask({ user: 'owner', kind: 'browser', minVersion: '1.3.0', feature: 'fill_credential' }, f.stranger.id, { explicit: true, cause: 'too-old' });
    await devices.ask({ user: 'owner', kind: 'browser', minVersion: '1.3.0', feature: 'fill_credential' }, f.asking.id, { explicit: true, cause: 'too-old' });
    return devices;
  };

  it('the exact sequence: asked, put aside before this fix, open_pr — the step no longer holds it, and every face of it agrees', async () => {
    const f = await fixture(openStore);
    const devices = await asked(f);
    const core = await (step(f))();
    // A turn that ended needing the browser: the step holds the task, and says so.
    const held = await core.pendingRelayAsk(f.asking.id, { autoAsk: true });
    expect(held?.detail).toBe('Waiting for Ann: Update the tavya extension. This task resumes by itself once their browser is back.');
    await f.save({ status: 'waiting', waitingFor: { kind: 'human', reason: 'request', detail: held!.detail } });

    // The agent mid-turn (it works another way): its get_task names the step that will hold it, and its id.
    await f.save({ status: 'active' });
    const agent = await f.agent(f.asking.id, 'do');
    const working = await f.api.getTaskView(agent, f.asking.id);
    expect(working?.waitingFor).toBeUndefined();
    expect(working?.deviceSteps).toEqual([{ id: 'device:browser', title: 'Update the tavya extension', person: 'Ann' }]);
    // A wrong id names it among the open ones.
    await expect(f.api.withdrawAsk(agent, 'device:computer')).resolves.toMatchObject({ open: false });
    await expect(f.api.withdrawAsk(agent, 'question:old')).rejects.toThrow(/its open ones: .*device:browser/);

    // The owner's Not now on the task's wait, as the release before recorded it: the wait hidden, the step kept.
    await f.store.kvSet(`todo-asks-dismissed:${f.asking.id}`, JSON.stringify({
      items: { 'question:wait': { by: 'user:owner', at: Date.now() } }, waits: [`${held!.detail}|`] }));
    await f.save({ status: 'waiting', waitingFor: { kind: 'human', reason: 'request', detail: held!.detail } });
    const owner = await f.person('owner');
    const hidden = (await f.api.listTodos(owner, f.asking.id)).items.find((item) => item.id === 'question:wait');
    expect(hidden?.open ?? false).toBe(false);
    expect(await devices.asksFor(f.asking.id)).toHaveLength(1);

    // Do looks again (after the turn, or at the boot nudge): a wait its person put aside holds no more.
    expect(await core.pendingRelayAsk(f.asking.id)).toBeNull();
    expect(await devices.asksFor(f.asking.id)).toEqual([]);
    expect(await devices.waitingFor(f.asking.id)).toEqual([]);
    const left = (await f.store.eventsOfType(f.asking.id, 'person-device.left')).map((event) => event.payload);
    expect(left).toEqual([expect.objectContaining({ reason: 'put-aside', ended: 1, steps: ['Update the tavya extension'] })]);
    // Only this task's part: the other task still waits on the owner's step.
    expect((await devices.openAsk('owner', 'browser'))?.tasks.map((t) => t.taskId)).toEqual([f.stranger.id]);
    expect(await devices.asksFor(f.stranger.id)).toHaveLength(1);
    await f.save({ status: 'active' });
    expect((await f.api.getTaskView(agent, f.asking.id))?.deviceSteps).toBeUndefined();
  });

  it('open_pr from a task whose only hold is a device step: Do leaves the step and nothing holds it', async () => {
    const f = await fixture(openStore);
    const devices = await asked(f);
    const core = await (step(f))();
    expect(await core.pendingRelayAsk(f.asking.id)).not.toBeNull();
    expect(await core.pendingRelayAsk(f.asking.id, { leave: true })).toBeNull();
    expect(await core.pendingRelayAsk(f.asking.id)).toBeNull();
    expect((await f.store.eventsOfType(f.asking.id, 'person-device.left')).map((event) => event.payload))
      .toEqual([expect.objectContaining({ reason: 'finished', steps: ['Update the tavya extension'] })]);
    expect(await devices.asksFor(f.stranger.id)).toHaveLength(1);
  });

  it('withdraw_ask under the id the Needs-you list shows (question:wait) leaves the step, and the parked wait looks again', async () => {
    const f = await fixture(openStore);
    const devices = await asked(f);
    const core = await (step(f))();
    const held = await core.pendingRelayAsk(f.asking.id);
    await f.save({ status: 'waiting', waitingFor: { kind: 'human', reason: 'request', detail: held!.detail } });
    // Another task's agent (the CEO's, which created it) withdraws what the card shows.
    const ceo = await f.agent(f.ceo.id, 'do');
    const owner = await f.person('owner');
    expect((await f.api.listTodos(owner, f.asking.id)).items.find((item) => item.wait)).toMatchObject({ id: 'question:wait' });
    f.signals.length = 0;
    await expect(f.api.withdrawAsk(ceo, 'question:wait', { task: f.asking.id, reason: 'Done in tavya\'s browser' })).resolves.toMatchObject({ open: false });
    expect(await devices.asksFor(f.asking.id)).toEqual([]);
    expect(await core.pendingRelayAsk(f.asking.id)).toBeNull();
    expect(f.signals.map(([name]) => name)).toContain('connectionsChanged');
    expect(await devices.asksFor(f.stranger.id)).toHaveLength(1);
  });

  it('after a deploy, every live task on a step is told to look again once (a Do wait parked under the release before moves on)', async () => {
    const f = await fixture(openStore);
    const nudged: string[] = [];
    const devices = new PersonDevices({ store: f.store, wake: async () => {}, nudge: async (taskId) => { nudged.push(taskId); } });
    await devices.ask({ user: 'owner', kind: 'browser', minVersion: '1.3.0' }, f.stranger.id, { explicit: true });
    await devices.ask({ user: 'owner', kind: 'browser', minVersion: '1.3.0' }, f.asking.id, { explicit: true });
    await f.store.saveView(f.stranger.id, { taskId: f.stranger.id, title: 'Another task', workflow: 'software-dev', stage: 'do', status: 'cancelled',
      messages: [], actions: [], state: {}, updatedAt: Date.now() } as any);
    expect(await devices.nudgeListed()).toBe(1);
    expect(nudged).toEqual([f.asking.id]);
  });
});
