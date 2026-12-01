import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ServiceConnections, ComposioBackend, type ConnectionBackend } from '../src/integrations/service-connections.js';
import * as network from '../src/mcp/connections/http.js';

describe('service connections', () => {
  let home: string, store: Store, broker: CredentialBroker, service: ServiceConnections;
  let backend: ConnectionBackend; let org: string, project: string;
  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'service-connections-'));
    store = (await Store.create(':memory:')); broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    project = (await store.createProject('Project', {}, org)).id;
    backend = { catalog: vi.fn(async () => [{ slug: 'gmail', name: 'Gmail' }]),
      authorize: vi.fn(async () => ({ id: 'ca_exact', url: 'https://connect.composio.dev/link/secret' })),
      active: vi.fn(async () => false), session: vi.fn(async () => 'session-private'),
      tools: vi.fn(async () => [{ slug: 'GMAIL_FETCH_EMAILS', name: 'Fetch', inputParameters: { type: 'object' } }]),
      execute: vi.fn(async () => ({ successful: true, data: { messages: [] } })), disconnect: vi.fn(async () => {}) };
    service = new ServiceConnections(store, broker, () => backend);
    await service.configure('project-key-private');
  });
  afterEach(async () => { (await store.close()); fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  async function connected(taskId = 'task_a') {
    const request = (await service.request(org, 'gmail', taskId, 'do', 'Read the requested mail'));
    const result = await service.connect(org, 'alice', { id: request.id });
    vi.mocked(backend.active).mockResolvedValue(true);
    await service.refresh(org, request.id);
    return result.connection.id;
  }
  it('deduplicates requests and links; never puts link secrets or session IDs in views', async () => {
    const request = (await service.request(org, 'gmail', 'task_a', 'do', 'Read mail'));
    const duplicates = await Promise.all([
      service.request(org, 'gmail', 'task_a', 'do', 'Read mail'),
      service.request(org, 'gmail', 'task_a', 'do', 'Read mail'),
    ]);
    expect(duplicates.map(value => value.id)).toEqual([request.id, request.id]);
    const [a, b] = await Promise.all([service.connect(org, 'alice', { id: request.id }), service.connect(org, 'alice', { id: request.id })]);
    expect(a.url).toBe(b.url); expect(backend.authorize).toHaveBeenCalledTimes(1);
    expect(JSON.stringify((await store.kvEntries('service-connection:')))).not.toContain('/link/secret');
    vi.mocked(backend.active).mockResolvedValue(true); await service.refresh(org, request.id);
    const view = JSON.stringify((await service.list(org, { taskId: 'task_a', projectId: project })));
    for (const value of ['project-key-private', 'session-private', 'ca_exact', '/link/secret']) expect(view).not.toContain(value);
  });
  it('lets a sub-task use the account its parent connected, and no other task', async () => {
    const parent = await store.createTask({ projectId: project, title: 'Parent', workflow: 'software-dev', workflowVersion: '1', params: { prompt: '' } });
    const child = await store.createTask({ projectId: project, title: 'Child', workflow: 'software-dev', workflowVersion: '1', parentTaskId: parent.id,
      params: { prompt: '', _authorization: { profileId: 'inherited-child', principal: `task:${parent.id}`, capabilities: ['connection:use'] } } });
    const peer = await store.createTask({ projectId: project, title: 'Peer', workflow: 'software-dev', workflowVersion: '1', params: { prompt: '' } });
    const id = await connected(parent.id);
    expect((await service.list(org, { taskId: child.id, projectId: project })).map((c) => c.id)).toEqual([id]);
    expect((await service.request(org, 'gmail', child.id, 'do', 'Read mail')).id).toBe(id);
    await expect(service.execute(org, id, child.id, project, 'GMAIL_FETCH_EMAILS', {})).resolves.toBeDefined();
    expect(await service.list(org, { taskId: peer.id, projectId: project })).toEqual([]);
    await expect(service.execute(org, id, peer.id, project, 'GMAIL_FETCH_EMAILS', {})).rejects.toThrow(/not been shared/);
  });
  it('shares one durable provider identity across concurrent connection requests', async () => {
    const [gmail, slack] = await Promise.all([
      service.request(org, 'gmail', 'task_a', 'do', 'Read mail'),
      service.request(org, 'slack', 'task_a', 'do', 'Read chat'),
    ]);
    await Promise.all([
      service.connect(org, 'alice', { id: gmail.id }),
      service.connect(org, 'alice', { id: slack.id }),
    ]);
    const identities = vi.mocked(backend.authorize).mock.calls.map(call => call[0]);
    expect(identities).toHaveLength(2);
    expect(identities[0]).toBe(identities[1]);
  });
  it('replaces an invalid sign-in link immediately on explicit restart', async () => {
    const c = (await service.request(org, 'gmail', 'task_a', 'do', 'Read mail'));
    await service.connect(org, 'alice', { id: c.id });
    vi.mocked(backend.authorize).mockResolvedValueOnce({ id: 'ca_fresh', url: 'https://connect.composio.dev/link/fresh' });
    const fresh = await service.connect(org, 'alice', { id: c.id, restart: true });
    expect(fresh.url).toBe('https://connect.composio.dev/link/fresh');
    expect(backend.disconnect).toHaveBeenCalledWith('ca_exact');
    expect((await service.get(org, c.id)).accountId).toBe('ca_fresh');
  });
  it('preserves a completed sign-in when restart races with provider consent', async () => {
    const c = (await service.request(org, 'gmail', 'task_a', 'do', 'Read mail'));
    await service.connect(org, 'alice', { id: c.id });
    vi.mocked(backend.active).mockResolvedValue(true);
    const result = await service.connect(org, 'alice', { id: c.id, restart: true });
    expect(result.connection.status).toBe('active');
    expect(result.url).toBeUndefined();
    expect(backend.disconnect).not.toHaveBeenCalled();
    expect(backend.authorize).toHaveBeenCalledTimes(1);
  });
  it('isolates people, organizations and projects; requires explicit sharing', async () => {
    const id = await connected();
    expect((await service.list(org, { ownerId: 'bob' }))).toEqual([]);
    expect((await service.list(org, { taskId: 'task_b', projectId: project }))).toEqual([]);
    await expect(service.execute(org, id, 'task_b', project, 'GMAIL_FETCH_EMAILS', {})).rejects.toThrow('not been shared');
    await expect(service.connect(org, 'bob', { id })).rejects.toThrow('another person');
    await expect(service.share(org, id, 'bob', [project])).rejects.toThrow('Only the connection owner');
    await expect(service.share(org, id, 'alice', ['foreign-project'])).rejects.toThrow('this organization');
    await expect((async () => (await service.get('another-tenant', id)))()).rejects.toThrow('not found');
    await service.share(org, id, 'alice', [project]);
    expect(await service.execute(org, id, 'task_b', project, 'GMAIL_FETCH_EMAILS', {})).toMatchObject({ successful: true });
    expect(backend.execute).toHaveBeenCalledWith('session-private', 'GMAIL_FETCH_EMAILS', {});
    await service.share(org, id, 'alice', []);
    await expect(service.tools(org, id, 'task_b', project, 'mail')).rejects.toThrow('not been shared');
  });
  it('pins the authorized account and blocks other toolkits and execution escape hatches', async () => {
    const id = await connected();
    expect(backend.session).toHaveBeenCalledWith(expect.stringMatching(/^karmax_[a-f0-9]{64}$/), 'gmail', 'ca_exact');
    for (const tool of ['SLACK_SEND_MESSAGE', 'COMPOSIO_REMOTE_BASH_TOOL', 'COMPOSIO_MULTI_EXECUTE_TOOL', '../execute'])
      await expect(service.execute(org, id, 'task_a', project, tool, {})).rejects.toThrow('does not belong');
    expect(backend.execute).not.toHaveBeenCalled();
  });
  it('does not mistake a browser visit for completed authorization', async () => {
    const request = (await service.request(org, 'gmail', 'task_a', 'do', 'Read mail'));
    await service.connect(org, 'alice', { id: request.id });
    expect((await service.refresh(org, request.id)).status).toBe('connecting');
    expect(backend.session).not.toHaveBeenCalled();
    const resume = vi.fn(async () => true); await service.reconcile(resume); expect(resume).not.toHaveBeenCalled();
  });
  it('recovers pending connections and retries failed notification delivery after restart', async () => {
    const request = (await service.request(org, 'gmail', 'task_a', 'confirm', 'Read mail'));
    await service.connect(org, 'alice', { id: request.id });
    const restarted = new ServiceConnections(store, broker, () => backend);
    vi.mocked(backend.active).mockResolvedValue(true);
    const resume = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    await restarted.reconcile(resume); await restarted.reconcile(resume); await restarted.reconcile(resume);
    expect(resume).toHaveBeenCalledTimes(2);
    expect(resume.mock.calls[0]![0]).toMatchObject({ taskId: 'task_a', role: 'confirm', status: 'active' });
    expect((await restarted.pending('task_a'))).toEqual([]);
  });
  it('revokes locally even if upstream deletion fails, and permits retrying deletion', async () => {
    const id = await connected(); vi.mocked(backend.disconnect).mockRejectedValueOnce(new Error('secret diagnostic'));
    await expect(service.disconnect(org, id, 'alice')).rejects.toThrow('provider could not complete');
    await expect(service.execute(org, id, 'task_a', project, 'GMAIL_FETCH_EMAILS', {})).rejects.toThrow('Reconnect');
    await service.disconnect(org, id, 'alice'); expect(backend.disconnect).toHaveBeenCalledTimes(2);
  });
  it('resumes a disconnected task even while remote cleanup remains unavailable', async () => {
    const id = await connected();
    vi.mocked(backend.disconnect).mockRejectedValue(new Error('unavailable'));
    await expect(service.disconnect(org, id, 'alice')).rejects.toThrow();
    const resume = vi.fn(async () => true);
    await service.reconcile(resume);
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ status: 'disconnected' }));
    expect(service.view((await service.get(org, id)))).toMatchObject({ disconnectPending: true });
    vi.mocked(backend.disconnect).mockResolvedValue();
    await service.reconcile(resume);
    expect((await service.get(org, id)).accountId).toBeUndefined();
    expect(resume).toHaveBeenCalledTimes(1);
  });
  it('removes access when the connection owner leaves the organization', async () => {
    const id = await connected();
    (await store.setOrganizationMembership(org, 'bob', 'owner'));
    (await store.removeOrganizationMembership(org, 'alice'));
    await expect(service.execute(org, id, 'task_a', project, 'GMAIL_FETCH_EMAILS', {})).rejects.toThrow('no longer a member');
    expect(backend.execute).not.toHaveBeenCalled();
  });
  it('rejects a key rotation that cannot address existing connected accounts', async () => {
    await connected();
    vi.mocked(backend.active).mockRejectedValueOnce(new Error('account not found'));
    await expect(service.configure('wrong-project-key')).rejects.toThrow('provider could not complete');
    expect(await broker.resolve('service-connections:composio:api-key', { caps: ['use-credential:*'] })).toBe('project-key-private');
  });
  it('allows a later task to use an existing account without signing in again', async () => {
    const account = await connected('task_a');
    const request = (await service.request(org, 'gmail', 'task_b', 'do', 'Read more mail'));
    expect((await service.reusable(org, 'alice', 'gmail')).map(c => c.id)).toEqual([account]);
    expect((await service.reusable(org, 'bob', 'gmail'))).toEqual([]);
    await expect(service.connect(org, 'bob', { id: request.id, useConnectionId: account })).rejects.toThrow('another person');
    const result = await service.connect(org, 'alice', { id: request.id, useConnectionId: account });
    expect(result).toEqual({ connection: expect.objectContaining({ id: request.id, status: 'active', ownerId: 'alice' }) });
    expect(backend.authorize).toHaveBeenCalledTimes(1);
    // A grant is not an account: it is never offered for reuse or granted onward.
    expect((await service.reusable(org, 'alice', 'gmail')).map(c => c.id)).toEqual([account]);
    expect(await service.execute(org, request.id, 'task_b', project, 'GMAIL_FETCH_EMAILS', {})).toMatchObject({ successful: true });
    expect(backend.execute).toHaveBeenLastCalledWith('session-private', 'GMAIL_FETCH_EMAILS', {});
    await expect(service.execute(org, account, 'task_b', project, 'GMAIL_FETCH_EMAILS', {})).rejects.toThrow('not been shared');
    await expect(service.execute(org, request.id, 'task_a', project, 'GMAIL_FETCH_EMAILS', {})).rejects.toThrow('not been shared');
    const resumed: string[] = [];
    await service.reconcile(async c => { resumed.push(`${c.taskId}:${c.id}:${c.status}`); return true; });
    expect(resumed).toContain(`task_b:${request.id}:active`);

    // Revoking the grant leaves the account and its other users intact.
    await service.disconnect(org, request.id, 'alice');
    expect(backend.disconnect).not.toHaveBeenCalled();
    await expect(service.execute(org, request.id, 'task_b', project, 'GMAIL_FETCH_EMAILS', {})).rejects.toThrow('Reconnect');
    expect(await service.execute(org, account, 'task_a', project, 'GMAIL_FETCH_EMAILS', {})).toMatchObject({ successful: true });

    // Disconnecting the account ends every grant made from it.
    const later = (await service.request(org, 'gmail', 'task_c', 'do', 'Read mail'));
    await service.connect(org, 'alice', { id: later.id, useConnectionId: account });
    await service.disconnect(org, account, 'alice');
    expect((await service.get(org, later.id)).status).toBe('disconnected');
    await expect(service.execute(org, later.id, 'task_c', project, 'GMAIL_FETCH_EMAILS', {})).rejects.toThrow('Reconnect');
    await expect(service.connect(org, 'alice', { id: (await service.request(org, 'gmail', 'task_d', 'do', 'x')).id, useConnectionId: account }))
      .rejects.toThrow('not connected');
  });
  it('lets a task ask for its account to be signed in again, and moves the new sign-in onto that account', async () => {
    const account = await connected('task_a');
    const grant = (await service.request(org, 'gmail', 'task_b', 'do', 'Read mail'));
    await service.connect(org, 'alice', { id: grant.id, useConnectionId: account });
    const why = 'Gmail refused filter creation: the sign-in lacks “Manage your basic mail settings and filters”';
    const reconnect = await service.requestReconnect(org, grant.id, 'task_b', project, 'do', why);
    expect(reconnect).toMatchObject({ status: 'requested', reconnects: account, ownerId: 'alice', toolkit: 'gmail', taskId: 'task_b', why });
    expect((await service.requestReconnect(org, grant.id, 'task_b', project, 'do', why)).id).toBe(reconnect.id);
    expect((await store.eventsOfType('task_b', 'connection.requested')).at(-1)?.payload)
      .toMatchObject({ requestId: reconnect.id, reconnects: account, audience: ['user:alice'] });
    // Only a fresh sign-in can add permissions: it is never answered with an existing account.
    expect((await service.reusable(org, 'alice', 'gmail')).map(c => c.id)).toEqual([account]);
    await expect(service.connect(org, 'alice', { id: reconnect.id, useConnectionId: account })).rejects.toThrow('sign in again');
    await expect(service.connect(org, 'bob', { id: reconnect.id })).rejects.toThrow('another person');

    // The account keeps working, untouched, while its owner signs in again.
    vi.mocked(backend.authorize).mockResolvedValueOnce({ id: 'ca_fresh', url: 'https://connect.composio.dev/link/fresh' });
    vi.mocked(backend.active).mockImplementation(async id => id !== 'ca_fresh');
    expect((await service.connect(org, 'alice', { id: reconnect.id })).url).toBe('https://connect.composio.dev/link/fresh');
    await service.refresh(org, reconnect.id);
    expect(await service.execute(org, grant.id, 'task_b', project, 'GMAIL_FETCH_EMAILS', {})).toMatchObject({ successful: true });
    expect(backend.execute).toHaveBeenLastCalledWith('session-private', 'GMAIL_FETCH_EMAILS', {});
    expect(backend.disconnect).not.toHaveBeenCalled();

    // Once it completes, the account (same id, same grants) holds the new sign-in; the old one is signed out.
    vi.mocked(backend.active).mockResolvedValue(true);
    vi.mocked(backend.session).mockResolvedValueOnce('session-fresh');
    await service.refresh(org, reconnect.id);
    expect(await service.get(org, account)).toMatchObject({ status: 'active', accountId: 'ca_fresh', sessionId: 'session-fresh' });
    // Signed out without revoking upstream: both sign-ins are the same person's
    // grant to the same provider app (Google's), and revoking the old revoked the new (admin_docs#6).
    expect(backend.disconnect).toHaveBeenCalledWith('ca_exact', { revoke: false });
    expect(backend.disconnect).toHaveBeenCalledTimes(1);
    expect(await service.get(org, reconnect.id)).toMatchObject({ status: 'active', grantedConnectionId: account, ownerId: 'alice' });
    expect((await service.get(org, reconnect.id)).accountId).toBeUndefined();
    for (const [id, task] of [[grant.id, 'task_b'], [reconnect.id, 'task_b'], [account, 'task_a']] as const) {
      await service.execute(org, id, task, project, 'GMAIL_FETCH_EMAILS', {});
      expect(backend.execute).toHaveBeenLastCalledWith('session-fresh', 'GMAIL_FETCH_EMAILS', {});
    }
    expect((await service.reusable(org, 'alice', 'gmail')).map(c => c.id)).toEqual([account]);
    const resumed: string[] = [];
    await service.reconcile(async c => { resumed.push(`${c.taskId}:${c.id}:${c.status}`); return true; });
    expect(resumed).toContain(`task_b:${reconnect.id}:active`);
  });
  it('refuses a reconnect the task cannot ask for; a declined or abandoned one leaves the account as it was', async () => {
    const account = await connected('task_a');
    await expect(service.requestReconnect(org, account, 'task_b', project, 'do', 'x')).rejects.toThrow('not been shared');
    await expect(service.requestReconnect(org, 'conn_missing', 'task_a', project, 'do', 'x')).rejects.toThrow('not found');
    const declined = await service.requestReconnect(org, account, 'task_a', project, 'do', 'Needs another permission');
    expect((await service.disconnect(org, declined.id, 'alice')).status).toBe('denied');
    expect(await service.get(org, account)).toMatchObject({ status: 'active', accountId: 'ca_exact' });

    vi.mocked(backend.authorize).mockResolvedValueOnce({ id: 'ca_fresh', url: 'https://connect.composio.dev/link/fresh' });
    vi.mocked(backend.active).mockImplementation(async id => id !== 'ca_fresh');
    const abandoned = await service.requestReconnect(org, account, 'task_a', project, 'do', 'Needs another permission');
    expect(abandoned.id).not.toBe(declined.id);
    await service.connect(org, 'alice', { id: abandoned.id });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000);
    const resume = vi.fn(async () => true); await service.reconcile(resume);
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ id: abandoned.id, status: 'expired' }));
    expect(await service.get(org, account)).toMatchObject({ status: 'active', accountId: 'ca_exact' });
    expect(await service.execute(org, account, 'task_a', project, 'GMAIL_FETCH_EMAILS', {})).toMatchObject({ successful: true });

    await service.disconnect(org, account, 'alice');
    await expect(service.requestReconnect(org, account, 'task_a', project, 'do', 'x')).rejects.toThrow('request_connection');
  });
  it('signs a person’s connected account in again from Settings without breaking it meanwhile', async () => {
    const account = await connected('task_a');
    vi.mocked(backend.authorize).mockResolvedValueOnce({ id: 'ca_fresh', url: 'https://connect.composio.dev/link/fresh' });
    vi.mocked(backend.active).mockImplementation(async id => id !== 'ca_fresh');
    await expect(service.connect(org, 'bob', { id: account, restart: true })).rejects.toThrow('another person');
    const started = await service.connect(org, 'alice', { id: account, restart: true });
    expect(started).toMatchObject({ url: 'https://connect.composio.dev/link/fresh', connection: { status: 'connecting', reconnects: account } });
    expect(await service.execute(org, account, 'task_a', project, 'GMAIL_FETCH_EMAILS', {})).toMatchObject({ successful: true });
    vi.mocked(backend.active).mockResolvedValue(true);
    vi.mocked(backend.session).mockResolvedValueOnce('session-fresh');
    // Checking the sign-in reports the account it signed in again; the sign-in itself is gone.
    expect(await service.refresh(org, started.connection.id)).toMatchObject({ id: account, status: 'active', accountId: 'ca_fresh' });
    await expect(service.get(org, started.connection.id)).rejects.toThrow('not found');
    expect((await service.list(org, { ownerId: 'alice' })).map(c => c.id)).toEqual([account]);
    expect(backend.disconnect).toHaveBeenCalledWith('ca_exact', { revoke: false });
    // Without restart, an active account is left alone.
    expect(await service.connect(org, 'alice', { id: account })).toEqual({ connection: expect.objectContaining({ id: account, status: 'active' }) });
    // Disconnecting the person's last account of the app revokes it upstream.
    await service.disconnect(org, account, 'alice');
    expect(backend.disconnect).toHaveBeenLastCalledWith('ca_fresh');
  });
  it('offers reusable accounts newest first, with when each was connected', async () => {
    const day = 86_400_000, then = Date.UTC(2026, 8, 12);
    vi.spyOn(Date, 'now').mockReturnValue(then);
    const older = await connected('task_a');
    vi.mocked(backend.authorize).mockResolvedValueOnce({ id: 'ca_second', url: 'https://connect.composio.dev/link/second' });
    vi.mocked(Date.now).mockReturnValue(then + day);
    const newer = await connected('task_b');
    expect((await service.reusable(org, 'alice', 'gmail')).map(({ id, createdAt }) => ({ id, createdAt })))
      .toEqual([{ id: newer, createdAt: then + day }, { id: older, createdAt: then }]);
  });
  it('detects revoked access before execution; reconnects without widening grants', async () => {
    const id = await connected(); vi.mocked(backend.active).mockResolvedValue(false);
    await expect(service.execute(org, id, 'task_a', project, 'GMAIL_FETCH_EMAILS', {})).rejects.toThrow('expired');
    expect(backend.execute).not.toHaveBeenCalled();
    await service.connect(org, 'alice', { id });
    expect(backend.disconnect).toHaveBeenCalledWith('ca_exact');
    vi.mocked(backend.active).mockResolvedValue(true); await service.refresh(org, id);
    expect((await service.get(org, id)).projectIds).toEqual([]);
    expect((await service.get(org, id)).taskId).toBe('task_a');
  });
  it('answers a task’s card when its owner connects the app in Settings and shares it with the project', async () => {
    const task = (await store.createTask({ projectId: project, title: 'Mail', workflow: 'software-dev', workflowVersion: '1', params: { prompt: '' } })).id;
    const card = (await service.request(org, 'gmail', task, 'do', 'Read mail'));
    vi.mocked(backend.authorize).mockResolvedValueOnce({ id: 'ca_settings', url: 'https://connect.composio.dev/link/settings' });
    const own = (await service.connect(org, 'alice', { toolkit: 'gmail' })).connection.id;
    vi.mocked(backend.active).mockResolvedValue(true); await service.refresh(org, own);
    const told: string[] = [];
    const sweep = () => service.reconcile(async c => { told.push(`${c.taskId}:${c.id}:${c.status}`); return true; });
    await sweep();
    // Not shared with the project yet: the task cannot use it, so its card stays.
    expect(await service.get(org, card.id)).toMatchObject({ status: 'requested' });
    await service.share(org, own, 'alice', [project]);
    await sweep(); await sweep();
    // The agent is told once, of the account it can now use; the card is answered.
    expect(told).toEqual([`${task}:${own}:active`]);
    await expect(service.get(org, card.id)).rejects.toThrow('not found');
    expect((await store.eventsOfType(task, 'connection.resolved')).map(e => e.payload)).toEqual([{ requestId: card.id, connectionId: own, status: 'active' }]);
    expect(await service.execute(org, own, task, project, 'GMAIL_FETCH_EMAILS', {})).toMatchObject({ successful: true });
  });
  it('reopens the same card when the agent asks again after a sign-in did not finish', async () => {
    let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now);
    const request = (await service.request(org, 'gmail', 'task_a', 'do', 'Read mail'));
    await service.connect(org, 'alice', { id: request.id });
    now += 31 * 60_000; await service.reconcile(async () => true);
    expect(await service.get(org, request.id)).toMatchObject({ status: 'expired', attempt: { endedAt: now } });
    const again = (await service.request(org, 'gmail', 'task_a', 'do', 'Read the mail from last week'));
    expect(again).toMatchObject({ id: request.id, status: 'requested', why: 'Read the mail from last week' });
    // While it is open, asking again only updates its reason.
    expect((await service.request(org, 'gmail', 'task_a', 'do', 'Newest reason'))).toMatchObject({ id: request.id, why: 'Newest reason' });
    expect((await service.all()).filter(c => c.taskId === 'task_a')).toHaveLength(1);
    // Asking again while open is quiet; after an Ignore, the new ask is heard again.
    const asks = async () => (await store.eventsOfType('task_a', 'connection.requested')).length;
    const before = await asks();
    await service.request(org, 'gmail', 'task_a', 'do', 'Same again');
    expect(await asks()).toBe(before);
    await service.dismiss(org, request.id, 'user:alice');
    const heard = await service.request(org, 'gmail', 'task_a', 'do', 'Asked after the Ignore');
    expect(heard.dismissed).toBeUndefined();
    expect(await asks()).toBe(before + 1);
  });
  it('expires abandoned sign-ins and resumes the task with an honest failure state', async () => {
    const request = (await service.request(org, 'gmail', 'task_a', 'do', 'Read mail'));
    await service.connect(org, 'alice', { id: request.id });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000);
    const resume = vi.fn(async () => true); await service.reconcile(resume);
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ status: 'expired' }));
  });
  it('rejects an unexpected authorization host without saving the link', async () => {
    vi.mocked(backend.authorize).mockResolvedValue({ id: 'ca_bad', url: 'https://attacker.example/login' });
    await expect(service.connect(org, 'alice', { toolkit: 'gmail' })).rejects.toThrow('invalid connection URL');
    expect((await service.list(org, { ownerId: 'alice' }))).toEqual([]);
  });
  it('does not expose provider error bodies and never retries a failed execute', async () => {
    const id = await connected(); vi.mocked(backend.execute).mockRejectedValue(new Error('x-api-key=private'));
    await expect(service.execute(org, id, 'task_a', project, 'GMAIL_SEND_EMAIL', {})).rejects.toThrow('provider could not complete');
    expect(backend.execute).toHaveBeenCalledTimes(1);
  });
});

