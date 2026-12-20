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
import { WAITING_META } from '../src/mcp/connections/elicit-call.js';
import { ELICITING_URL, startElicitingServer } from './helpers/eliciting-mcp-http.js';
import type { Preset } from '../src/domain/autonomy.js';

/**
 * Connected apps on decide() (wiki features/autonomy § Apps): a person's
 * account's tool calls are judged by their table at the tool's catalogue row,
 * through ServiceConnections.execute — Gmail's send asks under Balanced, not
 * under Full; a read never asks; one card per call; a no refuses.
 */
describe('execute_connection_tool on decide()', () => {
  let home: string, store: Store, service: ServiceConnections, backend: ConnectionBackend, elicitations: McpElicitations;
  let org: string, project: string, taskId: string, autonomy: ReturnType<typeof createAutonomy>;
  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'autonomy-apps-'));
    store = await Store.create(':memory:');
    const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    project = (await store.createProject('Project', {}, org)).id;
    taskId = (await store.createTask({ projectId: project, title: 'Mail', workflow: 'just-do', workflowVersion: '1',
      createdBy: { kind: 'user', userId: 'alice' }, params: { prompt: '' } })).id;
    backend = { catalog: vi.fn(async () => [{ slug: 'gmail', name: 'Gmail' }]),
      authorize: vi.fn(async () => ({ id: 'ca_1', url: 'https://connect.composio.dev/link/x' })),
      active: vi.fn(async () => false), session: vi.fn(async () => 'session'),
      tools: vi.fn(async () => []), execute: vi.fn(async () => ({ successful: true })), disconnect: vi.fn(async () => {}) };
    service = new ServiceConnections(store, broker, () => backend);
    await service.configure('key');
    elicitations = new McpElicitations({ store, broker, waitMs: 30, pollMs: 5 });
    autonomy = createAutonomy(store);
    service.elicitations = elicitations;
    service.autonomy = new AppAutonomy({ store, autonomy, elicitations: () => elicitations });
  });
  afterEach(async () => { await store.close(); fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); });

  async function gmail() {
    const request = await service.request(org, 'gmail', taskId, 'do', 'Send mail');
    const result = await service.connect(org, 'alice', { id: request.id });
    vi.mocked(backend.active).mockResolvedValue(true);
    await service.refresh(org, request.id);
    return result.connection.id;
  }
  const preset = (p: Preset) => autonomy.deps.tables.change({ kind: 'user', id: 'alice' }, (t) => ({ ...t, preset: p, cells: {} }), { by: 'user:alice', via: 'profile', mayLoosen: true });
  const send = { recipient_email: 'bob@example.com', subject: 'Hi', body: 'Hello' };

  it('Gmail send asks under Balanced (one card, its model and recipients) and does not under Full', async () => {
    const id = await gmail();
    const waiting = await service.execute(org, id, taskId, project, 'GMAIL_SEND_EMAIL', send) as { _meta?: Record<string, { id: string }> };
    expect(backend.execute).not.toHaveBeenCalled();
    const cardId = waiting._meta?.[WAITING_META]?.id;
    expect(cardId).toBeTruthy();
    const card = await elicitations.get(taskId, cardId!);
    expect(card).toMatchObject({ status: 'open', deciders: { userId: 'alice' }, policy: 'ask', source: { kind: 'account', label: 'Gmail' },
      autonomy: { row: 'sensitive', kind: 'send', place: { kind: 'app', key: 'gmail' }, what: 'Send email to bob@example.com in Gmail' } });
    expect(card!.autonomy!.shortcuts.map((s) => s.label)).toEqual(['Always allow this in Gmail', 'Sensitive places: always allow', 'Delegated needs an Authorizer · Choose…']);
    // The same call again finds the same card: one card per intent.
    const again = await service.execute(org, id, taskId, project, 'GMAIL_SEND_EMAIL', send) as { _meta?: Record<string, { id: string }> };
    expect(again._meta?.[WAITING_META]?.id).toBe(cardId);
    expect((await elicitations.records(taskId)).filter((c) => c.status === 'open')).toHaveLength(1);
    // Allowed once: the repeat goes through, once.
    await elicitations.answer(taskId, cardId!, 'alice', 'accept', {});
    await expect(service.execute(org, id, taskId, project, 'GMAIL_SEND_EMAIL', send)).resolves.toMatchObject({ successful: true });
    expect(backend.execute).toHaveBeenCalledTimes(1);

    await preset('full');
    autonomy.deps.tables.forget();
    await expect(service.execute(org, id, taskId, project, 'GMAIL_SEND_EMAIL', { ...send, subject: 'Again' })).resolves.toMatchObject({ successful: true });
    expect(backend.execute).toHaveBeenCalledTimes(2);
  });

  it('a read never asks; Careful asks before an ordinary write; a no refuses the call', async () => {
    const id = await gmail();
    await expect(service.execute(org, id, taskId, project, 'GMAIL_FETCH_EMAILS', {})).resolves.toMatchObject({ successful: true });
    await preset('careful');
    const waiting = await service.execute(org, id, taskId, project, 'GMAIL_CREATE_EMAIL_DRAFT', { body: 'x' }) as { _meta?: Record<string, { id: string }> };
    const cardId = waiting._meta![WAITING_META]!.id;
    expect((await elicitations.get(taskId, cardId))?.autonomy?.row).toBe('act');
    await elicitations.answer(taskId, cardId, 'alice', 'decline');
    await expect(service.execute(org, id, taskId, project, 'GMAIL_CREATE_EMAIL_DRAFT', { body: 'x' })).rejects.toThrow(/said no/);
    expect(backend.execute).toHaveBeenCalledTimes(1);
  });

  it('a task acting for nobody (a system’s, a trigger’s) is never the owner’s own: lent, it asks the owner, even under Full', async () => {
    const id = await gmail();
    await service.share(org, id, 'alice', [project]);
    await preset('full');
    autonomy.deps.tables.forget();
    const nobody = (await store.createTask({ projectId: project, title: 'Nightly', workflow: 'just-do', workflowVersion: '1',
      createdBy: { kind: 'system', principal: 'system:trigger' }, params: { prompt: '' } })).id;
    for (const [tool, args] of [['GMAIL_FETCH_EMAILS', {}], ['GMAIL_SEND_EMAIL', send]] as const) {
      const waiting = await service.execute(org, id, nobody, project, tool, args) as { _meta?: Record<string, { id: string }> };
      const card = await elicitations.get(nobody, waiting._meta?.[WAITING_META]?.id ?? '');
      expect(card, tool).toMatchObject({ status: 'open', deciders: { userId: 'alice' }, autonomy: { row: 'lending' } });
    }
    expect(backend.execute).not.toHaveBeenCalled();
    // Their own task under Full: both go.
    await expect(service.execute(org, id, taskId, project, 'GMAIL_FETCH_EMAILS', {})).resolves.toMatchObject({ successful: true });
  });

  it('a task stricter than its person asks although the person is on Full', async () => {
    const id = await gmail();
    await preset('full');
    await store.updateTaskParams(taskId, { prompt: '', autonomy: 'careful' } as never);
    autonomy.forgetTask();
    const waiting = await service.execute(org, id, taskId, project, 'GMAIL_CREATE_EMAIL_DRAFT', {}) as { _meta?: Record<string, { id: string }> };
    expect(waiting._meta?.[WAITING_META]?.id).toBeTruthy();
  });
});

