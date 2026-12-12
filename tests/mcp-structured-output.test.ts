/**
 * tavya's own MCP server tells clients what each tool is (title and the four
 * hints of MCP tool annotations, on every tool) and, at /mcp, returns typed
 * results: each data tool declares an output schema and sends its result as
 * structuredContent, while the text content stays as it was for clients that
 * ignore structured results (wiki features/mcp-support).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createPlatformMcpServer, type PlatformOps } from '../src/platform/mcp.js';
import { TOOL_NOTES, TOOL_OUTPUTS } from '../src/platform/mcp-tool-notes.js';
import { REMOTE_MCP_TOOLS } from '../src/platform/remote-mcp.js';
import { appGrantFixture, type AppGrantFixture } from './helpers/app-grants.js';

describe('tool annotations', () => {
  it('names every tool and states all four hints of each, on the agents\' server too', async () => {
    const server = createPlatformMcpServer(new Proxy({}, { get: () => async () => ({}) }) as PlatformOps);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide as never);
    const client = new Client({ name: 'annotations', version: '1' });
    await client.connect(clientSide);
    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(60);
      for (const tool of tools) {
        expect(TOOL_NOTES[tool.name], tool.name).toBeDefined();
        expect(tool.title, tool.name).toMatch(/^[A-Z]/);
        for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const)
          expect(typeof tool.annotations?.[hint], `${tool.name} ${hint}`).toBe('boolean');
        expect(tool.annotations!.readOnlyHint && tool.annotations!.destructiveHint, tool.name).toBe(false);
        // Agents' harnesses get the text only: no result schemas to spend their context on.
        expect(tool.outputSchema, tool.name).toBeUndefined();
      }
      const hints = (name: string) => { const t = tools.find((tool) => tool.name === name)!.annotations!; return [t.readOnlyHint, t.destructiveHint, t.idempotentHint, t.openWorldHint]; };
      expect(hints('search_tasks')).toEqual([true, false, true, false]);
      expect(hints('create_task')).toEqual([false, false, false, false]);
      expect(hints('execute_connection_tool')).toEqual([false, true, false, true]);
      expect(hints('set_task_priority')).toEqual([false, false, true, false]);
    } finally { await client.close(); }
  });

  it('describes the result of every remote data tool', () => {
    for (const name of Object.keys(TOOL_OUTPUTS)) expect(REMOTE_MCP_TOOLS.has(name), name).toBe(true);
  });
});

describe('typed results at /mcp', () => {
  let f: AppGrantFixture, client: Client, taskId: string;
  beforeAll(async () => {
    f = await appGrantFixture();
    taskId = (await f.g.store.createTask({ projectId: f.site.id, title: 'Typed', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: 'p' } as never })).id;
    // A client that speaks 2026-07-28 and checks each result against the tool's declared schema (the SDK's default validator).
    client = new Client({ name: 'typed-client', version: '1' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${f.g.url}/mcp`),
      { requestInit: { headers: { authorization: `Bearer ${(await f.deviceLogin({}, 'mcp-typed')).access_token}` } } }));
  });
  afterAll(async () => { await client.close(); await f.g.close(); });

  it('declares output schemas for its data tools only', async () => {
    const { tools } = await client.listTools();
    const declared = tools.filter((tool) => tool.outputSchema).map((tool) => tool.name).sort();
    expect(declared).toEqual(Object.keys(TOOL_OUTPUTS).sort());
    expect(tools.find((tool) => tool.name === 'search_tasks')!.outputSchema).toMatchObject({ type: 'object', properties: { total: { type: 'number' }, tasks: { type: 'array' } } });
    // A tool that only confirms an action answers in words.
    expect(tools.find((tool) => tool.name === 'signal_task')!.outputSchema).toBeUndefined();
  });

  it('returns each result as data, checked against its schema, and the same text as before', async () => {
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, `${name}: ${JSON.stringify(result.content)}`).toBeFalsy();
      const text = (result.content[0] as { text: string }).text;
      return { structured: result.structuredContent as Record<string, any>, text: JSON.parse(text) };
    };
    const created = await call('create_task', { projectId: f.site.id, title: 'Draft', prompt: 'p', draft: true });
    expect(created.structured).toEqual(created.text);
    expect(created.structured.id).toMatch(/^task_/);
    const found = await call('search_tasks', { projectId: f.site.id });
    expect(found.structured).toEqual(found.text);
    expect(found.structured.tasks.map((t: any) => t.title)).toEqual(expect.arrayContaining(['Typed', 'Draft']));
    // A list is put under a name (a structured result is an object); the text is the list itself, as before.
    const listed = await call('list_tasks', { projectId: f.site.id });
    expect(Array.isArray(listed.text)).toBe(true);
    expect(listed.structured).toEqual({ tasks: listed.text });
    const numbered = listed.text.find((t: any) => t.id === taskId);
    expect((await call('find_task', { projectId: f.site.id, number: numbered.num })).structured).toEqual({ id: taskId, projectId: f.site.id, num: numbered.num });
    expect((await call('tag_task', { taskId, add: ['typed'] })).structured).toEqual({ tags: ['typed'] });
    expect((await call('list_tags', { projectId: f.site.id })).structured.tags.map((t: any) => t.path)).toContain('typed');
    expect((await call('update_status', { taskId, items: [{ id: 'a', title: 'A' }] })).structured.items[0]).toMatchObject({ id: 'a', section: 'work', title: 'A', status: 'todo' });
    expect((await call('list_events', { taskId })).structured).toEqual({ events: expect.any(Array) });
    expect((await call('read_wiki', { scope: 'project', id: f.site.id })).structured).toMatchObject({ scope: 'project', id: f.site.id });
    expect((await call('search_wiki', { scope: 'project', id: f.site.id, query: 'x' })).structured).toMatchObject({ hits: [] });
    expect((await call('get_execution_policy', { organizationId: f.organization.id })).structured).toMatchObject({ resources: expect.any(Object) });
    expect((await call('list_world_providers', { organizationId: f.organization.id })).structured).toEqual({ providers: [] });
    expect((await call('describe_platform', {})).structured.note).toEqual(expect.any(String));
  });

  it('keeps the words of a tool that confirms, and of a refusal', async () => {
    const priority = await client.callTool({ name: 'set_task_priority', arguments: { taskId, priority: 'high' } });
    expect(priority.structuredContent).toBeUndefined();
    expect((priority.content[0] as { text: string }).text).toBe('priority set to high');
    const refused = await client.callTool({ name: 'find_task', arguments: { projectId: f.site.id, number: 99_999 } });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toBeUndefined();
  });
});
