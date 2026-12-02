/**
 * Live: tavya's MCP clients against real public servers, both protocol eras
 * (wiki features/mcp-support). Read-only calls, no accounts. Gated:
 *
 *   KARMAX_RUN_LIVE=1 npx vitest run tests/mcp-live.test.ts
 *
 * Servers seen on 2026-12-01: DeepWiki, Cloudflare docs, Hugging Face and
 * Context7 speak only 2026-07-28; Google's Gmail and Drive servers speak both
 * (tools listed without a token, calls need one); Microsoft Learn and
 * gitmcp.io speak only 2025 revisions (gitmcp answers server/discover with
 * HTTP 400 "Mcp-Session-Id header is required", which must fall back).
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openRemoteMcp } from '../src/mcp/connections/remote.js';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { McpConnections } from '../src/mcp/connections/store.js';
import { prepareConnections } from '../src/mcp/connections/runtime.js';
import { connectWorldMcp } from '../src/mcp/connections/client.js';
import { WorktreeProvider } from '../src/world/worktree.js';

const live = process.env.KARMAX_RUN_LIVE === '1';
const SERVERS = [
  { url: 'https://mcp.deepwiki.com/mcp', era: 'modern', call: ['read_wiki_structure', { repoName: 'modelcontextprotocol/typescript-sdk' }] },
  { url: 'https://mcp.context7.com/mcp', era: 'modern', call: ['resolve-library-id', { libraryName: 'zod', query: 'zod' }] },
  { url: 'https://docs.mcp.cloudflare.com/mcp', era: 'modern' },
  { url: 'https://huggingface.co/mcp', era: 'modern' },
  { url: 'https://gmailmcp.googleapis.com/mcp/v1', era: 'modern' },
  { url: 'https://drivemcp.googleapis.com/mcp/v1', era: 'modern' },
  { url: 'https://learn.microsoft.com/api/mcp', era: 'legacy', call: ['microsoft_docs_search', { query: 'azure functions' }] },
  { url: 'https://gitmcp.io/docs', era: 'legacy' },
] as const;

describe.skipIf(!live)('live MCP servers', () => {
  it.each(SERVERS)('the gateway (Connected apps) speaks $era to $url', async ({ url, era, ...rest }) => {
    const client = await openRemoteMcp({ type: 'http', url }, {}, 30_000);
    try {
      expect(client.getProtocolEra()).toBe(era);
      expect((await client.listTools()).tools.length).toBeGreaterThan(0);
      if ('call' in rest) {
        const [name, args] = rest.call;
        const result = await client.callTool({ name, arguments: args as Record<string, unknown> }, { timeout: 60_000 });
        expect(result.isError, JSON.stringify(result.content).slice(0, 300)).toBeFalsy();
      }
    } finally { await client.close(); }
  }, 90_000);

  describe('a Tools connection (the runner) and the API harness', () => {
    let dir: string | undefined, store: Store | undefined, cleanup: (() => Promise<void>) | undefined;
    afterEach(async () => { await cleanup?.(); cleanup = undefined; await store?.close(); if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

    it.each(SERVERS.filter((server) => 'call' in server))('relays $url', async (server) => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-live-'));
      store = await Store.create(':memory:');
      const service = new McpConnections(store, new CredentialBroker(new Vault(path.join(dir, 'vault'))), 'org_personal');
      const project = (await store.createProject('Live')).id;
      const world = await new WorktreeProvider(path.join(dir, 'worlds')).create({ taskId: 'live', base: 'main' });
      const c = await service.save({ label: new URL(server.url).host, transport: { type: 'http', url: server.url }, auth: 'none' }, project);
      const [runner] = await prepareConnections(service, world, [c.id], project, 'live', (fn) => { cleanup = fn; });
      const client = await connectWorldMcp(world, runner!);
      try {
        // The harness speaks 2026-07-28 to the runner, whatever the server upstream speaks.
        expect(client.getProtocolEra()).toBe('modern');
        const [name, args] = server.call;
        expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(name);
        const result = await client.callTool({ name, arguments: args as Record<string, unknown> }, { timeout: 60_000 });
        expect(result.isError, JSON.stringify(result.content).slice(0, 300)).toBeFalsy();
      } finally { await client.close(); }
    }, 120_000);
  });
});
