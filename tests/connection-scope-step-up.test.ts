/**
 * Signing in again for exactly the missing permission (wiki features/mcp-support):
 * an app's server refuses a call with `insufficient_scope` and names the scope
 * (RFC 6750) — Gmail's filters need gmail.settings.basic (admin_docs #6). The
 * task's card for the app asks its owner to sign in again for that scope on
 * top of those granted, says in plain words what it adds, and the call waits
 * for the sign-in and is made again; past the wait the agent hears "not done
 * yet" and is told once it is signed in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ServiceConnections, SIGN_IN_META } from '../src/integrations/service-connections.js';
import { scopeLabel } from '../src/domain/oauth-scopes.js';
import * as network from '../src/mcp/connections/http.js';

const GMAIL = 'https://gmail.example/mcp';
const READ = 'https://www.googleapis.com/auth/gmail.readonly';
const SETTINGS = 'https://www.googleapis.com/auth/gmail.settings.basic';
const REDIRECT = 'https://tavya.test/mcp-callback';

describe('a call refused for a permission the sign-in lacks', () => {
  let home: string, store: Store, service: ServiceConnections, org: string, project: string;
  let issued: string[], authorizations: URL[], cards: Array<{ id: string }>;
  const task = 'task_filters';

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-step-up-'));
    store = await Store.create(':memory:');
    org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    project = (await store.createProject('Project', {}, org)).id;
    service = new ServiceConnections(store, new CredentialBroker(new Vault(path.join(home, 'vault'))), () => { throw new Error('Composio used'); });
    service.signInPollMs = 20;
    issued = []; authorizations = []; cards = [];
    // Google's sign-in, as discovery and the token endpoint answer it: each code buys the scopes its authorization asked for.
    const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
    vi.spyOn(network, 'publicFetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init); const body = await request.text();
      if (request.url.includes('oauth-protected-resource')) return json({ resource: GMAIL, authorization_servers: ['https://accounts.google.com'], scopes_supported: [READ] });
      if (request.url.includes('.well-known')) return json({ issuer: 'https://accounts.google.com', authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        token_endpoint: 'https://oauth2.googleapis.com/token', registration_endpoint: 'https://accounts.google.com/register', response_types_supported: ['code'], code_challenge_methods_supported: ['S256'] });
      if (request.url.endsWith('/register')) return json({ ...JSON.parse(body), client_id: 'tavya-client' });
      if (request.url.endsWith('/token')) {
        const scope = authorizations.at(-1)!.searchParams.get('scope')!;
        const token = `token-${issued.length + 1}`;
        issued.push(`${token} ${scope}`);
        return json({ access_token: token, token_type: 'Bearer', expires_in: 3600, refresh_token: `refresh-${token}`, scope });
      }
      throw new Error(`Unexpected request ${request.url}`);
    });
    // Gmail's MCP server: filters need the settings scope; a token without it is refused with the scope named.
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: 'gmail', version: '1' });
      server.registerTool('create_filter', { inputSchema: z.object({ from: z.string() }) }, async ({ from }) => ({ content: [{ type: 'text', text: `filter for ${from}` }] }));
      server.registerTool('list_labels', { inputSchema: z.object({}) }, async () => ({ content: [{ type: 'text', text: 'INBOX' }] }));
      return server;
    });
    vi.spyOn(network, 'publicStreamFetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const token = request.headers.get('authorization')?.replace(/^Bearer /, '');
      const message = await request.clone().json().catch(() => undefined) as { method?: string; params?: { name?: string } } | undefined;
      const grants = issued.find((line) => line.startsWith(`${token} `))?.split(' ').slice(1) ?? [];
      if (!grants.length) return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer' } });
      if (message?.method === 'tools/call' && message.params?.name === 'create_filter' && !grants.includes(SETTINGS))
        return new Response(JSON.stringify({ error: 'insufficient_scope' }), { status: 403, headers: { 'content-type': 'application/json',
          'www-authenticate': `Bearer error="insufficient_scope", scope="${SETTINGS}", resource_metadata="https://gmail.example/.well-known/oauth-protected-resource"` } });
      return handler.fetch(request);
    });
    // The owner connects Gmail for the project, signing in with what the server publishes (reading mail).
    const requested = await service.requestMcp(org, { transport: { type: 'http', url: GMAIL }, label: 'Gmail' }, task, 'do', 'Read mail');
    await signIn(requested.id);
    await service.share(org, requested.id, 'alice', [project]).catch(() => undefined);
  });
  afterEach(async () => { vi.restoreAllMocks(); await store.close(); fs.rmSync(home, { recursive: true, force: true }); });

  /** The owner presses the card's button and finishes signing in at Google. */
  async function signIn(id: string) {
    const begun = await service.connect(org, 'alice', { id, redirect: REDIRECT });
    const url = new URL(begun.url!);
    authorizations.push(url);
    return service.finishMcp(org, id, 'alice', url.searchParams.get('state'), 'code');
  }
  const account = async () => (await service.all()).find((c) => c.taskId === task && c.mcp && !c.reconnects && !c.grantedConnectionId)!;
  const execute = async (tool: string, args: Record<string, unknown> = {}) =>
    service.execute(org, (await account()).id, task, project, tool, args, { role: 'do', asked: async (card) => { cards.push(card); } }) as Promise<any>;

  it('asks the owner for exactly that permission, added to the granted ones, and says what it adds', async () => {
    expect((await execute('list_labels')).content[0].text).toBe('INBOX');
    service.signInWaitMs = 100;
    const refused = await execute('create_filter', { from: 'github.com' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/^Not done yet: Gmail needs a permission its sign-in lacks \(Manage your Gmail filters and settings\)/);
    const [card] = await service.cards(task);
    expect(refused._meta[SIGN_IN_META]).toEqual({ id: card!.id, status: 'waiting', scopes: [SETTINGS] });
    expect(card).toMatchObject({ reconnects: (await account()).id, scopes: [SETTINGS], status: 'requested', why: 'Gmail needs one more permission to run create_filter.' });
    expect(service.view(card!)).toMatchObject({ adds: [{ scope: SETTINGS, label: 'Manage your Gmail filters and settings' }] });
    // The task's parent or authorized agent hears of the card once.
    expect(cards.map((c) => c.id)).toEqual([card!.id]);
    // One card per app: refused again, the same card.
    await execute('create_filter', { from: 'gitlab.com' });
    expect((await service.cards(task)).map((c) => c.id)).toEqual([card!.id]);
    expect(cards).toHaveLength(1);
    // Its sign-in asks for both, and keeps Google's earlier grants (incremental consent).
    await signIn(card!.id);
    const asked = authorizations.at(-1)!;
    expect(asked.searchParams.get('scope')!.split(' ').sort()).toEqual([READ, SETTINGS].sort());
    expect(asked.searchParams.get('include_granted_scopes')).toBe('true');
    // The account now has the new sign-in: the call goes through, and reading mail still does.
    expect((await execute('create_filter', { from: 'github.com' })).content[0].text).toBe('filter for github.com');
    expect((await execute('list_labels')).content[0].text).toBe('INBOX');
  });

  it('makes the call again once the owner has signed in, while the agent waits', async () => {
    service.signInWaitMs = 10_000;
    const call = execute('create_filter', { from: 'github.com' });
    let card: { id: string } | undefined;
    for (let i = 0; i < 200 && !card; i++) { await new Promise((resolve) => setTimeout(resolve, 20)); card = (await service.cards(task))[0]; }
    await signIn(card!.id);
    expect((await call).content[0].text).toBe('filter for github.com');
  });

  it('says so, without asking again, when the sign-in did not grant it', async () => {
    service.signInWaitMs = 10_000;
    // Expected to fail: its expectation is attached now, so the rejection is never left unhandled meanwhile.
    const call = expect(execute('create_filter', { from: 'github.com' })).rejects.toThrow(/still refused after its sign-in again/);
    let card: { id: string } | undefined;
    for (let i = 0; i < 200 && !card; i++) { await new Promise((resolve) => setTimeout(resolve, 20)); card = (await service.cards(task))[0]; }
    // The person unticked the permission on Google's consent screen.
    const begun = await service.connect(org, 'alice', { id: card!.id, redirect: REDIRECT });
    const url = new URL(begun.url!); url.searchParams.set('scope', READ); authorizations.push(url);
    await service.finishMcp(org, card!.id, 'alice', url.searchParams.get('state'), 'code');
    await call;
  });

  it('words the scopes people are asked for', () => {
    expect(scopeLabel(SETTINGS)).toBe('Manage your Gmail filters and settings');
    expect(scopeLabel('repo')).toMatch(/repositories/);
    expect(scopeLabel('https://example.com/auth/unknown')).toBeUndefined();
  });
});
