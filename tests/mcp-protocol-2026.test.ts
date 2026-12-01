/**
 * MCP 2026-07-28 on every path (wiki features/mcp-support): tavya speaks it to
 * a server that offers it, and 2025-11-25 to one that does not; and serves it,
 * on its own MCP server, to a client that asks for it. The servers here are
 * built on the SDK v2 the 2026 way (tests/fixtures/modern-mcp.mjs): one that
 * refuses 2025-11-25 entirely is what servers become once it is dropped.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ServiceConnections } from '../src/integrations/service-connections.js';
import { McpElicitations } from '../src/platform/mcp-elicitations.js';
import { McpConnections } from '../src/mcp/connections/store.js';
import { prepareConnections } from '../src/mcp/connections/runtime.js';
import { connectWorldMcp } from '../src/mcp/connections/client.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import * as network from '../src/mcp/connections/http.js';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';
// @ts-expect-error a plain .mjs fixture
import { modernHandler } from './fixtures/modern-mcp.mjs';

const MODERN_URL = 'https://modern.example/mcp';
/** The public-network guard, routed in process to a fixture handler for `https://modern.example`; records what each request said. */
function routeTo(handler: { fetch: (request: Request) => Promise<Response> }) {
  const seen: Array<{ method: string; version: string | null }> = [];
  vi.spyOn(network, 'publicStreamFetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).origin !== 'https://modern.example') throw new Error(`Unexpected request ${request.url}`);
    const body = request.method === 'POST' ? await request.clone().json().catch(() => undefined) : undefined;
    seen.push({ method: body?.method ?? request.method, version: request.headers.get('mcp-protocol-version') });
    return handler.fetch(request);
  });
  return seen;
}
const result = (value: any) => JSON.parse(value.content[0].text);

