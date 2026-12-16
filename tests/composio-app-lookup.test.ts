import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Composio from '@composio/client';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ServiceConnections, ComposioBackend, composioRefusal, OTHER_ROUTES, type ConnectionBackend } from '../src/integrations/service-connections.js';
import { connectionHoldsTask } from '../src/integrations/connection-requests.js';

// personal-website #9: an agent asked for Composio toolkit "blogger", which
// Composio does not have; the owner got a Connect card that could only ever
// answer "The connection provider could not complete this request".

/** Composio's error objects, as its live API returned them (2026-12-16). */
const COMPOSIO = {
  toolkitNotFound: { error: { message: 'Toolkit blogger not found', code: 401, slug: 'Toolkit_ToolkitNotFound', status: 404, request_id: 'req-private-1', suggested_fix: 'Check if the toolkit exists.' } },
  invalidSlugs: { error: { message: 'Invalid toolkit slugs: blogger. Please provide valid toolkit slugs.', code: 4305, slug: 'ToolRouterV2_InvalidToolkitSlugs', status: 400, request_id: 'req-private-2', suggested_fix: '' } },
  needsAuthConfig: { error: { message: 'The following toolkits require auth configs but none exist and cannot be auto-created: twitter. Please specify them in auth_configs.', code: 4300, slug: 'ToolRouterV2_BadRequest', status: 400, request_id: 'req-private-3', suggested_fix: '' } },
  badKey: { error: { message: 'Invalid API key ak_private_secret_key', code: 1001, slug: 'Auth_InvalidApiKey', status: 401, request_id: 'req-private-4' } },
  server: { error: { message: 'upstream db password=hunter2 timed out', code: 5000, slug: 'Internal', status: 500, request_id: 'req-private-5' } },
};
const apiError = (status: number, body: object) => Composio.APIError.generate(status, body, undefined, new Headers());

