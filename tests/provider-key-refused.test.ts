import { afterEach, expect, it, vi } from 'vitest';

const reported = vi.hoisted(() => [] as Array<{ kind: string; where?: string }>);
vi.mock('../src/platform/error-reports.js', async (original) => ({
  ...(await original<typeof import('../src/platform/error-reports.js')>()),
  reportError: (input: { kind: string; where?: string }) => { reported.push(input); },
}));

import { Store } from '../src/store/db.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorldLifecycleManager } from '../src/world/runners.js';
import { MANAGED_COMPUTE } from '../src/world/connections.js';
import { HetznerError, HetznerOutage } from '../src/world/hetzner.js';
import { AwsError } from '../src/world/aws.js';
import { GcpError } from '../src/world/gcp.js';
import { FlyError } from '../src/world/fly.js';
import { isKeyRefused } from '../src/world/provider-errors.js';

/**
 * An organization's own provider key that the provider no longer accepts
 * (revoked, expired, deleted with its project) is the organization's to
 * replace, not a bug of tavya's: the hourly upkeep records it on the
 * connection (Settings → Computers shows it Failing, with the provider's
 * words; Any ranks it last) instead of reporting a tavya error (tavya-error
 * 75a4ffded305f588: an organization's revoked Hetzner token, 2026-12-22). The installation's
 * managed account is tavya's own key, so its refusal is still reported.
 */
const stores: Store[] = [];
afterEach(async () => { reported.splice(0); for (const store of stores.splice(0)) await store.close(); });

const refused = () => new HetznerError('Hetzner GET /servers failed (401): {"error":{"code":"unauthorized","message":"the token you have provided is invalid"}}',
  401, '{"error":{"code":"unauthorized"}}', 'unauthorized');

async function fixture(owner?: string, options: { upkeep?: boolean } = {}) {
  const store = await Store.create(':memory:'); stores.push(store);
  const organization = await store.createOrganization({ name: 'Own key', ownerUserId: 'owner' });
  const scope = owner ?? organization.id;
  await store.upsertWorldProviderConnection({ organizationId: scope, provider: 'hetzner', credentialHandle: 'test:hetzner', enabled: true });
  await store.setWorldProviderConnectionStatus(scope, 'hetzner', 'ready');
  const housekeep = vi.fn<(organizationId?: string) => Promise<void>>(async () => { throw refused(); });
  // One key: every call with it is refused, or none is.
  const listUsageEvents = vi.fn(async (): Promise<{ events: never[] }> => { throw refused(); });
  const provider = { kind: 'hetzner', parkable: true, capabilities: { remote: true, pty: true, snapshots: true, ports: true, networkPolicy: false },
    ...(options.upkeep === false ? {} : { housekeep }), listUsageEvents };
  const worlds = new WorldRegistry();
  worlds.register(provider as any);
  const lifecycle = new WorldLifecycleManager(store, worlds, { checkpoint: vi.fn() } as any);
  return { store, scope, housekeep, listUsageEvents, lifecycle };
}

it('records an organization’s refused key on its connection instead of reporting a tavya error', async () => {
  const f = await fixture();
  await f.lifecycle.sweep(Date.now());
  expect(f.housekeep).toHaveBeenCalledWith(f.scope);
  expect(reported.filter((input) => input.where?.includes('upkeep'))).toEqual([]);
  const connection = await f.store.getWorldProviderConnection(f.scope, 'hetzner');
  expect(connection).toMatchObject({ status: 'error', enabled: true });
  expect(connection!.lastError).toContain('the token you have provided is invalid');
  // Once, when it starts: the next sweeps' refusals change nothing.
  await f.lifecycle.sweep(Date.now());
  const audits = await f.store.auditRecentByActionPrefix('world-provider.key-refused');
  expect(audits).toHaveLength(1);
  expect(JSON.stringify(audits[0])).toContain(f.scope);

  // A key that works again (the same one accepted, or a new one) is Connected again.
  f.housekeep.mockImplementation(async () => {});
  f.listUsageEvents.mockImplementation(async () => ({ events: [] }));
  await f.lifecycle.sweep(Date.now());
  expect(await f.store.getWorldProviderConnection(f.scope, 'hetzner')).toMatchObject({ status: 'ready' });
});

it('records a refusal the usage sync meets too', async () => {
  const f = await fixture(undefined, { upkeep: false });
  await f.lifecycle.sweep(Date.now());
  expect(f.listUsageEvents).toHaveBeenCalled();
  expect(await f.store.getWorldProviderConnection(f.scope, 'hetzner')).toMatchObject({ status: 'error' });
});

it('still reports a refusal of the installation’s own managed account: that key is tavya’s', async () => {
  const f = await fixture(MANAGED_COMPUTE);
  await f.lifecycle.sweep(Date.now());
  expect(reported.map((input) => input.where)).toContain(`lifecycle upkeep hetzner ${MANAGED_COMPUTE}`);
});

it('tells a refused key from every other provider failure', () => {
  expect(isKeyRefused(refused())).toBe(true);
  expect(isKeyRefused(new FlyError('Fly.io GET /apps failed (401): unauthorized', 401))).toBe(true);
  expect(isKeyRefused(new GcpError('Request had invalid authentication credentials', 401))).toBe(true);
  expect(isKeyRefused(new AwsError('AWS DescribeInstances failed (401): AuthFailure', 401, 'AuthFailure'))).toBe(true);
  expect(isKeyRefused(new AwsError('AWS DescribeInstances failed (403): InvalidClientTokenId', 403, 'InvalidClientTokenId'))).toBe(true);
  expect(isKeyRefused(Object.assign(new Error('Unauthorized, please check your credentials.'), { name: 'AuthenticationError' }))).toBe(true);
  // Not a key refusal: a permission, quota or rate limit, a missing thing, an outage.
  expect(isKeyRefused(new GcpError('Quota exceeded', 403, 'quotaExceeded'))).toBe(false);
  expect(isKeyRefused(new HetznerError('Hetzner GET /servers/1 failed (404)', 404, '', 'not_found'))).toBe(false);
  expect(isKeyRefused(new HetznerOutage('Hetzner GET /servers failed (503)', 503, 'unavailable'))).toBe(false);
  expect(isKeyRefused(new Error('fetch failed'))).toBe(false);
  expect(isKeyRefused(undefined)).toBe(false);
});