it('uses Composio v3.1 with pinned accounts, disabled workbench, and no automatic write retries', async () => {
  const calls: Array<{ url: string; method: string; body: any }> = [];
  const fetcher = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input); const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url, method: init?.method ?? 'GET', body });
    if (url.endsWith('/execute')) return new Response(JSON.stringify({ error: 'temporary failure' }), { status: 500 });
    if (url.endsWith('/link')) return Response.json({ connected_account_id: 'ca_one', redirect_url: 'https://connect.composio.dev/link/one' });
    if (url.endsWith('/session')) return Response.json({ session_id: 'session_one' });
    return Response.json({ items: [] });
  });
  vi.stubGlobal('fetch', fetcher);
  try {
    const backend = new ComposioBackend('key');
    await backend.authorize('tenant-user', 'gmail'); await backend.session('tenant-user', 'gmail', 'ca_one');
    await expect(backend.execute('session_one', 'GMAIL_SEND_EMAIL', { to: 'test@example.com' })).rejects.toThrow();
    expect(calls.every(c => c.url.startsWith('https://backend.composio.dev/api/v3.1/'))).toBe(true);
    expect(calls.filter(c => c.url.endsWith('/execute'))).toHaveLength(1);
    expect(calls[2]!.body).toMatchObject({ user_id: 'tenant-user', connected_accounts: { gmail: ['ca_one'] },
      manage_connections: { enable: false }, workbench: { enable: false }, toolkits: { enable: ['gmail'] } });
  } finally { vi.unstubAllGlobals(); }
});