describe('Composio apps that cannot be connected', () => {
  let home: string, store: Store, broker: CredentialBroker, service: ServiceConnections, backend: ConnectionBackend;
  let org: string, project: string;
  const catalog: Record<string, Array<{ slug: string; name: string }>> = {
    blogger: [], blog: [{ slug: 'hashnode', name: 'Hashnode' }, { slug: 'inblog', name: 'Inblog' }, { slug: 'wix_mcp', name: 'Wix' }],
  };
  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'composio-app-lookup-'));
    store = await Store.create(':memory:'); broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    org = (await store.createOrganization({ name: 'Team', ownerUserId: 'alice' })).id;
    project = (await store.createProject('Project', {}, org)).id;
    backend = {
      catalog: vi.fn(async (search: string) => catalog[search] ?? [{ slug: 'gmail', name: 'Gmail' }]),
      toolkit: vi.fn(async (slug: string) => ['gmail', 'twitter', 'googledocs'].includes(slug) ? { slug, name: slug } : undefined),
      authorize: vi.fn(async () => ({ id: 'ca_new', url: 'https://connect.composio.dev/link/x' })),
      active: vi.fn(async () => false), session: vi.fn(async () => 'session'), tools: vi.fn(async () => []),
      execute: vi.fn(async () => ({})), disconnect: vi.fn(async () => {}),
    };
    service = new ServiceConnections(store, broker, () => backend);
    await service.configure('project-key');
  });
  afterEach(async () => { await store.close(); fs.rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const cards = async () => (await store.kvEntries('service-connection:')).map(row => JSON.parse(row.value));
  const task = async () => (await store.createTask({ projectId: project, title: 'Blog', workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: '' } })).id;

  it('refuses a toolkit Composio does not have, with close matches and the other ways in, and makes no card', async () => {
    const taskId = await task();
    const refusal = await service.request(org, 'blogger', taskId, 'do', 'Post to my blog').then(() => undefined, (e) => e);
    expect(refusal).toMatchObject({ status: 404 });
    expect(refusal.message).toMatch(/^Composio has no app called blogger\. No request was made\./);
    expect(refusal.message).toContain('Close matches in Composio: hashnode (Hashnode), inblog (Inblog), wix_mcp (Wix).');
    expect(refusal.message).toContain(OTHER_ROUTES);
    expect(OTHER_ROUTES).toMatch(/request_connection\(\{mcp\}\).*MCP Registry.*HTTPS.*token the person creates.*request_credential/);
    expect(await cards()).toEqual([]);
    expect(await store.eventsOfType(taskId, 'connection.requested')).toEqual([]);
    // Asked again: believed, not looked up again.
    await expect(service.request(org, 'blogger', taskId, 'do', 'Post to my blog')).rejects.toThrow(/no app called blogger/);
    expect(backend.toolkit).toHaveBeenCalledTimes(1);
    // An app Composio has is asked for as before, and looked up once.
    const gmail = await service.request(org, 'gmail', taskId, 'do', 'Read mail');
    await service.request(org, 'gmail', taskId, 'do', 'Read mail again');
    expect(gmail.status).toBe('requested');
    expect(vi.mocked(backend.toolkit!).mock.calls.filter(([slug]) => slug === 'gmail')).toHaveLength(1);
  });

  it('keeps today’s behaviour when Composio cannot say (an outage) or the backend cannot look apps up', async () => {
    const taskId = await task();
    vi.mocked(backend.toolkit!).mockRejectedValue(new Composio.APIConnectionError({ message: 'connect ECONNREFUSED' }));
    const card = await service.request(org, 'blogger', taskId, 'do', 'Post to my blog');
    expect(card).toMatchObject({ status: 'requested', toolkit: 'blogger' });
    expect(await store.eventsOfType(taskId, 'connection.requested')).toHaveLength(1);
    delete backend.toolkit;
    const fresh = new ServiceConnections(store, broker, () => backend);
    expect(await fresh.request(org, 'notion', await task(), 'do', 'Notes')).toMatchObject({ status: 'requested' });
  });

  it('says why a Connect cannot work, keeps the card saying so, and tells the agent once', async () => {
    const taskId = await task();
    // Opened while Composio could not say; Composio refuses the sign-in.
    vi.mocked(backend.toolkit!).mockRejectedValueOnce(new Error('offline'));
    const card = await service.request(org, 'blogger', taskId, 'do', 'Post to my blog');
    vi.mocked(backend.authorize).mockRejectedValue(apiError(400, COMPOSIO.invalidSlugs));
    await expect(service.connect(org, 'alice', { id: card.id })).rejects.toMatchObject({ status: 404, message: 'Composio has no app called blogger.' });
    const [saved] = await cards();
    expect(saved).toMatchObject({ id: card.id, status: 'expired', unavailable: 'Composio has no app called blogger.' });
    // Nobody signed in: the card is nobody's account.
    expect(saved.ownerId).toBeUndefined();
    expect(saved.sharing).toBeUndefined();
    expect(service.view(saved)).toMatchObject({ unavailable: 'Composio has no app called blogger.' });
    // Its agent hears it once, and the card no longer holds the task.
    expect(connectionHoldsTask(saved)).toBe(true);
    const resume = vi.fn(async () => true);
    await service.reconcile(resume);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ id: card.id, unavailable: 'Composio has no app called blogger.' }));
    await service.reconcile(resume);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(connectionHoldsTask((await cards())[0])).toBe(false);
  });

  it('marks cards opened before requests were checked, without deleting them, once Composio says the app is missing', async () => {
    const taskId = await task();
    vi.mocked(backend.toolkit!).mockRejectedValueOnce(new Error('offline'));
    const old = await service.request(org, 'blogger', taskId, 'do', 'Post to my blog');
    const gmail = await service.request(org, 'gmail', taskId, 'do', 'Read mail');
    // A later sweep (a fresh gateway: nothing believed yet) looks each app up once.
    const sweeping = new ServiceConnections(store, broker, () => backend);
    await sweeping.reconcile(async () => true);
    const byId = Object.fromEntries((await cards()).map(c => [c.id, c]));
    expect(byId[old.id]).toMatchObject({ status: 'expired', unavailable: 'Composio has no app called blogger.' });
    expect(byId[gmail.id]).toMatchObject({ status: 'requested' });
    expect(byId[gmail.id].unavailable).toBeUndefined();
    await sweeping.reconcile(async () => true);
    expect(vi.mocked(backend.toolkit!).mock.calls.filter(([slug]) => slug === 'blogger')).toHaveLength(2);
  });

  it('says an app needs its own sign-in setup; asking again offers Connect again', async () => {
    const taskId = await task();
    const card = await service.request(org, 'twitter', taskId, 'do', 'Post a thread');
    vi.mocked(backend.authorize).mockRejectedValueOnce(apiError(400, COMPOSIO.needsAuthConfig));
    await expect(service.connect(org, 'alice', { id: card.id }))
      .rejects.toMatchObject({ status: 409, message: 'twitter can’t be connected through Composio without its own sign-in setup.' });
    expect((await cards())[0]).toMatchObject({ status: 'expired', unavailable: expect.stringContaining('own sign-in setup') });
    // Set up since (an auth config at Composio): the same card asks again, with Connect.
    const again = await service.request(org, 'twitter', taskId, 'do', 'Post a thread, set up now');
    expect(again).toMatchObject({ id: card.id, status: 'requested' });
    expect(again.unavailable).toBeUndefined();
    expect(again.attempt).toBeUndefined();
  });

  it('maps each Composio error to its own plain message, never the provider’s text', async () => {
    const replies: Array<() => Response> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes('/toolkits?') || url.endsWith('/toolkits')) return Response.json({ items: [{ slug: 'gmail', name: 'Gmail' }] });
      if (url.includes('/toolkits/')) return Response.json({ slug: url.split('/toolkits/')[1]!.split('?')[0], name: 'App' });
      const next = replies.shift();
      if (!next) throw new TypeError('fetch failed: getaddrinfo ENOTFOUND backend.composio.dev token=private');
      return next();
    }));
    const real = new ServiceConnections(store, broker, (key) => new ComposioBackend(key));
    await real.configure('ak_private_secret_key');
    const connect = async (toolkit: string, status: number | undefined, body?: object) => {
      if (status) replies.push(() => Response.json(body, { status }));
      return real.connect(org, 'alice', { toolkit }).then(() => { throw new Error('connected'); }, (e) => e);
    };
    const outcomes = [
      await connect('blogger', 400, COMPOSIO.invalidSlugs),
      await connect('twitter', 400, COMPOSIO.needsAuthConfig),
      await connect('gmail', 401, COMPOSIO.badKey),
      await connect('gmail', 500, COMPOSIO.server),
      await connect('gmail', undefined),
    ];
    expect(outcomes.map(e => [e.status, e.message])).toEqual([
      [404, 'Composio has no app called blogger.'],
      [409, 'twitter can’t be connected through Composio without its own sign-in setup.'],
      [502, 'The connection provider could not complete this request. Retry or check the account in Connections.'],
      [502, 'The connection provider could not complete this request. Retry or check the account in Connections.'],
      [502, 'The connection provider could not complete this request. Retry or check the account in Connections.'],
    ]);
    const said = JSON.stringify(outcomes.map(e => e.message));
    for (const raw of ['Invalid toolkit slugs', 'auth_configs', 'auth configs', 'ak_private', 'hunter2', 'req-private', 'ENOTFOUND', 'token=private', 'ToolRouterV2'])
      expect(said).not.toContain(raw);
  });

  it('classifies Composio refusals by their error object, and looks toolkits up exactly', async () => {
    expect(composioRefusal(apiError(404, COMPOSIO.toolkitNotFound))).toBe('missing');
    expect(composioRefusal(apiError(400, COMPOSIO.invalidSlugs))).toBe('missing');
    expect(composioRefusal(apiError(400, COMPOSIO.needsAuthConfig))).toBe('needs-setup');
    expect(composioRefusal(apiError(401, COMPOSIO.badKey))).toBeUndefined();
    expect(composioRefusal(apiError(500, COMPOSIO.server))).toBeUndefined();
    expect(composioRefusal(apiError(400, { error: { message: 'user_id is required', slug: 'ToolRouterV2_BadRequest' } }))).toBeUndefined();
    expect(composioRefusal(new Error('Invalid toolkit slugs: blogger'))).toBeUndefined();

    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input); urls.push(url);
      if (url.includes('/toolkits/blogger')) return Response.json(COMPOSIO.toolkitNotFound, { status: 404 });
      if (url.includes('/toolkits/gmail')) return Response.json({ slug: 'gmail', name: 'Gmail' });
      if (url.includes('/toolkits/down')) return Response.json(COMPOSIO.server, { status: 500 });
      return Response.json({ slug: 'gmail', name: 'Gmail' }); // Composio matches slugs case-insensitively
    }));
    const composio = new ComposioBackend('key');
    expect(await composio.toolkit('gmail')).toEqual({ slug: 'gmail', name: 'Gmail' });
    expect(await composio.toolkit('blogger')).toBeUndefined();
    expect(await composio.toolkit('gmail_')).toBeUndefined();
    await expect(composio.toolkit('down')).rejects.toBeInstanceOf(Composio.APIError);
    expect(urls[0]).toMatch(/^https:\/\/backend\.composio\.dev\/api\/v3\.1\/toolkits\/gmail/);
  });
});
