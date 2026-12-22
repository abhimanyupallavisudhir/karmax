import { afterEach, describe, expect, it } from 'vitest';
import { saveOrganizationComputer } from '../src/platform/computer-settings.js';
import { storeBackends } from './helpers/store-backends.js';
import type { Store } from '../src/store/db.js';

/**
 * An organization's Computer default names a provider only when someone chose
 * one (wiki features/compute-routing § Defaults). Until 2026-12-22 saving any
 * Computer default — a size, the hibernation time — also stored the
 * installation's default provider of the day. On tavya.io that was E2B until
 * 2026-10-29, so organizations that saved one kept "E2B" after the default
 * became Any; one of them later gave up its own E2B account, and from then on
 * every new task there ran on tavya's E2B, the dearest computer there is, while
 * Agent37 or Hetzner had room (xatra #15, 2026-12-22).
 */

const saved = process.env.KARMAX_DEPLOYMENT;
const savedDefault = process.env.KARMAX_CLOUD_WORLD_PROVIDER;
afterEach(() => {
  if (saved === undefined) delete process.env.KARMAX_DEPLOYMENT; else process.env.KARMAX_DEPLOYMENT = saved;
  if (savedDefault === undefined) delete process.env.KARMAX_CLOUD_WORLD_PROVIDER; else process.env.KARMAX_CLOUD_WORLD_PROVIDER = savedDefault;
});

const hostedDefault = (provider: string) => {
  process.env.KARMAX_DEPLOYMENT = 'hosted';
  process.env.KARMAX_CLOUD_WORLD_PROVIDER = provider;
};
const stored = async (store: Store, organizationId: string) =>
  JSON.parse((await store.kvGet(`organization-execution:${organizationId}`)) ?? '{}');
const release = (store: Store) => (store as unknown as { releaseInheritedE2bDefaults(): Promise<string[]> }).releaseInheritedE2bDefaults();

describe.each(storeBackends)('an organization\'s default provider ($name)', ({ open }) => {
  it('follows the installation\'s default when nobody chose one, whatever else was saved', async () => {
    hostedDefault('e2b');
    const store = await open({ hosted: true });
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    // A size saved in Task defaults while E2B was the default…
    await saveOrganizationComputer(store, organization.id, { cpu: 4, memoryMb: 8192 }, { hosted: true });
    // …and the hibernation time through the API.
    const other = await store.createOrganization({ name: 'Other', ownerUserId: 'owner' });
    await store.setOrganizationExecutionPolicy(other.id, { hibernateAfterMs: 3_600_000 });
    expect((await store.getOrganizationExecutionPolicy(organization.id)).worldProvider).toBe('e2b');
    expect((await stored(store, organization.id)).worldProvider).toBeUndefined();
    expect((await stored(store, other.id)).worldProvider).toBeUndefined();

    hostedDefault('any');
    expect((await store.getOrganizationExecutionPolicy(organization.id))).toMatchObject({ worldProvider: 'any', resources: { cpu: 4, memoryMb: 8192 } });
    expect((await store.getOrganizationExecutionPolicy(other.id))).toMatchObject({ worldProvider: 'any', hibernateAfterMs: 3_600_000 });
  });

  it('keeps a provider someone chose, and lets them go back to the default', async () => {
    hostedDefault('any');
    const store = await open({ hosted: true });
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    await saveOrganizationComputer(store, organization.id, { provider: 'e2b', cpu: 2 }, { hosted: true });
    // A later edit that does not touch the provider keeps it.
    await store.setOrganizationExecutionPolicy(organization.id, { hibernateAfterMs: 3_600_000 });
    expect((await store.getOrganizationExecutionPolicy(organization.id)).worldProvider).toBe('e2b');
    hostedDefault('hetzner');
    expect((await store.getOrganizationExecutionPolicy(organization.id)).worldProvider).toBe('e2b');
    // Saving the Computer without a provider is "the default" again.
    await saveOrganizationComputer(store, organization.id, { cpu: 2 }, { hosted: true });
    expect((await stored(store, organization.id)).worldProvider).toBeUndefined();
    expect((await store.getOrganizationExecutionPolicy(organization.id)).worldProvider).toBe('hetzner');
  });

  it('releases an E2B default stored when E2B was everyone\'s, once the organization has no E2B of its own', async () => {
    hostedDefault('any');
    const store = await open({ hosted: true });
    const copy = { worldProvider: 'e2b', resources: { gpu: 0 }, network: { unrestricted: true }, environment: { flavor: 'headless' }, hibernateAfterMs: 604_800_000 };
    const [managed, own, disabled] = await Promise.all(['Managed', 'Own', 'Disabled'].map((name) => store.createOrganization({ name, ownerUserId: 'owner' })));
    for (const organization of [managed!, own!, disabled!]) await store.kvSet(`organization-execution:${organization.id}`, JSON.stringify(copy));
    const connection = (organizationId: string, enabled: boolean) => ({ organizationId, provider: 'e2b', credentialHandle: `vault:e2b:${organizationId}`, enabled });
    await store.upsertWorldProviderConnection(connection(own!.id, true));
    // Moved to tavya's computers: its own E2B is off (wiki features/managed-compute).
    await store.upsertWorldProviderConnection(connection(disabled!.id, false));

    expect((await release(store)).sort()).toEqual([managed!.id, disabled!.id].sort());
    // Only the provider goes; the rest stays as it was.
    const { worldProvider: _provider, ...rest } = copy;
    expect(await stored(store, managed!.id)).toEqual(rest);
    expect((await store.getOrganizationExecutionPolicy(managed!.id)).worldProvider).toBe('any');
    expect((await store.getOrganizationExecutionPolicy(disabled!.id)).worldProvider).toBe('any');
    // Its own E2B is still its own: E2B there may well be a choice.
    expect((await store.getOrganizationExecutionPolicy(own!.id)).worldProvider).toBe('e2b');
    const audit = (await store.auditRecentByActionPrefix('organization.computer-default')).map((row: any) => row.scopeKey).sort();
    expect(audit).toEqual([`organization:${managed!.id}`, `organization:${disabled!.id}`].sort());
    // Nothing more to do the second time.
    expect(await release(store)).toEqual([]);
  });

  it('leaves stored defaults alone where Any is not the installation\'s default', async () => {
    hostedDefault('e2b');
    const store = await open({ hosted: true });
    const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'owner' });
    await store.kvSet(`organization-execution:${organization.id}`, JSON.stringify({ worldProvider: 'e2b' }));
    expect(await release(store)).toEqual([]);
    expect((await stored(store, organization.id)).worldProvider).toBe('e2b');
  });
});
