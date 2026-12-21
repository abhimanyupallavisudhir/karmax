import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ServiceConnections, type ConnectionBackend } from '../src/integrations/service-connections.js';
import { McpElicitations } from '../src/platform/mcp-elicitations.js';
import { createAutonomy } from '../src/platform/autonomy/index.js';
import { AppAutonomy } from '../src/platform/autonomy/apps.js';
import { setElicitationPolicy } from '../src/platform/elicitation-policy.js';
import { WAITING_META } from '../src/mcp/connections/elicit-call.js';
import { ELICITING_URL, startElicitingServer } from './helpers/eliciting-mcp-http.js';
import { ORG_PRESETS, PRESETS_ORDER, type Preset } from '../src/domain/autonomy.js';
import { AUTONOMY_KEY } from '../src/domain/autonomous-projects.js';

/**
 * A project's app accounts on decide() (phase 4, wiki features/autonomy § Organizations and projects): their tool calls
 * are the organization's and the project's tables at the tool's catalogue row (no person's table; the task's own field
 * does apply), and their questions take the account's answer policy as their own cell, never looser than the tables.
 * Its people (Project maintainers) decide what asks; the judge where the cell is Authorizer.
 */
const scopes = (org: string, project: string) => ({ org: { kind: 'organization' as const, id: org }, project: { kind: 'project' as const, id: project } });