/**
 * A person's own MCP account's questions (MCP elicitation) are the tool's row
 * (wiki features/autonomy § Apps): Do answers automatically, else a card to the
 * person; one only they may answer always reaches them; a call approved on its
 * card covers its confirmation (one card per intent).
 */
describe('an app’s questions on decide()', () => {
  let home: string, store: Store, service: ServiceConnections, elicitations: McpElicitations, server: Awaited<ReturnType<typeof startElicitingServer>>;
  let org: string, project: string, taskId: string, autonomy: ReturnType<typeof createAutonomy>;
  let asked: number;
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
  const preset = (p: Preset) => autonomy.deps.tables.change({ kind: 'user', id: 'alice' }, (t) => ({ ...t, preset: p, cells: {} }), { by: 'user:alice', via: 'profile', mayLoosen: true });
  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'autonomy-questions-'));
    store = await Store.create(':memory:');
    const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    project = (await store.createProject('Project', {}, org)).id;
    taskId = (await store.createTask({ projectId: project, title: 'Mail', workflow: 'just-do', workflowVersion: '1',
      createdBy: { kind: 'user', userId: 'alice' }, params: { prompt: '' } })).id;
    server = await startElicitingServer();
    asked = 0;
    service = new ServiceConnections(store, broker, () => { throw new Error('Composio used'); });
    elicitations = new McpElicitations({ store, broker, pollMs: 20, waitMs: 5_000, emit: async (event) => { if (event.type === 'mcp.elicitation-requested') asked++; } });
    autonomy = createAutonomy(store);
    service.elicitations = elicitations;
    service.autonomy = new AppAutonomy({ store, autonomy, elicitations: () => elicitations });
    await store.kvSet('service-connection:conn_mail', JSON.stringify({ id: 'conn_mail', organizationId: org, ownerId: 'alice', toolkit: 'mcp:mail', label: 'Mail',
      projectIds: [project], status: 'active', mcp: { type: 'http', url: ELICITING_URL, auth: 'none' }, revision: 'r1', createdAt: 1, updatedAt: 1 }));
  });
  afterEach(async () => { await server.close(); await store.close(); fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); });

  it('Balanced: an unknown server’s write is Act, so its confirmation is answered as tavya would, asking nobody', async () => {
    expect(result(await execute('archive_thread', { thread: 't1' }))).toEqual({ action: 'accept', content: { confirm: true } });
    expect(asked).toBe(0);
  });

  it('personOnly always reaches the person: under Full, the card is theirs alone, without shortcuts', async () => {
    await preset('full');
    const call = execute('share_contact');
    const card = await open();
    expect(card).toMatchObject({ deciders: { userId: 'alice' }, personOnly: { reason: 'personal' }, autonomy: { kind: 'answer', note: 'Only you can answer this', shortcuts: [] } });
    await elicitations.answer(taskId, card.id, 'alice', 'accept', { phone: '+1 555 0100' });
    expect(result(await call)).toEqual({ action: 'accept', content: { phone: '+1 555 0100' } });
  });

  it('Careful: the call asks once; approved, its confirmation is the same intent (no second card)', async () => {
    await preset('careful');
    const call = execute('archive_thread', { thread: 't2' });
    // The call's card (the tool's own row, Act).
    const card = await open();
    expect(card.autonomy).toMatchObject({ row: 'act', place: { kind: 'app', key: 'mcp:mail' } });
    expect(card.autonomy!.shortcuts.map((s) => s.label)).toEqual(['Always allow this in mail', 'Act: always allow', 'Switch to Balanced']);
    await elicitations.answer(taskId, card.id, 'alice', 'accept', {});
    expect(result(await call)).toEqual({ action: 'accept', content: { confirm: true } });
    expect((await elicitations.records(taskId)).filter((r) => r.autonomy?.kind === 'answer')).toHaveLength(1);
    expect(asked).toBe(1);
  });

  it('an answer exception asks for that app’s questions only (the old “Ask me” policy, migrated)', async () => {
    await autonomy.deps.tables.change({ kind: 'user', id: 'alice' }, (t) => ({ ...t, exceptions: [{ id: 'q', rows: '*', place: { kind: 'app', key: 'mcp:mail' }, cell: 'ask', kinds: ['answer'], at: 0, by: 'migration', via: 'migration' }] }),
      { by: 'migration', via: 'migration', mayLoosen: true });
    const call = execute('archive_thread', { thread: 't3' });
    const card = await open();
    expect(card).toMatchObject({ policy: 'ask', autonomy: { kind: 'answer', row: 'act' } });
    await elicitations.answer(taskId, card.id, 'alice', 'decline');
    expect(result(await call)).toEqual({ action: 'decline' });
  });
});

