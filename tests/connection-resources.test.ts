/**
 * Resources of Connected apps (wiki features/mcp-support): an app tool's
 * result may link a file (`resource_link`) instead of carrying it; the agent
 * opens it with read_connection_resource, under the same authorization as a
 * tool call on the account. Text is read inline; anything else, or text too
 * long to read inline, is saved as a file in the task's computer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ConnectionError, ServiceConnections } from '../src/integrations/service-connections.js';
import { platformToolHandlers, resourceFileName, TOOL_SCHEMAS } from '../src/agent/tools.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { platformResponseLimit } from '../src/agent/platform-request.js';
import * as network from '../src/mcp/connections/http.js';
// @ts-expect-error a plain .mjs fixture
import { modernHandler, PNG_1PX } from './fixtures/modern-mcp.mjs';

const URL_ = 'https://drive.example/mcp';

describe('opening an app\'s resources', () => {
  let home: string, store: Store, service: ServiceConnections, org: string, project: string;
  const connection = 'conn_drive', task = 'task_drive';
  const read = (uri: string, taskId = task, projectId = project) => service.readResource(org, connection, taskId, projectId, uri);

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'connection-resources-'));
    store = await Store.create(':memory:');
    org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    project = (await store.createProject('Project', {}, org)).id;
    service = new ServiceConnections(store, new CredentialBroker(new Vault(path.join(home, 'vault'))), () => { throw new Error('Composio used'); });
    // Both guarded networks reach the fixture, in process: a resource session's has the larger limit.
    const handler = modernHandler();
    for (const name of ['publicStreamFetch', 'publicResourceFetch'] as const) {
      const limit = name === 'publicResourceFetch' ? network.RESOURCE_WIRE_MAX_BYTES : 2 * 1024 * 1024;
      vi.spyOn(network, name).mockImplementation(async (input, init) => {
        const response = await handler.fetch(new Request(input, init));
        const body = await response.arrayBuffer();
        if (body.byteLength > limit) throw new Error('MCP response is too large');
        return new Response(body, { status: response.status, headers: response.headers });
      });
    }
    await store.kvSet(`service-connection:${connection}`, JSON.stringify({ id: connection, organizationId: org, ownerId: 'alice', toolkit: 'mcp', label: 'Drive',
      projectIds: [project], status: 'active', mcp: { type: 'http', url: URL_, auth: 'none' }, revision: 'r1', createdAt: 1, updatedAt: 1 }));
  });
  afterEach(async () => { vi.restoreAllMocks(); await store.close(); fs.rmSync(home, { recursive: true, force: true }); });

  it('opens what a tool linked: text as text, a file as base64 with its size', async () => {
    const found = await service.execute(org, connection, task, project, 'find_report', {}) as any;
    const links = found.content.filter((part: any) => part.type === 'resource_link').map((part: any) => part.uri);
    expect(links).toEqual(['fixture://reports/q3.md', 'fixture://images/pixel.png']);
    expect(await read(links[0])).toEqual({ contents: [{ uri: 'fixture://reports/q3.md', mimeType: 'text/markdown', bytes: 16, text: '# Q3\nRevenue up.' }] });
    expect(await read(links[1])).toEqual({ contents: [{ uri: 'fixture://images/pixel.png', mimeType: 'image/png', bytes: Buffer.from(PNG_1PX, 'base64').length, blob: PNG_1PX }] });
  });

  it('opens more than a tool call may carry, up to its own limit', async () => {
    expect((await read('fixture://big.txt')).contents[0]!.bytes).toBe(3 * 1024 * 1024);
  });

  it('says plainly what it cannot open', async () => {
    await expect(read('fixture://missing.txt')).rejects.toMatchObject({ status: 404, message: expect.stringContaining('no such resource') });
    await expect(read('not a uri')).rejects.toBeInstanceOf(ConnectionError);
    // Only tasks of the projects the account is shared with, as for its tools.
    const other = (await store.createProject('Other', {}, org)).id;
    await expect(read('fixture://reports/q3.md', 'task_other', other)).rejects.toMatchObject({ status: 403 });
    await store.kvSet('service-connection:conn_mail', JSON.stringify({ id: 'conn_mail', organizationId: org, ownerId: 'alice', toolkit: 'gmail', label: 'Gmail',
      projectIds: [project], status: 'active', accountId: 'a', sessionId: 's', revision: 'r1', createdAt: 1, updatedAt: 1 }));
    await expect(service.readResource(org, 'conn_mail', task, project, 'gmail://x')).rejects.toMatchObject({ status: 409 });
  });

  it('is audited as a use of the account', async () => {
    await read('fixture://reports/q3.md');
    expect(JSON.stringify(await store.auditRecent(10))).toContain('"action":"connection.read-resource"');
  });

  it('gives the agent short text inline and saves the rest as files in its computer', async () => {
    const world = await new WorktreeProvider(path.join(home, 'worlds')).create({ taskId: task, base: 'main' });
    const emitted: string[] = [];
    const tool = platformToolHandlers(world, { emit: (line: string) => { emitted.push(line); },
      platformRequest: async (_method: string, requestPath: string, body: any) => {
        expect(requestPath).toBe(`/api/connections/${connection}/resources/read`);
        return read(body.uri);
      } } as any).read_connection_resource!;
    expect(JSON.parse(await tool({ connection_id: connection, uri: 'fixture://reports/q3.md' })))
      .toEqual({ contents: [{ uri: 'fixture://reports/q3.md', mimeType: 'text/markdown', bytes: 16, text: '# Q3\nRevenue up.' }] });
    const image = JSON.parse(await tool({ connection_id: connection, uri: 'fixture://images/pixel.png' }));
    expect(image.contents[0]).toEqual({ uri: 'fixture://images/pixel.png', mimeType: 'image/png', bytes: 70, saved: '.karmax-injection/resources/pixel.png' });
    expect(fs.readFileSync(path.join(world.handle.root, image.contents[0].saved)).equals(Buffer.from(PNG_1PX, 'base64'))).toBe(true);
    const big = JSON.parse(await tool({ connection_id: connection, uri: 'fixture://big.txt' })).contents[0];
    expect(big.saved).toBe('.karmax-injection/resources/big.txt');
    expect(big.text.length).toBeLessThan(3_000);
    expect(fs.statSync(path.join(world.handle.root, big.saved)).size).toBe(3 * 1024 * 1024);
    const asked = JSON.parse(await tool({ connection_id: connection, uri: 'fixture://data.zip', path: 'downloads/data' })).contents[0];
    expect(asked.saved).toBe('downloads/data');
    expect(fs.readFileSync(path.join(world.handle.root, 'downloads/data'), 'latin1')).toContain('PK');
    expect(emitted.at(-1)).toBe('saved downloads/data');
    expect(TOOL_SCHEMAS.find((schema) => schema.name === 'read_connection_resource')?.parameters.required).toEqual(['connection_id', 'uri']);
  });

  it('lets the agent read a resource\'s answer whole, and nothing else as large', () => {
    expect(platformResponseLimit(`/api/connections/${connection}/resources/read`)).toBeGreaterThan(8_000_000 * 4 / 3);
    expect(platformResponseLimit(`/api/connections/${connection}/execute`)).toBe(2 * 1024 * 1024);
  });

  it('names a saved resource after its URI, with its type\'s extension', () => {
    expect(resourceFileName('drive://files/Q3%20report', 'application/pdf')).toBe('Q3_report.pdf');
    expect(resourceFileName('urn:x:y', 'text/plain')).toBe('x_y.txt');
    expect(resourceFileName('fixture://', 'text/plain')).toBe('resource.txt');
    expect(resourceFileName('fixture://a/../../etc/passwd')).toBe('passwd');
    expect(resourceFileName('fixture://x/.hidden')).toBe('hidden');
  });
});