describe('a project’s account’s tool calls', () => {
  let home: string, store: Store, service: ServiceConnections, backend: ConnectionBackend, elicitations: McpElicitations;
  let org: string, project: string, taskId: string, autonomy: ReturnType<typeof createAutonomy>;
  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'autonomy-org-apps-'));
    store = await Store.create(':memory:');
    const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    project = (await store.createProject('Project', {}, org)).id;
    taskId = (await store.createTask({ projectId: project, title: 'Mail', workflow: 'just-do', workflowVersion: '1',
      createdBy: { kind: 'user', userId: 'alice' }, params: { prompt: '' } })).id;
    backend = { catalog: vi.fn(async () => [{ slug: 'gmail', name: 'Gmail' }]),
      authorize: vi.fn(async () => ({ id: 'ca_1', url: 'https://connect.composio.dev/link/x' })),
      active: vi.fn(async () => true), session: vi.fn(async () => 'session'),
      tools: vi.fn(async () => []), execute: vi.fn(async () => ({ successful: true })), disconnect: vi.fn(async () => {}) };
    service = new ServiceConnections(store, broker, () => backend);
    await service.configure('key');
    elicitations = new McpElicitations({ store, broker, waitMs: 30, pollMs: 5 });
    autonomy = createAutonomy(store);
    service.elicitations = elicitations;
    service.autonomy = new AppAutonomy({ store, autonomy, elicitations: () => elicitations });
    await store.kvSet('service-connection:conn_shop', JSON.stringify({ id: 'conn_shop', organizationId: org, ownerProjectId: project, toolkit: 'gmail', label: 'Shop mail',
      projectIds: [project], status: 'active', accountId: 'ca_1', sessionId: 'session', revision: 'r1', createdAt: 1, updatedAt: 1 }));
  });
  afterEach(async () => { await store.close(); fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); });

  const set = async (scope: { kind: 'organization' | 'project' | 'user'; id: string }, preset: Preset) => {
    await autonomy.deps.tables.change(scope, (t) => ({ ...t, preset, cells: {} }), { by: 'user:alice', via: 'settings', mayLoosen: true });
    autonomy.deps.tables.forget(); autonomy.forgetTask();
  };
  const run = (tool: string, args: Record<string, unknown> = {}) => service.execute(org, 'conn_shop', taskId, project, tool, args) as Promise<any>;
  const tools = { read: 'GMAIL_FETCH_EMAILS', act: 'GMAIL_CREATE_EMAIL_DRAFT', sensitive: 'GMAIL_SEND_EMAIL' } as const;
  const args = { read: {}, act: { body: 'x' }, sensitive: { recipient_email: 'bob@example.com', subject: 'Hi', body: 'Hello' } };

  for (const surface of ['organization', 'project'] as const) {
    for (const preset of PRESETS_ORDER) {
      it(`${surface} ${preset}: each row as its table says (Do goes, else a card for the project’s people)`, async () => {
        await set(scopes(org, project)[surface === 'organization' ? 'org' : 'project'], preset);
        for (const row of ['read', 'act', 'sensitive'] as const) {
          const out = await run(tools[row], { ...args[row], n: `${surface}-${preset}-${row}` });
          if (ORG_PRESETS[preset][row] === 'do') expect(out, row).toMatchObject({ successful: true });
          else {
            const card = await elicitations.get(taskId, out._meta[WAITING_META].id);
            expect(card, row).toMatchObject({ status: 'open', deciders: { projectId: project }, policy: 'ask', autonomy: { row, shortcuts: [] } });
          }
        }
      });
    }
  }

  it('a payment tool with no amount (Stripe refund) under Money Do: the judge decides, else people — never straight to people when there is one (review #1460)', async () => {
    await store.kvSet('service-connection:conn_stripe', JSON.stringify({ id: 'conn_stripe', organizationId: org, ownerProjectId: project, toolkit: 'stripe', label: 'Shop Stripe',
      projectIds: [project], status: 'active', accountId: 'ca_1', sessionId: 'session', revision: 'r1', createdAt: 1, updatedAt: 1 }));
    const refund = (n: string) => service.execute(org, 'conn_stripe', taskId, project, 'STRIPE_CREATE_REFUND', { charge: n }) as Promise<any>;
    const card = async (out: any) => elicitations.get(taskId, out._meta[WAITING_META].id);
    expect(await card(await refund('ch_1'))).toMatchObject({ status: 'open', policy: 'ask', autonomy: { row: 'money', note: 'The amount isn’t known' } });
    autonomy = createAutonomy(store, { judgeOf: async () => 'task_judge' });
    service.autonomy = new AppAutonomy({ store, autonomy, elicitations: () => elicitations });
    expect(await card(await refund('ch_2'))).toMatchObject({ status: 'open', policy: 'avatar', autonomy: { row: 'money' } });
  });

  it('no table: as before (every call goes); a person’s own Careful changes nothing; the task’s own field does', async () => {
    await expect(run(tools.sensitive, args.sensitive)).resolves.toMatchObject({ successful: true });
    await set({ kind: 'user', id: 'alice' }, 'careful');
    await expect(run(tools.sensitive, { ...args.sensitive, subject: 'Two' })).resolves.toMatchObject({ successful: true });
    await store.patchTaskParams(taskId, { autonomy: 'careful' });
    autonomy.forgetTask();
    const out = await run(tools.act, args.act);
    expect(out._meta[WAITING_META].id).toBeTruthy();
  });

  it('a project is never looser than its organization: Full in the project, Careful in the organization asks', async () => {
    await set(scopes(org, project).org, 'careful');
    await set(scopes(org, project).project, 'full');
    expect((await run(tools.act, args.act))._meta[WAITING_META].id).toBeTruthy();
  });

  it('one card per call; allowed by the table, the call is in the log under the task’s person', async () => {
    await set(scopes(org, project).org, 'balanced');
    const first = await run(tools.sensitive, args.sensitive);
    const again = await run(tools.sensitive, args.sensitive);
    expect(again._meta[WAITING_META].id).toBe(first._meta[WAITING_META].id);
    expect((await elicitations.records(taskId)).filter((c) => c.status === 'open')).toHaveLength(1);
    await set(scopes(org, project).org, 'full');
    await expect(run(tools.sensitive, { ...args.sensitive, subject: 'Logged' })).resolves.toMatchObject({ successful: true });
    const log = await autonomy.deps.actions!.list('alice', { task: taskId });
    expect(log.actions).toEqual(expect.arrayContaining([expect.objectContaining({ surface: 'app', row: 'sensitive', what: 'Send email to bob@example.com in Gmail' })]));
  });
});