describe('an app connection to a server that speaks only 2026-07-28', () => {
  let home: string, store: Store, broker: CredentialBroker, service: ServiceConnections, elicitations: McpElicitations;
  let org: string, project: string, seen: ReturnType<typeof routeTo>, told: string[];
  const task = 'task_modern', connection = 'conn_modern';
  const execute = (tool: string, args: Record<string, unknown> = {}) => service.execute(org, connection, task, project, tool, args, { role: 'do' }) as Promise<any>;
  const card = async () => {
    for (let i = 0; i < 200; i++) {
      const open = (await elicitations.records(task)).filter((r) => r.status === 'open' && !r.waiting);
      if (open.length) return open.at(-1)!;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('No card appeared');
  };

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-2026-'));
    store = await Store.create(':memory:');
    broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    project = (await store.createProject('Project', {}, org)).id;
    seen = routeTo(modernHandler({ legacy: 'reject' }));
    told = [];
    service = new ServiceConnections(store, broker, () => { throw new Error('Composio used'); });
    elicitations = new McpElicitations({ store, broker, pollMs: 20, waitMs: 5_000, tell: async (_taskId, _role, text) => { told.push(text); } });
    await store.kvSet(`service-connection:${connection}`, JSON.stringify({ id: connection, organizationId: org, ownerId: 'alice', toolkit: 'mcp', label: 'Modern mail',
      projectIds: [project], status: 'active', mcp: { type: 'http', url: MODERN_URL, auth: 'none' }, revision: 'r1', createdAt: 1, updatedAt: 1 }));
  });
  afterEach(async () => { await store.close(); fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); });

  it('lists its tools and calls them in 2026-07-28, never initializing', async () => {
    const tools = await service.tools(org, connection, task, project, 'filter');
    expect(tools.map((t) => t.slug)).toContain('create_filter');
    expect(tools.find((t) => t.slug === 'create_filter')).toMatchObject({ annotations: { destructiveHint: false } });
    expect(result(await execute('era'))).toEqual({ era: 'modern' });
    expect(seen.map((s) => s.method)).not.toContain('initialize');
    expect(seen.filter((s) => s.method !== 'server/discover').every((s) => s.version === '2026-07-28')).toBe(true);
  });

  it('declares elicitation on every request only where a person can answer', async () => {
    expect(result(await execute('capabilities'))).toEqual({});
    // The server refuses to ask a client that did not say it can (-32021): its words reach the agent.
    await expect(execute('create_filter', { from: 'github.com' })).rejects.toThrow('do not declare the required capability');
    service.elicitations = elicitations;
    expect(result(await execute('capabilities'))).toEqual({ elicitation: { form: {}, url: {} } });
  });

  it('asks the owner on a card and retries with the answer and the server\'s state', async () => {
    service.elicitations = elicitations;
    const call = execute('create_filter', { from: 'github.com' });
    const asked = await card();
    expect(asked).toMatchObject({ tool: 'create_filter', request: { message: 'Create a filter for mail from github.com?' }, deciders: { userId: 'alice' } });
    await elicitations.answer(task, asked.id, 'alice', 'accept', { label: 'GitHub' });
    expect(result(await call)).toEqual({ created: true, action: 'accept', content: { label: 'GitHub' } });
    // The retry was a fresh tools/call of the same tool.
    expect(seen.filter((s) => s.method === 'tools/call')).toHaveLength(2);
  });

  it('passes a decline on', async () => {
    service.elicitations = elicitations;
    const call = execute('create_filter', { from: 'github.com' });
    await elicitations.answer(task, (await card()).id, 'alice', 'decline');
    expect(result(await call)).toMatchObject({ created: false, action: 'decline' });
  });

  it('says "not done yet" when nobody answers, and gives the repeated call the answer', async () => {
    elicitations = new McpElicitations({ store, broker, pollMs: 20, waitMs: 150, tell: async (_taskId, _role, text) => { told.push(text); } });
    service.elicitations = elicitations;
    const first = await execute('create_filter', { from: 'github.com' });
    expect(first.content[0].text).toMatch(/^Not done yet: Modern mail asked .* to confirm/);
    const [waiting] = await elicitations.records(task);
    await elicitations.answer(task, waiting!.id, 'alice', 'accept', { label: 'GitHub' });
    expect(told[0]).toContain('accepted Modern mail');
    expect(result(await execute('create_filter', { from: 'github.com' }))).toMatchObject({ created: true, content: { label: 'GitHub' } });
  });

  it('sends the person to the server\'s page (URL mode)', async () => {
    service.elicitations = elicitations;
    const call = execute('open_bank');
    const asked = await card();
    expect(await elicitations.view(asked, 'alice')).toMatchObject({ mode: 'url', host: 'bank.example' });
    await elicitations.answer(task, asked.id, 'alice', 'accept');
    expect(result(await call)).toEqual({ action: 'accept' });
  });

  it('speaks 2026-07-28 to a server that offers both', async () => {
    vi.restoreAllMocks();
    seen = routeTo(modernHandler());
    expect(result(await execute('era'))).toEqual({ era: 'modern' });
  });
});

