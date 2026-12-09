import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findFreePortFrom } from '../../src/util/ports.js';
import { Gateway } from '../../src/gateway/server.js';
import { KarmaxApi } from '../../src/platform/api.js';
import { connectLiveAuthority, TokenAuthority } from '../../src/platform/tokens.js';
import { AuthorizationService, organizationScope } from '../../src/platform/authorization.js';
import { KarmaxBus } from '../../src/contrib/bus.js';
import { ContributionRegistry } from '../../src/contrib/registry.js';
import { Overlays } from '../../src/store/overlays.js';
import { Store } from '../../src/store/db.js';
import { LocalObjectStore } from '../../src/store/objects.js';
import { Vault } from '../../src/autonomy/vault.js';
import { CredentialBroker } from '../../src/autonomy/broker.js';
import { WorldRegistry } from '../../src/world/registry.js';
import { WorktreeProvider } from '../../src/world/worktree.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../../src/world/resources.js';
import { IdentityService } from '../../src/auth/identity.js';

// My files (wiki features/my-files) over the real gateway: people with real
// sign-ins (an owner, a developer granted the whole organization, an
// administrator, someone of another organization), a real restic resource
// engine for the root data resource, and the live authority a hosted
// installation wires. `store` may be any backend.

export const PASSWORD = 'long-fixture-password';

export async function myFilesFixture(cleanups: Array<() => Promise<void> | void>, options: { store?: Store; port?: number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-my-files-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = options.port ?? await findFreePortFrom(49_300);
  const identity = await IdentityService.open(':memory:', { baseURL: `http://127.0.0.1:${port}` });
  cleanups.push(() => identity.close());
  const person = (name: string) => identity.createUser({ name, email: `${name.toLowerCase().replace(/\W+/g, '.')}@example.test`, password: PASSWORD });
  const [ada, bob, grace, olga] = [await person('Ada Owner'), await person('Bob Developer'), await person('Grace Admin'), await person('Olga Other')];
  const store = options.store ?? await Store.create(':memory:');
  if (!options.store) cleanups.push(() => store.close());
  const organization = await store.createOrganization({ name: 'Acme', ownerUserId: grace.id });
  const elsewhere = await store.createOrganization({ name: 'Elsewhere', ownerUserId: olga.id });
  const authorization = await AuthorizationService.create(store);
  await authorization.bootstrapOrganizationOwner('system:test', grace.id, organization.id);
  await authorization.bootstrapOrganizationOwner('system:test', olga.id, elsewhere.id);
  const join = async (userId: string, level: string) => {
    await store.setOrganizationMembership(organization.id, userId, 'member');
    await authorization.grant('system:test', { principalId: `user:${userId}`, scopeKey: organizationScope(organization.id), profileId: level });
  };
  // Ada and Bob are developers of the whole organization: the common way to add people.
  await join(ada.id, 'developer');
  await join(bob.id, 'developer');
  const shared = await store.createProject('Shared drive', {}, organization.id, { creator: grace.id });
  const tokens = new TokenAuthority(store);
  connectLiveAuthority(tokens, authorization);
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  const objects = new LocalObjectStore(path.join(dir, 'objects'));
  const worlds = new WorldRegistry();
  worlds.register(new WorktreeProvider(path.join(dir, 'worlds')));
  const resources = new ProjectResourceService(store, worlds, new ObjectSnapshotEngine(objects, broker), broker);
  const client = { workflow: { getHandle: () => ({ query: async () => [] }) } } as any;
  const api = new KarmaxApi({ store, tokens, client, worlds, taskQueue: 'test', resources, contentDir: dir });
  const gateway = await Gateway.create({ api, store, tokens, client, worlds, taskQueue: 'test', resources, broker, objects, identity, authorization,
    bus: new KarmaxBus(), contributions: new ContributionRegistry(), overlays: new Overlays(), staticDir: path.resolve('web'),
    agentInfo: { provider: 'mock', reason: 'my files test' } });
  const server = await gateway.listen(port);
  cleanups.push(() => server.close());

  /** A signed-in person's cookie. */
  // Each sign-in from an address of its own: sign-ins are rate limited per address.
  const signIn = async (email: string): Promise<string> => {
    const response = await fetch(`${server.url}/api/auth/sign-in/email`, { method: 'POST',
      headers: { origin: server.url, 'content-type': 'application/json', 'x-forwarded-for': `198.51.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` },
      body: JSON.stringify({ email, password: PASSWORD }) });
    if (response.status !== 200) throw new Error(`sign-in ${email}: ${response.status} ${await response.text()}`);
    return response.headers.getSetCookie().map((cookie) => cookie.split(';')[0]).join('; ');
  };
  const cookies = { ada: await signIn(ada.email), bob: await signIn(bob.email), grace: await signIn(grace.email), olga: await signIn(olga.email) };
  type Who = keyof typeof cookies | { bearer: string };
  const headers = (who: Who, extra: Record<string, string> = {}) => ({ ...(typeof who === 'string'
    ? { cookie: cookies[who], origin: server.url } : { authorization: `Bearer ${who.bearer}` }), ...extra });
  const call = async (who: Who, method: string, route: string, body?: unknown) => {
    const response = await fetch(`${server.url}${route}`, { method, headers: headers(who, body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: response.status, body: json };
  };
  const upload = async (who: Who, projectId: string, bytes: string | Buffer) => {
    const response = await fetch(`${server.url}/api/projects/${projectId}/files/uploads`, { method: 'POST',
      headers: headers(who, { 'content-type': 'application/octet-stream' }), body: bytes as string });
    const json = await response.json() as any;
    if (!json.upload) throw new Error(`upload: ${response.status} ${JSON.stringify(json)}`);
    return json.upload as string;
  };
  const change = (who: Who, projectId: string, changes: unknown[]) => call(who, 'POST', `/api/projects/${projectId}/files/changes`, { changes });
  const list = (who: Who, projectId: string, at = '') => call(who, 'GET', `/api/projects/${projectId}/files?path=${encodeURIComponent(at)}`);
  const raw = async (who: Who, projectId: string, at: string) =>
    (await fetch(`${server.url}/api/projects/${projectId}/files/raw?path=${encodeURIComponent(at)}`, { headers: headers(who) })).text();
  return { dir, store, identity, authorization, tokens, resources, gateway, server, organization, elsewhere, shared,
    people: { ada, bob, grace, olga }, cookies, signIn, call, upload, change, list, raw };
}
