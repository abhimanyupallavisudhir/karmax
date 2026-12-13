import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';

/** tavya as a remote MCP server at /mcp, authenticated by the OAuth bearer. */
let f: AppGrantFixture;
beforeAll(async () => { f = await appGrantFixture(); });
afterAll(async () => { await f.g.close(); });

async function connect(bearer: string) {
  const client = new Client({ name: 'remote-mcp-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${f.g.url}/mcp`),
    { requestInit: { headers: { authorization: `Bearer ${bearer}` } } }));
  return client;
}
const text = (result: any) => result.content.map((part: any) => part.text).join('\n');

describe('remote MCP server', () => {
  it('challenges an unauthenticated client towards the protected-resource metadata', async () => {
    const response = await fetch(`${f.g.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${f.g.url}/.well-known/oauth-protected-resource"`);
    const resource = await (await fetch(`${f.g.url}/.well-known/oauth-protected-resource`)).json();
    expect(resource).toMatchObject({ resource: `${f.g.url}/mcp`, authorization_servers: [f.g.url] });
    expect(await (await fetch(`${f.g.url}/.well-known/oauth-protected-resource/mcp`)).json()).toEqual(resource);
    const bad = await fetch(`${f.g.url}/mcp`, { method: 'POST', headers: { authorization: 'Bearer tva_bogus', 'content-type': 'application/json' }, body: '{}' });
    expect(bad.status).toBe(401);
    expect(bad.headers.get('www-authenticate')).toContain('error="invalid_token"');
    // CORS preflight for browser-based clients.
    const preflight = await fetch(`${f.g.url}/mcp`, { method: 'OPTIONS', headers: { origin: 'https://inspector.example', 'access-control-request-method': 'POST' } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-headers')).toContain('authorization');
  });

  it('initializes, lists the out-of-task tools and runs them with the caller’s authority', async () => {
    const tokens = await f.deviceLogin({}, 'mcp-full');
    const client = await connect(tokens.access_token);
    try {
      expect(client.getServerVersion()?.name).toBe('tavya');
      const tools = (await client.listTools()).tools;
      const names = tools.map((tool) => tool.name);
      // Each tool says what it is called and whether it reads, changes or can remove: directories of
      // MCP servers require it, and a client asks the person before a call accordingly.
      for (const tool of tools) {
        expect(tool.title, tool.name).toMatch(/^[A-Z]/);
        expect(typeof tool.annotations?.readOnlyHint, tool.name).toBe('boolean');
        expect(typeof tool.annotations?.destructiveHint, tool.name).toBe('boolean');
        expect(tool.annotations!.readOnlyHint && tool.annotations!.destructiveHint, tool.name).toBe(false);
      }
      const hints = (name: string) => { const tool = tools.find((candidate) => candidate.name === name)!; return [tool.title, tool.annotations!.readOnlyHint, tool.annotations!.destructiveHint]; };
      expect(hints('search_tasks')).toEqual(['Search tasks', true, false]);
      expect(hints('create_task')).toEqual(['Create a task', false, false]);
      expect(hints('platform_request')).toEqual(['Call the API', false, true]);
      expect(names).toEqual(expect.arrayContaining(['create_task', 'list_tasks', 'get_task', 'search_tasks', 'find_task',
        'signal_task', 'message_agent', 'tag_task', 'set_task_priority', 'get_conversation', 'read_wiki', 'search_wiki',
        'list_events', 'describe_platform', 'platform_request', 'list_connections']));
      for (const taskBound of ['open_pr', 'pause', 'start_job', 'stop_job', 'create_review_info', 'signal_completion',
        'raise_to_parent', 'escalate_to_human', 'request_permission', 'publish_task_branch', 'save_skill', 'get_credential'])
        expect(names).not.toContain(taskBound);
      const listed = await client.callTool({ name: 'platform_request', arguments: { method: 'GET', path: '/api/projects' } });
      expect(listed.isError).toBeFalsy();
      expect(text(listed)).toContain(f.site.id);
      const me = await client.callTool({ name: 'platform_request', arguments: { method: 'GET', path: '/api/user/me' } });
      expect(JSON.parse(text(me))).toMatchObject({ id: f.user.id, via: { kind: 'cli' } });
    } finally { await client.close(); }
  });

  // pramana#137: get_task answered null for a task that has not started.
  it('get_task reads the prompt of a task waiting for its trigger', async () => {
    const waiting = await f.g.store.createTask({ projectId: f.site.id, title: 'Fix it', workflow: 'software-dev', workflowVersion: '1.28.0',
      params: { prompt: 'Look for a duplicate first.', triggers: [{ kind: 'event', type: 'app.error' }], triggerState: 'armed' } as any });
    const client = await connect((await f.deviceLogin({}, 'mcp-armed')).access_token);
    try {
      const read = await client.callTool({ name: 'get_task', arguments: { taskId: waiting.id } });
      expect(read.isError).toBeFalsy();
      expect(JSON.parse(text(read))).toMatchObject({ state: 'armed', params: { prompt: 'Look for a duplicate first.' } });
    } finally { await client.close(); }
  });

  it('refuses a tool call the token’s capabilities do not allow', async () => {
    const tokens = await f.deviceLogin({ level: 'viewer', projectIds: [f.site.id] }, 'mcp-viewer');
    const client = await connect(tokens.access_token);
    try {
      const refused = await client.callTool({ name: 'create_task', arguments: { projectId: f.site.id, title: 'no', prompt: 'no' } });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toMatch(/permission denied.*task:create/);
      const outside = await client.callTool({ name: 'platform_request', arguments: { method: 'GET', path: `/api/projects/${f.docs.id}` } });
      expect(outside.isError).toBe(true);
    } finally { await client.close(); }
  });

  it('accepts a personal access token, and stops at once when it is revoked', async () => {
    const created = await f.call('POST', '/api/user/tokens', { cookie: f.cookie }, { name: 'mcp pat', expiresInDays: 1 });
    const client = await connect(created.body.token);
    try {
      expect((await client.listTools()).tools.length).toBeGreaterThan(10);
      await f.call('DELETE', `/api/user/app-grants/${created.body.id}`);
      await expect(client.listTools()).rejects.toThrow();
    } finally { await client.close().catch(() => {}); }
  });
});

describe('MCP Registry entry', () => {
  it('lists the hosted /mcp endpoint under the tavya.io namespace', async () => {
    const fs = await import('node:fs');
    const entry = JSON.parse(fs.readFileSync(new URL('../server.json', import.meta.url), 'utf8'));
    expect(entry.$schema).toMatch(/^https:\/\/static\.modelcontextprotocol\.io\/schemas\/[\d-]+\/server\.schema\.json$/);
    expect(entry.name).toBe('io.tavya/tavya');
    expect(entry.description.length).toBeLessThanOrEqual(100); // the registry's limit
    expect(entry.remotes).toEqual([{ type: 'streamable-http', url: 'https://tavya.io/mcp' }]);
  });
});

describe('MCP Registry domain proof', () => {
  it('serves tavya.io\'s registry key on tavya.io only, or an installation\'s own', async () => {
    const { mcpRegistryAuth } = await import('../src/gateway/oauth-routes.js');
    expect(mcpRegistryAuth('https://tavya.io', {})).toBe('v=MCPv1; k=ed25519; p=6oEDCCfsbXqtZvKsztgRTtzV7iOM9O5GHzuICOW1Fm0=');
    expect(mcpRegistryAuth('https://other.example', {})).toBeUndefined();
    expect(mcpRegistryAuth(undefined, {})).toBeUndefined();
    expect(mcpRegistryAuth('https://other.example', { KARMAX_MCP_REGISTRY_AUTH: 'v=MCPv1; k=ed25519; p=own' })).toBe('v=MCPv1; k=ed25519; p=own');
    // This fixture's issuer is its own loopback origin: no proof for tavya's key.
    const local = await fetch(`${f.g.url}/.well-known/mcp-registry-auth`);
    expect(local.status).toBe(404);
    const previous = process.env.KARMAX_MCP_REGISTRY_AUTH;
    process.env.KARMAX_MCP_REGISTRY_AUTH = 'v=MCPv1; k=ed25519; p=own';
    try {
      const own = await fetch(`${f.g.url}/.well-known/mcp-registry-auth`);
      expect(own.status).toBe(200);
      expect(await own.text()).toBe('v=MCPv1; k=ed25519; p=own');
    } finally {
      if (previous === undefined) delete process.env.KARMAX_MCP_REGISTRY_AUTH; else process.env.KARMAX_MCP_REGISTRY_AUTH = previous;
    }
  });

  it('serves Glama claim proof, OpenAI domain challenge, and a static MCP server card', async () => {
    const { glamaClaim } = await import('../src/gateway/oauth-routes.js');
    expect(glamaClaim('https://tavya.io', {})).toBe('glama_claim_rBb8GlHTWzmA2cXq4Y4_g6eLhUGbDAoI');
    expect(glamaClaim('https://other.example', {})).toBeUndefined();
    expect(glamaClaim(undefined, {})).toBeUndefined();
    expect(glamaClaim('https://other.example', { KARMAX_GLAMA_CLAIM: 'glama_claim_own' })).toBe('glama_claim_own');
    // Glama claim JSON: 404 on non-tavya.io unless configured.
    expect((await fetch(`${f.g.url}/.well-known/glama.json`)).status).toBe(404);
    expect((await fetch(`${f.g.url}/mcp/.well-known/glama.json`)).status).toBe(404);
    const prevGlama = process.env.KARMAX_GLAMA_CLAIM;
    process.env.KARMAX_GLAMA_CLAIM = 'glama_claim_test_token';
    try {
      for (const path of ['/.well-known/glama.json', '/mcp/.well-known/glama.json']) {
        const res = await fetch(`${f.g.url}${path}`);
        expect(res.status, path).toBe(200);
        expect(res.headers.get('content-type')).toContain('application/json');
        expect(await res.json()).toEqual({
          $schema: 'https://glama.ai/mcp/schemas/connector.json',
          claim: 'glama_claim_test_token',
        });
      }
    } finally {
      if (prevGlama === undefined) delete process.env.KARMAX_GLAMA_CLAIM; else process.env.KARMAX_GLAMA_CLAIM = prevGlama;
    }

    // OpenAI Apps domain challenge: 404 unless configured.
    expect((await fetch(`${f.g.url}/.well-known/openai-apps-challenge`)).status).toBe(404);
    const prevOpenai = process.env.KARMAX_OPENAI_APPS_CHALLENGE;
    process.env.KARMAX_OPENAI_APPS_CHALLENGE = 'openai-challenge-abc123';
    try {
      const res = await fetch(`${f.g.url}/.well-known/openai-apps-challenge`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/plain');
      expect(await res.text()).toBe('openai-challenge-abc123');
    } finally {
      if (prevOpenai === undefined) delete process.env.KARMAX_OPENAI_APPS_CHALLENGE; else process.env.KARMAX_OPENAI_APPS_CHALLENGE = prevOpenai;
    }

    // SEP-1649 static server card: lets scanners & directories read tool metadata without auth.
    const cardRes = await fetch(`${f.g.url}/.well-known/mcp/server-card.json`);
    expect(cardRes.status).toBe(200);
    expect(cardRes.headers.get('content-type')).toContain('application/json');
    const card = await cardRes.json() as any;
    expect(card.serverInfo).toMatchObject({ name: 'tavya' });
    expect(card.authentication).toEqual({ required: true, schemes: ['oauth2'] });
    expect(Array.isArray(card.tools)).toBe(true);
    expect(card.tools.length).toBeGreaterThanOrEqual(25);
    expect(card.tools.find((t: any) => t.name === 'search_tasks')).toMatchObject({
      name: 'search_tasks',
      title: 'Search tasks',
      annotations: { readOnlyHint: true, destructiveHint: false },
    });
  });
});