describe('native MCP connections', () => {
  let home: string, store: Store, service: ServiceConnections, org: string, project: string;
  let accessToken = 'access-secret';
  const listTools = vi.fn(async () => ({ tools: [
    { name: 'search_emails', description: 'Search Gmail messages', inputSchema: { type: 'object' } },
    { name: 'list_labels', description: 'List labels', inputSchema: { type: 'object' } }] }));
  const callTool = vi.fn(async () => ({ content: [{ type: 'text', text: 'Fixture mail' }] }));
  const open = vi.fn(async () => ({ listTools, callTool, close: async () => {} }) as any);
  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-service-connections-'));
    accessToken = 'access-secret';
    store = (await Store.create(':memory:'));
    org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    project = (await store.createProject('Project', {}, org)).id;
    // No Composio key: native MCP connections must not depend on it.
    service = new ServiceConnections(store, new CredentialBroker(new Vault(path.join(home, 'vault'))), () => { throw new Error('Composio used'); }, open);
    vi.spyOn(network, 'publicStreamFetch').mockResolvedValue(new Response('', { status: 401 }));
    vi.spyOn(network, 'publicFetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init); const body = await req.text();
      const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
      // An open server publishes no OAuth metadata.
      if (req.url.startsWith('https://open.example/')) return new Response('{}', { status: 404 });
      if (req.url.includes('oauth-protected-resource')) return json({ resource: 'https://mail.example/mcp', authorization_servers: ['https://auth.example'] });
      if (req.url.includes('.well-known')) return json({ issuer: 'https://auth.example', authorization_endpoint: 'https://auth.example/authorize', token_endpoint: 'https://auth.example/token',
        registration_endpoint: 'https://auth.example/register', response_types_supported: ['code'], code_challenge_methods_supported: ['S256'] });
      if (req.url.endsWith('/register')) return json({ ...JSON.parse(body), client_id: 'client' });
      if (req.url.endsWith('/token')) return json({ access_token: accessToken, token_type: 'Bearer', refresh_token: 'refresh-secret', expires_in: 3600 });
      const registry = [
        { server: { name: 'com.example/keyed', version: '1.0.0', remotes: [{ type: 'streamable-http', url: 'https://keyed.example/mcp', headers: [{ name: 'Authorization', isRequired: true, isSecret: true }] }] }, _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active' } } },
        { server: { name: 'com.example/local', version: '1.0.0', packages: [{ registryType: 'npm', identifier: 'local-mcp', version: '1.0.0', transport: { type: 'stdio' } }] }, _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active' } } },
        { server: { name: 'com.example/gmail', title: 'Example Gmail', version: '2.0.0', remotes: [{ type: 'streamable-http', url: 'https://mail.example/mcp' }] }, _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active' } } },
      ];
      // As the Official Registry answers: an exact name, or 404; else a page.
      const exact = req.url.match(/^https:\/\/registry\.modelcontextprotocol\.io\/v0\.1\/servers\/([^/]+)\/versions\/latest$/);
      if (exact) { const found = registry.find((item) => item.server.name === decodeURIComponent(exact[1]!)); return found ? json(found) : new Response('{}', { status: 404 }); }
      if (req.url.startsWith('https://registry.modelcontextprotocol.io/')) return json({ servers: registry });
      throw new Error(`Unexpected request ${req.url}`);
    });
  });
  afterEach(async () => { (await store.close()); fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); open.mockClear(); callTool.mockClear(); });

  it('resolves registry servers the user can sign in to, and explains the rest', async () => {
    expect(await service.resolveMcp('com.example/gmail')).toEqual({ transport: { type: 'http', url: 'https://mail.example/mcp' },
      label: 'Example Gmail', registry: { name: 'com.example/gmail', version: '2.0.0' } });
    await expect(service.resolveMcp('com.example/keyed')).rejects.toThrow('needs an API key');
    await expect(service.resolveMcp('com.example/local')).rejects.toThrow('local process');
    await expect(service.resolveMcp('com.example/missing')).rejects.toThrow('No MCP Registry server');
    expect((await service.resolveMcp('https://mail.example/mcp')).label).toBe('mail.example');
    await expect(service.resolveMcp('https://127.0.0.1/mcp')).rejects.toThrow('Private');
  });

  it('signs the owner in, calls tools for the task, and reuses the account for later tasks', async () => {
    const server = await service.resolveMcp('com.example/gmail');
    const request = (await service.requestMcp(org, server, 'task_a', 'do', 'Read my mail'));
    expect(request).toMatchObject({ status: 'requested', label: 'Example Gmail', mcp: { url: 'https://mail.example/mcp', auth: 'oauth' } });
    expect((await service.requestMcp(org, server, 'task_a', 'do', 'Read my mail')).id).toBe(request.id);
    await expect(service.connect(org, 'alice', { id: request.id })).rejects.toThrow('public Tavya URL');
    const started = await service.connect(org, 'alice', { id: request.id, redirect: 'https://tavya.example/mcp-callback' });
    expect(started).toMatchObject({ callback: 'mcp', connection: { status: 'connecting' } });
    const state = new URL(started.url!).searchParams.get('state')!;
    expect(new URL(started.url!).origin).toBe('https://auth.example');
    await expect(service.finishMcp(org, request.id, 'bob', state, 'code')).rejects.toThrow('owner');
    await expect(service.execute(org, request.id, 'task_a', project, 'search_emails', {})).rejects.toThrow('Reconnect');
    expect(await service.finishMcp(org, request.id, 'alice', state, 'code')).toMatchObject({ status: 'active' });

    expect((await service.tools(org, request.id, 'task_a', project, 'search mail')).map(t => t.slug)).toEqual(['search_emails']);
    expect(open).toHaveBeenLastCalledWith({ type: 'http', url: 'https://mail.example/mcp' }, { Authorization: 'Bearer access-secret' });
    expect(await service.execute(org, request.id, 'task_a', project, 'search_emails', { query: 'invoice' })).toEqual({ content: [{ type: 'text', text: 'Fixture mail' }] });
    expect(callTool).toHaveBeenCalledWith({ name: 'search_emails', arguments: { query: 'invoice' } }, undefined, { timeout: 60_000 });
    await expect(service.execute(org, request.id, 'task_b', project, 'search_emails', {})).rejects.toThrow('not been shared');
    const views = JSON.stringify([await service.list(org, { ownerId: 'alice' }), await service.list(org, { taskId: 'task_a', projectId: project })]);
    for (const secret of ['access-secret', 'refresh-secret', state]) expect(views).not.toContain(secret);

    const later = (await service.requestMcp(org, server, 'task_b', 'do', 'Read more mail'));
    expect((await service.reusable(org, 'alice', later)).map(c => c.id)).toEqual([request.id]);
    expect((await service.reusable(org, 'alice', 'gmail'))).toEqual([]);
    await service.connect(org, 'alice', { id: later.id, useConnectionId: request.id });
    expect(await service.execute(org, later.id, 'task_b', project, 'search_emails', {})).toMatchObject({ content: expect.any(Array) });

    await service.disconnect(org, request.id, 'alice');
    await expect(service.execute(org, later.id, 'task_b', project, 'search_emails', {})).rejects.toThrow('Reconnect');
    await expect(service.execute(org, request.id, 'task_a', project, 'search_emails', {})).rejects.toThrow('Reconnect');
  });

  it('signs an MCP account in again for a task, keeping its credentials until the new sign-in completes', async () => {
    const server = await service.resolveMcp('com.example/gmail');
    const redirect = 'https://tavya.example/mcp-callback';
    const signIn = async (id: string) => {
      const started = await service.connect(org, 'alice', { id, redirect });
      return service.finishMcp(org, id, 'alice', new URL(started.url!).searchParams.get('state')!, 'code');
    };
    const account = (await service.requestMcp(org, server, 'task_a', 'do', 'Read my mail')).id;
    await signIn(account);
    const reconnect = await service.requestReconnect(org, account, 'task_a', project, 'do', 'The server refused: missing scope');
    expect(reconnect).toMatchObject({ status: 'requested', reconnects: account, mcp: { url: 'https://mail.example/mcp' } });
    accessToken = 'access-fresh';
    const started = await service.connect(org, 'alice', { id: reconnect.id, redirect });
    await service.execute(org, account, 'task_a', project, 'search_emails', {});
    expect(open).toHaveBeenLastCalledWith(expect.anything(), { Authorization: 'Bearer access-secret' });
    await service.finishMcp(org, reconnect.id, 'alice', new URL(started.url!).searchParams.get('state')!, 'code');
    expect(await service.get(org, reconnect.id)).toMatchObject({ status: 'active', grantedConnectionId: account });
    for (const id of [account, reconnect.id]) {
      await service.execute(org, id, 'task_a', project, 'search_emails', {});
      expect(open).toHaveBeenLastCalledWith(expect.anything(), { Authorization: 'Bearer access-fresh' });
    }
  });

  it('explains servers whose sign-in needs a registered OAuth app', async () => {
    const fetchFixture = vi.mocked(network.publicFetch).getMockImplementation()!;
    vi.mocked(network.publicFetch).mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      if (req.url.includes('.well-known/oauth-authorization-server')) return new Response(JSON.stringify({ issuer: 'https://auth.example',
        authorization_endpoint: 'https://auth.example/authorize', token_endpoint: 'https://auth.example/token', response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'] }), { headers: { 'content-type': 'application/json' } });
      return fetchFixture(input, init);
    });
    const request = (await service.requestMcp(org, await service.resolveMcp('https://mail.example/mcp'), 'task_a', 'do', 'Mail'));
    await expect(service.connect(org, 'alice', { id: request.id, redirect: 'https://tavya.example/mcp-callback' }))
      .rejects.toThrow('Installation → Sign-in apps');
  });

  // admin_docs #6 (2026-11-28): Google answered every sign-in with
  // redirect_uri_mismatch, so each attempt expired; the agent asked again three
  // times and every ask stacked another "reconnect needed" card, which stayed
  // after the account finally connected.
  it('keeps one card per task and server through expiries and re-requests, and closes it once connected (admin_docs #6)', async () => {
    let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now);
    const server = await service.resolveMcp('com.example/gmail');
    const redirect = 'https://tavya.example/mcp-callback';
    const cards = async () => (await service.list(org, { taskId: 'task_a', projectId: project }))
      .filter(c => ['requested', 'connecting', 'expired'].includes(c.status));
    const told: string[] = [];
    const sweep = () => service.reconcile(async c => { told.push(`${c.id}:${c.status}`); return true; });
    const card = (await service.requestMcp(org, server, 'task_a', 'do', 'Create the Gmail filters'));
    const attempt = async () => { await service.connect(org, 'alice', { id: card.id, redirect }); now += 31 * 60_000; await sweep(); };
    await attempt();
    expect(await service.get(org, card.id)).toMatchObject({ status: 'expired', attempt: { endedAt: now } });
    // The agent asks again, by reconnect (as #6's did) or for the server: the same card, with its newest reason.
    for (const [i, ask] of [
      () => service.requestReconnect(org, card.id, 'task_a', project, 'do', 'Expired before first use; sign in again'),
      () => service.requestMcp(org, server, 'task_a', 'do', 'Create the filters (GitHub → tavya label)'),
      () => service.requestMcp(org, server, 'task_a', 'do', 'First add https://tavya.example/mcp-callback to the OAuth client'),
    ].entries()) {
      const again = await ask();
      expect(again).toMatchObject({ id: card.id, status: 'requested' });
      expect(await cards()).toEqual([expect.objectContaining({ id: card.id })]);
      if (i < 2) await attempt();
    }
    expect((await service.get(org, card.id)).why).toBe('First add https://tavya.example/mcp-callback to the OAuth client');
    // Each re-ask is announced (it asks someone again), always as the same request.
    const asks = await store.eventsOfType('task_a', 'connection.requested');
    expect(asks.map(e => (e.payload as any).requestId)).toEqual([card.id, card.id, card.id, card.id]);
    const started = await service.connect(org, 'alice', { id: card.id, redirect });
    await service.finishMcp(org, card.id, 'alice', new URL(started.url!).searchParams.get('state')!, 'code');
    told.length = 0; await sweep(); await sweep();
    expect(told).toEqual([`${card.id}:active`]);
    expect(await cards()).toEqual([]);
  });
  it('closes a task’s other cards for the server once any of them connects, telling the agent once', async () => {
    let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now);
    const server = await service.resolveMcp('com.example/gmail');
    const redirect = 'https://tavya.example/mcp-callback';
    const first = (await service.requestMcp(org, server, 'task_a', 'do', 'Create filters'));
    await service.connect(org, 'alice', { id: first.id, redirect }); now += 31 * 60_000;
    await service.reconcile(async () => true);
    // Recorded before this fix: each re-request stacked a sign-in again of the expired one.
    const stale = (n: number, why: string) => ({ ...first, id: `conn_stale${n}`, reconnects: first.id, why, status: 'expired' as const,
      ownerId: 'alice', createdAt: now + n, updatedAt: now + n, notifiedAt: now + n });
    for (const n of [1, 2, 3]) await store.kvSet(`service-connection:conn_stale${n}`, JSON.stringify(stale(n, `Attempt ${n}`)));
    now += 60_000;
    const started = await service.connect(org, 'alice', { id: first.id, redirect });
    await service.finishMcp(org, first.id, 'alice', new URL(started.url!).searchParams.get('state')!, 'code');
    const told: string[] = [];
    await service.reconcile(async c => { told.push(`${c.id}:${c.status}`); return true; });
    await service.reconcile(async c => { told.push(`${c.id}:${c.status}`); return true; });
    expect(told).toEqual([`${first.id}:active`]);
    expect((await service.list(org, { taskId: 'task_a', projectId: project })).map(c => [c.id, c.status])).toEqual([[first.id, 'active']]);
    expect((await service.get(org, first.id)).supersedes).toEqual(['conn_stale1', 'conn_stale2', 'conn_stale3']);
    // Their asks are settled for For me and the inbox.
    const resolved = (await store.eventsOfType('task_a', 'connection.resolved')).map(e => (e.payload as any).requestId);
    expect(resolved).toEqual(expect.arrayContaining(['conn_stale1', 'conn_stale2', 'conn_stale3']));
  });
  it('folds a task’s stacked cards for one server into the newest, keeping its reason (clean-up of older records)', async () => {
    const server = await service.resolveMcp('com.example/gmail');
    const first = (await service.requestMcp(org, server, 'task_a', 'do', 'Create filters'));
    const at = first.createdAt;
    for (const n of [1, 2]) await store.kvSet(`service-connection:conn_old${n}`, JSON.stringify({ ...first, id: `conn_old${n}`, reconnects: first.id,
      ownerId: 'alice', status: 'expired', why: `Attempt ${n}`, createdAt: at + n, updatedAt: at + n, notifiedAt: at + n }));
    await store.kvSet('service-connection:conn_newest', JSON.stringify({ ...first, id: 'conn_newest', status: 'requested', why: 'Newest reason', createdAt: at + 3, updatedAt: at + 3 }));
    // Another task's card, and another server's, are their own.
    const other = (await service.requestMcp(org, server, 'task_b', 'do', 'Mail'));
    const open = (await service.requestMcp(org, await service.resolveMcp('https://open.example/mcp'), 'task_a', 'do', 'Public data'));
    await service.reconcile(async () => true);
    const cards = (await service.all()).filter(c => ['requested', 'connecting', 'expired'].includes(c.status));
    expect(cards.map(c => c.id).sort()).toEqual(['conn_newest', open.id, other.id].sort());
    expect(await service.get(org, 'conn_newest')).toMatchObject({ why: 'Newest reason', supersedes: [first.id, 'conn_old1', 'conn_old2'] });
  });
  it('does not take an account already connected for a sign-in again it was asked for', async () => {
    const server = await service.resolveMcp('com.example/gmail');
    const redirect = 'https://tavya.example/mcp-callback';
    const account = (await service.requestMcp(org, server, 'task_a', 'do', 'Read my mail'));
    const started = await service.connect(org, 'alice', { id: account.id, redirect });
    await service.finishMcp(org, account.id, 'alice', new URL(started.url!).searchParams.get('state')!, 'code');
    const again = await service.requestReconnect(org, account.id, 'task_a', project, 'do', 'Missing the settings scope');
    await service.reconcile(async () => true);
    expect(await service.get(org, again.id)).toMatchObject({ status: 'requested', reconnects: account.id });
  });
  it('records why a sign-in came back unfinished, and the card stays to try again', async () => {
    const request = (await service.requestMcp(org, await service.resolveMcp('com.example/gmail'), 'task_a', 'do', 'Mail'));
    const started = await service.connect(org, 'alice', { id: request.id, redirect: 'https://tavya.example/mcp-callback' });
    const state = new URL(started.url!).searchParams.get('state')!;
    await expect(service.abandonMcp(org, request.id, 'alice', 'f'.repeat(64), 'access_denied')).rejects.toThrow('another session');
    await expect(service.abandonMcp(org, request.id, 'bob', state, 'access_denied')).rejects.toThrow('owner');
    expect(await service.abandonMcp(org, request.id, 'alice', state, 'invalid_scope', 'Some requested scopes are not allowed for this client.'))
      .toMatchObject({ status: 'expired', attempt: { error: 'The sign-in page said: Some requested scopes are not allowed for this client.' } });
    const told: unknown[] = []; await service.reconcile(async c => { told.push(c.attempt?.error); return true; });
    expect(told).toEqual(['The sign-in page said: Some requested scopes are not allowed for this client.']);
    // Trying again is a new attempt on the same card.
    const retried = await service.connect(org, 'alice', { id: request.id, redirect: 'https://tavya.example/mcp-callback' });
    expect(retried.connection).toMatchObject({ id: request.id, status: 'connecting' });
    await service.abandonMcp(org, request.id, 'alice', new URL(retried.url!).searchParams.get('state')!, 'access_denied');
    expect((await service.get(org, request.id)).attempt?.error).toBe('Access was declined on the sign-in page.');
  });
  it('connects servers without authentication immediately and expires abandoned sign-ins', async () => {
    vi.mocked(network.publicStreamFetch).mockResolvedValueOnce(new Response('{}', { status: 200 }));
    const open = (await service.requestMcp(org, await service.resolveMcp('https://open.example/mcp'), 'task_a', 'do', 'Public data'));
    expect(open.mcp!.auth).toBe('none');
    expect(await service.connect(org, 'alice', { id: open.id })).toEqual({ connection: expect.objectContaining({ status: 'active' }) });
    const oauth = (await service.requestMcp(org, await service.resolveMcp('https://mail.example/mcp'), 'task_a', 'do', 'Mail'));
    await service.connect(org, 'alice', { id: oauth.id, redirect: 'https://tavya.example/mcp-callback' });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000);
    expect((await service.refresh(org, oauth.id)).status).toBe('expired');
  });
});