describe('a project’s account’s questions', () => {
  let home: string, store: Store, service: ServiceConnections, elicitations: McpElicitations, server: Awaited<ReturnType<typeof startElicitingServer>>;
  let org: string, project: string, taskId: string, autonomy: ReturnType<typeof createAutonomy>;
  let asked: number, judge: string | undefined;
  const result = (value: any) => JSON.parse(value.content[0].text);
  const execute = (tool: string, args: Record<string, unknown> = {}) => service.execute(org, 'conn_mail', taskId, project, tool, args, { role: 'do' }) as Promise<any>;
  const open = async () => {
    for (let i = 0; i < 200; i++) {
      const cards = (await elicitations.records(taskId)).filter((r) => r.status === 'open' && !r.waiting);
      if (cards.length) return cards.at(-1)!;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('No card appeared');
  };
  const set = async (scope: { kind: 'organization' | 'project'; id: string }, preset: Preset) => {
    await autonomy.deps.tables.change(scope, (t) => ({ ...t, preset, cells: {} }), { by: 'user:alice', via: 'settings', mayLoosen: true });
    autonomy.deps.tables.forget();
  };
  const policy = (value: 'auto' | 'ask' | 'avatar') => setElicitationPolicy(store, { connectionId: 'conn_mail', organizationId: org, policy: value, by: 'user:alice', from: 'ask' });
  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'autonomy-org-questions-'));
    store = await Store.create(':memory:');
    const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    project = (await store.createProject('Project', {}, org)).id;
    taskId = (await store.createTask({ projectId: project, title: 'Mail', workflow: 'just-do', workflowVersion: '1',
      createdBy: { kind: 'user', userId: 'alice' }, params: { prompt: '' } })).id;
    server = await startElicitingServer();
    asked = 0; judge = undefined;
    service = new ServiceConnections(store, broker, () => { throw new Error('Composio used'); });
    elicitations = new McpElicitations({ store, broker, pollMs: 20, waitMs: 5_000, emit: async (event) => { if (event.type === 'mcp.elicitation-requested') asked++; } });
    autonomy = createAutonomy(store, { judgeOf: async () => judge });
    service.elicitations = elicitations;
    service.autonomy = new AppAutonomy({ store, autonomy, elicitations: () => elicitations });
    await store.kvSet('service-connection:conn_mail', JSON.stringify({ id: 'conn_mail', organizationId: org, ownerProjectId: project, toolkit: 'mcp:mail', label: 'Mail',
      projectIds: [project], status: 'active', mcp: { type: 'http', url: ELICITING_URL, auth: 'none' }, revision: 'r1', createdAt: 1, updatedAt: 1 }));
  });
  afterEach(async () => { await server.close(); await store.close(); fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); });

  it('its answer policy unset, in a project that does not run itself: its people are asked, as before', async () => {
    const call = execute('archive_thread', { thread: 't1' });
    const card = await open();
    // The tables are no stricter than its policy: the policy routes it, read live, as before phase 4.
    expect(card).toMatchObject({ deciders: { projectId: project } });
    expect(card.autonomy).toBeUndefined();
    expect(await elicitations.policy(card)).toMatchObject({ policy: 'ask', set: false });
    await elicitations.answer(taskId, card.id, 'alice', 'decline').catch(() => undefined);
    await call.catch(() => undefined);
  });

  it('“Answer automatically” answers under the organization’s Full; the organization’s Careful caps it: people are asked', async () => {
    await policy('auto');
    expect(result(await execute('archive_thread', { thread: 't2' }))).toEqual({ action: 'accept', content: { confirm: true } });
    expect(asked).toBe(0);
    await set(scopes(org, project).org, 'careful');
    // (The call itself is Act: under Careful it asks first; approved, its question is the same intent.)
    const call = execute('archive_thread', { thread: 't3' });
    const card = await open();
    expect(card).toMatchObject({ autonomy: { row: 'act' }, policy: 'ask' });
    expect(JSON.stringify(await call)).toMatch(/Not done yet: Mail asked a project maintainer/);
  });

  it('a table stricter than its policy binds the question alone: an organization’s Ask on that app’s questions asks, its card the table’s', async () => {
    await policy('auto');
    await autonomy.deps.tables.change(scopes(org, project).org, (t) => ({ ...t, exceptions: [{ id: 'q', rows: '*', place: { kind: 'app', key: 'mcp:mail' }, cell: 'ask', kinds: ['answer'], at: 0, by: 'user:alice', via: 'profile' }] }),
      { by: 'user:alice', via: 'settings', mayLoosen: true });
    autonomy.deps.tables.forget();
    const call = execute('archive_thread', { thread: 't6' });
    const card = await open();
    expect(card).toMatchObject({ policy: 'ask', deciders: { projectId: project }, autonomy: { kind: 'answer', row: 'act', shortcuts: [] } });
    expect(JSON.stringify(await call)).toMatch(/Not done yet/);
  });

  it('a project that runs itself (its table Full): an unset answer policy is the judge’s, as before; its record alone says so before the migration', async () => {
    judge = 'task_judge';
    await store.kvSet(AUTONOMY_KEY(project), JSON.stringify({ scope: 'project', avatarTaskId: 'none', coordinatorTaskId: 'none', wikiPage: 'x', budget: null }));
    const before = execute('archive_thread', { thread: 't4' }).catch(() => undefined);
    const first = await open();
    expect(await elicitations.policy(first)).toMatchObject({ policy: 'avatar', set: false });
    await before;
    // Its table now says Balanced: it no longer runs itself, and people are asked.
    await set(scopes(org, project).project, 'balanced');
    const after = execute('archive_thread', { thread: 't5' }).catch(() => undefined);
    let card = await open();
    for (let i = 0; i < 100 && card.id === first.id; i++) { await new Promise((r) => setTimeout(r, 20)); card = await open(); }
    expect(await elicitations.policy(card)).toMatchObject({ policy: 'ask' });
    await after;
  });
});