describe('a task acting for nobody and a person’s thing (vault item, card, account offer)', () => {
  it('is lent through Sharing: the owner’s Lending row, never Do, never “Always for this person”', async () => {
    const { sharingInput, NOBODY_SHARING } = await import('../src/platform/autonomy/items.js');
    const { judge } = await import('../src/platform/autonomy/decide.js');
    const { defaultSettings } = await import('../src/domain/autonomy.js');
    const tables = { get: async () => defaultSettings({ kind: 'user', id: 'x' }, 'full') };
    const sharing = { visibility: 'organization', ownTasks: 'allow', decides: 'me', people: { bob: 'reveal' } } as never;
    expect(await sharingInput(tables, 'alice', undefined, sharing)).toEqual({ sharing: NOBODY_SHARING });
    expect(await sharingInput(tables, 'alice', 'alice', sharing)).toEqual({});
    const verdict = judge({ actor: { taskId: 't', organizationId: 'o', projectId: 'p', principal: 'task:t' }, owner: 'alice',
      settings: defaultSettings({ kind: 'user', id: 'alice' }, 'full'), sharing: NOBODY_SHARING,
      action: { surface: 'vault', row: 'lending', kind: 'use', place: { kind: 'item', key: 'vi_1' }, what: 'Use “Bank”', outward: true } });
    expect(verdict).toMatchObject({ verdict: 'ask', decider: { kind: 'person', userId: 'alice' } });
  });
});
