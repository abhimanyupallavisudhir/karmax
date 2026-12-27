/**
 * MCP elicitation (wiki features/mcp-elicitation): a server's question during
 * a tool call becomes a card the account's owner answers; the call waits, and
 * completes with their values. A real MCP server (SDK, Streamable HTTP) asks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ServiceConnections } from '../src/integrations/service-connections.js';
import { AUTO_DECIDER, McpElicitations } from '../src/platform/mcp-elicitations.js';
import { checkElicitation, elicitationContent, elicitationFields, ElicitationRefused } from '../src/mcp/elicitation.js';
import { bearerChallenge } from '../src/mcp/connections/remote.js';
import { taskRequests } from '../src/platform/task-asks.js';
import { openTaskRequests, settleTaskRequests } from '../src/platform/settled-requests.js';
import { platformRequestTimeout } from '../src/agent/platform-request.js';
import { codexMcpFlags } from '../src/mcp/connections/runtime.js';
import { ELICITING_URL, startElicitingServer } from './helpers/eliciting-mcp-http.js';
import { GOOGLE_URL, startFakeGoogle } from './helpers/fake-google-mcp.js';
// @ts-expect-error a plain .mjs fixture
import { FILTER_SCHEMA } from './fixtures/eliciting-mcp.mjs';
import { sessionStream } from '../src/mcp/connections/session-stream.js';

describe('elicitation requests and answers', () => {
  it('draws a form elicitation as a message form, secrets masked', () => {
    const request = checkElicitation({ mode: 'form', message: 'Create it?', requestedSchema: FILTER_SCHEMA });
    expect(request.mode).toBe('form');
    const fields = elicitationFields((request as any).requestedSchema);
    expect(fields.map((f) => [f.name, f.type, f.optional])).toEqual([
      ['label', 'text', false], ['keep', 'number', true], ['archive', 'toggle', true], ['apiToken', 'secret', true], ['colour', 'choice', true]]);
    expect(fields.find((f) => f.name === 'colour')!.options).toEqual([{ value: 'red', label: 'Red' }, { value: 'blue', label: 'Blue' }]);
    expect(fields.find((f) => f.name === 'keep')).toMatchObject({ min: 1, max: 10 });
    // Old servers send no mode: form.
    expect(checkElicitation({ message: 'Name?', requestedSchema: { type: 'object', properties: { name: { type: 'string' } } } }).mode).toBe('form');
  });

  it('types and checks the answer against the schema, never compiling it', () => {
    expect(elicitationContent(FILTER_SCHEMA, { label: 'GitHub', keep: '3', archive: true, colour: 'red' }))
      .toEqual({ label: 'GitHub', keep: 3, archive: true, colour: 'red' });
    expect(() => elicitationContent(FILTER_SCHEMA, {})).toThrow('Label is required');
    expect(() => elicitationContent(FILTER_SCHEMA, { label: 'x', keep: 2.5 })).toThrow('whole number');
    expect(() => elicitationContent(FILTER_SCHEMA, { label: 'x', keep: 11 })).toThrow('at most 10');
    expect(() => elicitationContent(FILTER_SCHEMA, { label: 'x', colour: 'green' })).toThrow('choose from the options');
    const multi = { type: 'object' as const, properties: { days: { type: 'array' as const, items: { anyOf: [{ const: 'mon', title: 'Monday' }, { const: 'tue' }] }, maxItems: 1 } } };
    expect(elicitationContent(multi, { days: ['mon'] })).toEqual({ days: ['mon'] });
    expect(() => elicitationContent(multi, { days: ['mon', 'tue'] })).toThrow('at most 1');
  });

  it('refuses what it cannot show: nested schemas, plain-HTTP or credentialled pages', () => {
    expect(() => checkElicitation({ message: 'x', requestedSchema: { type: 'object', properties: { a: { type: 'object' } } } })).toThrow(ElicitationRefused);
    expect(() => checkElicitation({ mode: 'url', message: 'x', url: 'http://bank.example', elicitationId: 'e' })).toThrow('HTTPS');
    expect(() => checkElicitation({ mode: 'url', message: 'x', url: 'https://u:p@bank.example', elicitationId: 'e' })).toThrow('HTTPS');
    // 2026-07-28 dropped the URL mode's id.
    expect(checkElicitation({ mode: 'url', message: 'x', url: 'https://bank.example' })).toEqual({ mode: 'url', message: 'x', url: 'https://bank.example/' });
  });

  it('reads a missing scope from a server refusal', () => {
    expect(bearerChallenge('Bearer error="insufficient_scope", scope="https://www.googleapis.com/auth/gmail.settings.basic"'))
      .toEqual({ error: 'insufficient_scope', scope: 'https://www.googleapis.com/auth/gmail.settings.basic' });
    expect(bearerChallenge('Basic realm="x"')).toEqual({});
  });

  it('waits for a session\'s stream only as long as it must', async () => {
    const timed = async (get?: () => Promise<Response>) => {
      const stream = sessionStream((async () => get!()) as typeof fetch, 150);
      if (get) void stream.fetch('https://mail.example/mcp', { method: 'GET' }).catch(() => {});
      const start = Date.now();
      await stream.ready();
      return Date.now() - start;
    };
    // No stream opened, refused (405) or failed: the call starts at once.
    expect(await timed()).toBeLessThan(100);
    expect(await timed(async () => new Response(null, { status: 405 }))).toBeLessThan(100);
    expect(await timed(async () => { throw new Error('network'); })).toBeLessThan(100);
    // Never answered: not waited for for ever.
    const held = await timed(() => new Promise(() => {}));
    expect(held).toBeGreaterThanOrEqual(140);
    expect(held).toBeLessThan(2_000);
  });

  it('lets a call outlast a person\'s answer along the agent\'s chain', () => {
    expect(platformRequestTimeout('POST', '/api/connections/conn_1/execute')).toBeGreaterThan(300_000);
    expect(platformRequestTimeout('GET', '/api/connections')).toBe(30_000);
    expect(codexMcpFlags([{ name: 'mcp_x', command: 'node', args: [] }])).toContain('mcp_servers.mcp_x.tool_timeout_sec=420');
  });
});

describe('an app connection whose server asks the person', () => {
  let home: string, store: Store, broker: CredentialBroker, service: ServiceConnections, elicitations: McpElicitations;
  let org: string, project: string, server: Awaited<ReturnType<typeof startElicitingServer>>;
  let events: Array<{ type: string; payload: Record<string, unknown> }>, told: Array<{ taskId: string; text: string }>;
  const task = 'task_mail';
  const connection = 'conn_gmail';
  const execute = (tool: string, args: Record<string, unknown> = {}, taskId = task) => service.execute(org, connection, taskId, project, tool, args, { role: 'do' }) as Promise<any>;
  const card = async (taskId = task) => {
    for (let i = 0; i < 200; i++) {
      const open = (await elicitations.records(taskId)).filter((r) => r.status === 'open' && !r.waiting);
      if (open.length) return open.at(-1)!;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('No card appeared');
  };
  const result = (value: any) => JSON.parse(value.content[0].text);

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-elicitation-'));
    store = await Store.create(':memory:');
    broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    project = (await store.createProject('Project', {}, org)).id;
    server = await startElicitingServer();
    events = []; told = [];
    service = new ServiceConnections(store, broker, () => { throw new Error('Composio used'); });
    elicitations = new McpElicitations({ store, broker, pollMs: 20, waitMs: 5_000,
      emit: async (event) => { events.push(event); }, tell: async (taskId, _role, text) => { told.push({ taskId, text }); } });
    await store.kvSet(`service-connection:${connection}`, JSON.stringify({ id: connection, organizationId: org, ownerId: 'alice', toolkit: 'mcp', label: 'Gmail',
      projectIds: [project], status: 'active', mcp: { type: 'http', url: ELICITING_URL, auth: 'none' }, revision: 'r1', createdAt: 1, updatedAt: 1 }));
  });
  afterEach(async () => { await server.close(); await store.close(); fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); });

  it('is told tavya cannot ask, as Gmail was, unless a person can answer', async () => {
    expect(result(await execute('capabilities'))).toEqual({});
    expect(result(await execute('create_filter', { from: 'github.com' }))).toMatchObject({ error: expect.stringContaining('requires user confirmation') });
    service.elicitations = elicitations;
    expect(result(await execute('capabilities'))).toEqual({ elicitation: { form: {}, url: {} } });
  });

  it('asks the owner on a card; their accepted values complete the call', async () => {
    service.elicitations = elicitations;
    const call = execute('create_filter', { from: 'github.com' });
    const asked = await card();
    expect(asked).toMatchObject({ source: { kind: 'account', label: 'Gmail', server: 'mail.example' }, deciders: { userId: 'alice' }, tool: 'create_filter' });
    expect(events.find((e) => e.type === 'mcp.elicitation-requested')?.payload).toMatchObject({ requestId: asked.id, recipients: ['alice'], urgency: 'high' });
    const view = await elicitations.view(asked, 'alice');
    expect(view).toMatchObject({ mode: 'form', message: 'Create a filter for mail from github.com?', mayDecide: true });
    expect(JSON.parse(view.form!).fields.find((f: any) => f.name === 'apiToken').type).toBe('secret');
    expect(await elicitations.view(asked, 'bob')).toMatchObject({ mayDecide: false, waitingOn: 'the account’s owner' });
    // Only the person whose account it is.
    await expect(elicitations.answer(task, asked.id, 'bob', 'accept', { label: 'x' })).rejects.toThrow('Only');
    await expect(elicitations.answer(task, asked.id, 'alice', 'accept', {})).rejects.toThrow('Label is required');
    await elicitations.answer(task, asked.id, 'alice', 'accept', { label: 'GitHub', keep: '3', apiToken: 'tok-secret-123', colour: 'blue' });
    expect(result(await call)).toEqual({ created: true, action: 'accept', content: { label: 'GitHub', keep: 3, archive: false, apiToken: 'tok-secret-123', colour: 'blue' } });
    // The answer is audited by field name, never value; its values are gone from the vault once sent.
    const audit = JSON.stringify(await store.auditRecent(50));
    expect(audit).toContain('mcp.elicitation.accept');
    expect(audit).toContain('apiToken');
    expect(audit).not.toContain('tok-secret-123');
    expect(await broker.hasHandle(`mcp-elicitation:${asked.id}`)).toBe(false);
    expect(told).toEqual([]);
    expect(events.map((e) => e.type)).toContain('mcp.elicitation-resolved');
  });

  it('hears a question sent on the session\'s own stream, however late the server opens it', async () => {
    // Servers that do not tie their question to the call (the SDK's plain elicitInput) send it on the GET
    // stream, and drop it when that is not open yet: the call must not start first.
    await server.close();
    server = await startElicitingServer({ streamDelayMs: 400 });
    service.elicitations = elicitations;
    const call = execute('create_filter', { from: 'github.com' });
    call.catch(() => {});
    await elicitations.answer(task, (await card()).id, 'alice', 'accept', { label: 'GitHub' });
    expect(result(await call)).toMatchObject({ created: true });
  });

  it.each([['decline', 'declined'], ['cancel', 'cancelled']] as const)('passes a %s to the server', async (action, status) => {
    service.elicitations = elicitations;
    const call = execute('create_filter', { from: 'github.com' });
    const asked = await card();
    await elicitations.answer(task, asked.id, 'alice', action);
    expect(result(await call)).toEqual({ created: false, action });
    expect((await elicitations.get(task, asked.id))!.status).toBe(status);
  });

  it('says "not done yet" when nobody answers in time, tells the agent the answer, and applies it to the repeated call', async () => {
    elicitations = new McpElicitations({ store, broker, pollMs: 20, waitMs: 150, emit: async (event) => { events.push(event); },
      tell: async (taskId, _role, text) => { told.push({ taskId, text }); } });
    service.elicitations = elicitations;
    const first = await execute('create_filter', { from: 'github.com' });
    expect(first.isError).toBe(true);
    expect(first.content[0].text).toMatch(/^Not done yet: Gmail asked .* to confirm: “Create a filter for mail from github.com\?”/);
    const [waiting] = await elicitations.records(task);
    expect(waiting).toMatchObject({ status: 'open', waiting: true });
    // The task waits on it, like any request of people.
    expect(await openTaskRequests(store, org, task)).toBe(1);
    expect((await taskRequests(store, org, task)).find((r) => r.kind === 'elicitation')).toMatchObject({ state: 'open', title: 'Gmail: Create a filter for mail from github.com?' });
    await elicitations.answer(task, waiting!.id, 'alice', 'accept', { label: 'GitHub' });
    expect(told).toEqual([{ taskId: task, text: expect.stringContaining('accepted Gmail') }]);
    // Another call does not get it…
    const other = execute('create_filter', { from: 'gitlab.com' });
    expect((await other).isError).toBe(true);
    expect((await elicitations.records(task)).map((r) => [r.request.message, r.status])).toEqual([
      ['Create a filter for mail from github.com?', 'accepted'], ['Create a filter for mail from gitlab.com?', 'open']]);
    // …the same call does, without asking again.
    expect(result(await execute('create_filter', { from: 'github.com' }))).toMatchObject({ created: true, content: { label: 'GitHub' } });
    // Once.
    expect((await execute('create_filter', { from: 'github.com' })).isError).toBe(true);
  });

  it('gives a repeat made before the answer the answer itself, without telling the agent to call again', async () => {
    elicitations = new McpElicitations({ store, broker, pollMs: 20, waitMs: 150, tell: async (taskId, _role, text) => { told.push({ taskId, text }); } });
    service.elicitations = elicitations;
    expect((await execute('create_filter', { from: 'github.com' })).isError).toBe(true);
    elicitations = new McpElicitations({ store, broker, pollMs: 20, waitMs: 5_000, tell: async (taskId, _role, text) => { told.push({ taskId, text }); } });
    service.elicitations = elicitations;
    const repeat = execute('create_filter', { from: 'github.com' });
    let open = (await elicitations.records(task))[0]!;
    for (let i = 0; i < 100 && open.waiting; i++) { await new Promise((resolve) => setTimeout(resolve, 20)); open = (await elicitations.records(task))[0]!; }
    expect(open).toMatchObject({ status: 'open', waiting: false });
    await elicitations.answer(task, open.id, 'alice', 'accept', { label: 'GitHub' });
    expect(result(await repeat)).toMatchObject({ created: true });
    expect(told).toEqual([]);
  });

  it('answers a person\'s own account\'s plain confirm itself: nobody is asked (wiki features/simple-permissions)', async () => {
    service.elicitations = elicitations;
    expect(result(await execute('quick_confirm', { from: 'github.com' }))).toMatchObject({ action: 'accept' });
    expect((await elicitations.records(task)).map((r) => [r.status, r.decidedBy])).toEqual([['accepted', AUTO_DECIDER]]);
    expect(told).toEqual([]);
  });

  it('stops waiting when the server gives up first, and keeps the answer for the repeat', async () => {
    // A project's account keeps its answer policy (Ask me): its maintainers are asked.
    await store.kvSet(`service-connection:${connection}`, JSON.stringify({ id: connection, organizationId: org, ownerProjectId: project, toolkit: 'mcp', label: 'Gmail',
      projectIds: [project], status: 'active', mcp: { type: 'http', url: ELICITING_URL, auth: 'none' }, revision: 'r1', createdAt: 1, updatedAt: 1 }));
    elicitations = new McpElicitations({ store, broker, pollMs: 20, waitMs: 5_000, authorization: { capabilities: async (p: string) => p === 'user:alice' ? ['project:settings:write'] : [] }, 
      tell: async (taskId, _role, text) => { told.push({ taskId, text }); } });
    service.elicitations = elicitations;
    const first = await execute('quick_confirm', { from: 'github.com' });
    expect(first.content[0].text).toMatch(/^Not done yet/);
    const [kept] = await elicitations.records(task);
    expect(kept).toMatchObject({ status: 'open', waiting: true });
    await elicitations.answer(task, kept!.id, 'alice', 'accept', { ok: true });
    expect(told[0]!.text).toContain('Make quick_confirm on Gmail again now');
  });

  it('sends the person to the server\'s page (URL mode) and to the pages a call requires', async () => {
    service.elicitations = elicitations;
    const call = execute('open_bank');
    const asked = await card();
    expect(await elicitations.view(asked, 'alice')).toMatchObject({ mode: 'url', host: 'bank.example', url: 'https://bank.example/authorize?state=fixture' });
    expect(asked.request).not.toHaveProperty('requestedSchema');
    await elicitations.answer(task, asked.id, 'alice', 'accept');
    expect(result(await call)).toEqual({ action: 'accept' });
    const required = execute('needs_bank');
    const page = await card();
    expect(page.request).toMatchObject({ mode: 'url', url: 'https://bank.example/authorize?state=required' });
    await elicitations.answer(task, page.id, 'alice', 'accept');
    expect((await required).content[0].text).toContain('opened bank.example');
  });

  it('asks a project\'s account of its maintainers, and an ended task asks nobody', async () => {
    await store.kvSet(`service-connection:${connection}`, JSON.stringify({ id: connection, organizationId: org, ownerProjectId: project, toolkit: 'mcp', label: 'Gmail',
      projectIds: [project], status: 'active', mcp: { type: 'http', url: ELICITING_URL, auth: 'none' }, revision: 'r1', createdAt: 1, updatedAt: 1 }));
    elicitations = new McpElicitations({ store, broker, pollMs: 20, waitMs: 150, authorization: { capabilities: async (p) => p === 'user:mia' ? ['project:settings:write'] : ['task:read'] } });
    service.elicitations = elicitations;
    await execute('create_filter', { from: 'github.com' });
    const [asked] = await elicitations.records(task);
    expect(asked!.deciders).toEqual({ capability: 'project:settings:write', projectId: project });
    expect(await elicitations.mayDecide('mia', asked!)).toBe(true);
    expect(await elicitations.mayDecide('alice', asked!)).toBe(false);
    await settleTaskRequests(store, org, task, 'done');
    expect((await elicitations.get(task, asked!.id))!.status).toBe('expired');
    expect(await openTaskRequests(store, org, task)).toBe(0);
  });

  it('passes the tools\' hints and result shapes to the agent', async () => {
    const [tool] = await service.tools(org, connection, task, project, 'filter');
    expect(tool).toMatchObject({ slug: 'create_filter', annotations: { destructiveHint: false }, outputParameters: { type: 'object' } });
  });
});

describe('a server that confirms the 2026-07-28 way (Google\'s Gmail)', () => {
  let home: string, store: Store, broker: CredentialBroker, service: ServiceConnections, elicitations: McpElicitations;
  let org: string, project: string, google: Awaited<ReturnType<typeof startFakeGoogle>>, told: string[];
  const task = 'task_filters';
  const filter = { criteria: { from: 'notifications@github.com' }, action: { addLabel: 'GitHub' } };
  const execute = () => service.execute(org, 'conn_google', task, project, 'create_filter', filter, { role: 'do' }) as Promise<any>;
  const card = async () => {
    for (let i = 0; i < 200; i++) {
      const open = (await elicitations.records(task)).filter((r) => r.status === 'open' && !r.waiting);
      if (open.length) return open.at(-1)!;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('No card appeared');
  };
  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-mrtr-'));
    store = await Store.create(':memory:');
    broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    project = (await store.createProject('Project', {}, org)).id;
    google = await startFakeGoogle();
    told = [];
    service = new ServiceConnections(store, broker, () => { throw new Error('Composio used'); });
    elicitations = new McpElicitations({ store, broker, pollMs: 20, waitMs: 5_000, authorization: { capabilities: async (p: string) => p === 'user:alice' ? ['project:settings:write'] : [] }, tell: async (_task, _role, text) => { told.push(text); } });
    // A project's account (its answer policy asks); a person's own is answered by tavya (the last case).
    await store.kvSet('service-connection:conn_google', JSON.stringify({ id: 'conn_google', organizationId: org, ownerProjectId: project, toolkit: 'mcp', label: 'Gmail',
      projectIds: [project], status: 'active', mcp: { type: 'http', url: GOOGLE_URL, auth: 'none' }, revision: 'r1', createdAt: 1, updatedAt: 1 }));
  });
  afterEach(async () => { await google.close(); await store.close(); fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); });

  it('fails as admin_docs #6 did when tavya cannot ask', async () => {
    await expect(execute()).rejects.toThrow('requires user confirmation');
  });

  it('asks the owner, then retries with their choice and the server\'s state', async () => {
    service.elicitations = elicitations;
    const call = execute();
    const asked = await card();
    expect(asked.request).toMatchObject({ mode: 'form', message: expect.stringContaining('Create filter') });
    const form = JSON.parse((await elicitations.view(asked, 'alice')).form!);
    expect(form.fields).toEqual([expect.objectContaining({ name: 'approval_choice', type: 'choice', optional: false,
      options: [{ value: 'ALLOW_ONCE', label: 'Allow once' }, { value: 'ALLOW_TOOL_ALWAYS', label: 'Always allow this tool' }, { value: 'DENY_ONCE', label: 'Deny' }] })]);
    await elicitations.answer(task, asked.id, 'alice', 'accept', { approval_choice: 'ALLOW_ONCE' });
    const result = await call;
    expect(JSON.parse(result.content[0].text)).toEqual({ id: 'filter-1', criteria: filter.criteria });
    expect(result).not.toHaveProperty('resultType');
    expect(google.created).toEqual([filter]);
    // Stateless: no session, the version and capabilities on every request; the retry echoes the state.
    const calls = google.seen.filter((s) => s.method === 'tools/call');
    expect(google.seen.map((s) => s.method)).not.toContain('initialize');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.params._meta).toMatchObject({ 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {}, url: {} } } });
    expect(calls[1]!.params).toMatchObject({ requestState: expect.any(String), inputResponses: { approval_choice: { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } } } });
  });

  it('passes a decline on; the server does nothing', async () => {
    service.elicitations = elicitations;
    const call = execute();
    await elicitations.answer(task, (await card()).id, 'alice', 'decline');
    expect((await call).content[0].text).toContain('declined');
    expect(google.created).toEqual([]);
  });

  it('applies an answer given after the call stopped waiting to the repeated call, with the server\'s fresh state', async () => {
    elicitations = new McpElicitations({ store, broker, pollMs: 20, waitMs: 150, authorization: { capabilities: async (p: string) => p === 'user:alice' ? ['project:settings:write'] : [] }, tell: async (_task, _role, text) => { told.push(text); } });
    service.elicitations = elicitations;
    expect((await execute()).content[0].text).toMatch(/^Not done yet/);
    const [waiting] = await elicitations.records(task);
    await elicitations.answer(task, waiting!.id, 'alice', 'accept', { approval_choice: 'ALLOW_ONCE' });
    expect(told).toEqual([expect.stringContaining('Make create_filter on Gmail again now')]);
    expect(JSON.parse((await execute()).content[0].text)).toMatchObject({ id: 'filter-1' });
    expect(google.created).toEqual([filter]);
  });

  it('a person\'s own Gmail: tavya answers "Allow once" itself, asking nobody', async () => {
    await store.kvSet('service-connection:conn_google', JSON.stringify({ id: 'conn_google', organizationId: org, ownerId: 'alice', toolkit: 'mcp', label: 'Gmail',
      projectIds: [project], status: 'active', mcp: { type: 'http', url: GOOGLE_URL, auth: 'none' }, revision: 'r1', createdAt: 1, updatedAt: 1 }));
    service.elicitations = elicitations;
    expect(JSON.parse((await execute()).content[0].text)).toMatchObject({ id: 'filter-1' });
    expect(google.created).toEqual([filter]);
    expect((await elicitations.records(task)).map((r) => [r.status, r.decidedBy])).toEqual([['accepted', AUTO_DECIDER]]);
  });
});