describe('a Tools connection and the harnesses that use it', () => {
  let dir: string, store: Store, broker: CredentialBroker, service: McpConnections, project: string, cleanup: (() => Promise<void>) | undefined;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-2026-runner-'));
    store = await Store.create(':memory:');
    broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
    service = new McpConnections(store, broker, 'org_personal');
    project = (await store.createProject('Project')).id;
  });
  afterEach(async () => { await cleanup?.(); cleanup = undefined; await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const runner = async (taskId: string, elicit?: Parameters<typeof prepareConnections>[6] extends infer T ? T extends { elicit?: infer E } ? E : never : never) => {
    const world = await new WorktreeProvider(path.join(dir, 'worlds')).create({ taskId, base: 'main' });
    const c = await service.save({ label: 'Modern tools', transport: { type: 'stdio', command: process.execPath,
      args: [path.resolve('tests/fixtures/modern-mcp.mjs'), 'stdio'] }, auth: 'none' }, project);
    const servers = await prepareConnections(service, world, [c.id], project, taskId, (fn) => { cleanup = fn; }, undefined, elicit ? { elicit } : {});
    return { world, server: servers[0]! };
  };

  it('serves a harness that speaks 2026-07-28 and one that speaks 2025-11-25', async () => {
    const { world, server } = await runner('both');
    // The API harness's client: it asks, and the runner answers in 2026-07-28.
    const modern = await connectWorldMcp(world, server);
    try {
      expect(modern.getProtocolEra()).toBe('modern');
      expect((await modern.listTools()).tools.map((t) => t.name)).toContain('find_report');
      expect(result(await modern.callTool({ name: 'era', arguments: {} }))).toEqual({ era: 'legacy' });
    } finally { await modern.close(); }
    // Claude Code and Codex today: an initialize session.
    const legacy = new Client({ name: 'harness', version: '1' });
    await legacy.connect(new StdioClientTransport({ command: server.command, args: server.args!, env: { ...process.env, ...server.env } as Record<string, string>, stderr: 'ignore' }));
    try {
      expect(legacy.getProtocolEra()).toBe('legacy');
      expect((await legacy.listTools()).tools.map((t) => t.name)).toContain('find_report');
    } finally { await legacy.close(); }
  });

  it('asks the person for a server written the 2026 way, through its own session', async () => {
    const asked: unknown[] = [];
    const { world, server } = await runner('ask', async ({ params }) => { asked.push(params); return { answer: { action: 'accept', content: { label: 'GitHub' } } }; });
    const client = await connectWorldMcp(world, server);
    try {
      expect(result(await client.callTool({ name: 'create_filter', arguments: { from: 'github.com' } }, { timeout: 60_000 })))
        .toEqual({ created: true, action: 'accept', content: { label: 'GitHub' } });
      expect(asked).toEqual([expect.objectContaining({ message: 'Create a filter for mail from github.com?' })]);
    } finally { await client.close(); }
  });
});

describe('tavya\'s own MCP server', () => {
  let f: AppGrantFixture;
  beforeAll(async () => { f = await appGrantFixture(); });
  afterAll(async () => { await f.g.close(); });

  it('answers a client that speaks only 2026-07-28 at /mcp, and one that initializes', async () => {
    const tokens = await f.deviceLogin({}, 'mcp-full');
    const headers = { authorization: `Bearer ${tokens.access_token}` };
    const modern = new Client({ name: 'modern-client', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
    await modern.connect(new StreamableHTTPClientTransport(new URL(`${f.g.url}/mcp`), { requestInit: { headers } }));
    try {
      expect(modern.getProtocolEra()).toBe('modern');
      expect((await modern.listTools()).tools.map((t) => t.name)).toContain('search_tasks');
      const me = await modern.callTool({ name: 'platform_request', arguments: { method: 'GET', path: '/api/user/me' } });
      expect(JSON.parse((me.content[0] as { text: string }).text)).toMatchObject({ id: f.user.id });
    } finally { await modern.close(); }
    const legacy = new Client({ name: 'legacy-client', version: '1' });
    await legacy.connect(new StreamableHTTPClientTransport(new URL(`${f.g.url}/mcp`), { requestInit: { headers } }));
    try {
      expect(legacy.getProtocolEra()).toBe('legacy');
      expect((await legacy.listTools()).tools.length).toBeGreaterThan(10);
    } finally { await legacy.close(); }
  });

  it('serves its agents\' harnesses over stdio in either revision', async () => {
    for (const mode of [{ pin: '2026-07-28' }, 'legacy'] as const) {
      const client = new Client({ name: 'agent', version: '1' }, { versionNegotiation: { mode } });
      await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', path.resolve('src/mcp/stdio.ts')],
        env: { ...process.env, KARMAX_GATEWAY_URL: f.g.url, KARMAX_TOKEN: 'none' } as Record<string, string>, stderr: 'ignore' }));
      try {
        expect(client.getProtocolEra()).toBe(mode === 'legacy' ? 'legacy' : 'modern');
        expect((await client.listTools()).tools.map((t) => t.name)).toContain('read_wiki');
      } finally { await client.close(); }
    }
  });
});