describe('GitHub MCP connections', () => {
  // GitHub's MCP server authorizes through github.com/login/oauth, which offers
  // neither dynamic registration nor client metadata documents. Tavya signs in
  // with its own GitHub App instead.
  const GITHUB_MCP = 'https://api.githubcopilot.com/mcp/';
  let home: string, store: Store, service: ServiceConnections, org: string, project: string;
  let accounts: Record<string, string | undefined>;
  const github = {
    account: vi.fn(async (userId: string) => accounts[userId]),
    token: vi.fn(async (userId: string, accountId?: string) => {
      if (!accountId || accounts[userId] !== accountId) throw new Error('Connect GitHub on your profile, then try again.');
      return `ghu_${userId}_${accountId}`;
    }),
    authorizationUrl: vi.fn(async () => 'https://github.com/login/oauth/authorize?client_id=Iv1.tavya&state=kg_state'),
  };
  const callTool = vi.fn(async () => ({ content: [{ type: 'text', text: 'octocat' }] }));
  const open = vi.fn(async () => ({ listTools: async () => ({ tools: [] }), callTool, close: async () => {} }) as any);
  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'github-mcp-connections-'));
    store = (await Store.create(':memory:'));
    org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    project = (await store.createProject('Project', {}, org)).id;
    accounts = {};
    service = new ServiceConnections(store, new CredentialBroker(new Vault(path.join(home, 'vault'))), () => { throw new Error('Composio used'); }, open, github);
    vi.spyOn(network, 'publicStreamFetch').mockResolvedValue(new Response('', { status: 401 }));
    vi.spyOn(network, 'publicFetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
      if (req.url.startsWith('https://api.githubcopilot.com/.well-known/oauth-protected-resource'))
        return json({ resource: GITHUB_MCP, authorization_servers: ['https://github.com/login/oauth'], scopes_supported: ['repo'] });
      if (req.url.startsWith('https://github.com/.well-known/oauth-authorization-server')) return json({ issuer: 'https://github.com/login/oauth',
        authorization_endpoint: 'https://github.com/login/oauth/authorize', token_endpoint: 'https://github.com/login/oauth/access_token',
        response_types_supported: ['code'], code_challenge_methods_supported: ['S256'] });
      throw new Error(`Unexpected request ${req.url}`);
    });
  });
  afterEach(async () => { (await store.close()); fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); open.mockClear(); callTool.mockClear(); });

  it('uses the person’s GitHub sign-in at once when they have one', async () => {
    accounts.alice = '583231';
    const request = (await service.requestMcp(org, await service.resolveMcp(GITHUB_MCP), 'task_a', 'do', 'Read issues'));
    expect(request.mcp).toMatchObject({ url: GITHUB_MCP, auth: 'github' });
    const result = await service.connect(org, 'alice', { id: request.id, redirect: 'https://tavya.example/mcp-callback' });
    expect(result).toEqual({ connection: expect.objectContaining({ status: 'active' }) });
    expect(await service.execute(org, request.id, 'task_a', project, 'get_me', {})).toEqual({ content: [{ type: 'text', text: 'octocat' }] });
    expect(open).toHaveBeenLastCalledWith({ type: 'http', url: GITHUB_MCP }, { Authorization: 'Bearer ghu_alice_583231' });
    expect(JSON.stringify(await service.list(org, { taskId: 'task_a', projectId: project }))).not.toContain('ghu_');
    // The account stays pinned: removing that GitHub sign-in ends access instead of switching accounts.
    accounts.alice = '999';
    await expect(service.execute(org, request.id, 'task_a', project, 'get_me', {})).rejects.toThrow('reconnect');
    // Reconnecting it from Settings pins her current GitHub sign-in at once, on the same account.
    const again = await service.connect(org, 'alice', { id: request.id, restart: true, redirect: 'https://tavya.example/mcp-callback' });
    expect(again).toEqual({ connection: expect.objectContaining({ id: request.id, status: 'active' }) });
    expect(await service.execute(org, request.id, 'task_a', project, 'get_me', {})).toBeDefined();
    expect(open).toHaveBeenLastCalledWith({ type: 'http', url: GITHUB_MCP }, { Authorization: 'Bearer ghu_alice_999' });
    expect((await service.list(org, { ownerId: 'alice' })).map(c => c.id)).toEqual([request.id]);
  });

  it('sends a person without a GitHub sign-in through GitHub, then finishes once they return', async () => {
    const request = (await service.requestMcp(org, await service.resolveMcp(GITHUB_MCP), 'task_a', 'do', 'Read issues'));
    const started = await service.connect(org, 'alice', { id: request.id, redirect: 'https://tavya.example/mcp-callback' });
    expect(started).toMatchObject({ callback: 'github', url: expect.stringMatching(/^https:\/\/github\.com\/login\/oauth\/authorize/),
      connection: { status: 'connecting' } });
    expect(github.authorizationUrl).toHaveBeenCalledWith(org, 'alice');
    expect((await service.refresh(org, request.id)).status).toBe('connecting');
    accounts.alice = '583231';
    expect((await service.refresh(org, request.id)).status).toBe('active');
    expect(await service.execute(org, request.id, 'task_a', project, 'get_me', {})).toMatchObject({ content: expect.any(Array) });
    expect(open).toHaveBeenLastCalledWith({ type: 'http', url: GITHUB_MCP }, { Authorization: 'Bearer ghu_alice_583231' });
  });

  it('heals a GitHub request recorded before GitHub sign-in was supported', async () => {
    accounts.alice = '583231';
    const request = (await service.requestMcp(org, await service.resolveMcp(GITHUB_MCP), 'task_a', 'do', 'Read issues'));
    const legacy = { ...request, mcp: { ...request.mcp!, auth: 'oauth' as const } };
    (await store.kvSet(`service-connection:${request.id}`, JSON.stringify(legacy)));
    expect(await service.connect(org, 'alice', { id: request.id, redirect: 'https://tavya.example/mcp-callback' }))
      .toEqual({ connection: expect.objectContaining({ status: 'active', mcp: expect.objectContaining({ auth: 'github' }) }) });
  });

  it('says plainly when the installation has no GitHub App', async () => {
    const bare = new ServiceConnections(store, new CredentialBroker(new Vault(path.join(home, 'vault2'))), () => { throw new Error('Composio used'); }, open);
    const request = (await bare.requestMcp(org, await bare.resolveMcp(GITHUB_MCP), 'task_a', 'do', 'Read issues'));
    await expect(bare.connect(org, 'alice', { id: request.id, redirect: 'https://tavya.example/mcp-callback' }))
      .rejects.toThrow('GitHub sign-in is not set up');
  });
});
