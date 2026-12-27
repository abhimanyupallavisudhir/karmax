import { describe, expect, it } from 'vitest';
import { dataPolicyRefusalMessage, isDataPolicyRefusal, openRouterProvider, setZeroDataRetention, zeroDataRetention,
  ZERO_DATA_RETENTION_SETTINGS } from '../src/agent/openrouter-routing.js';
import { includedModelOptions } from '../src/agent/included-model.js';
import { storeBackends } from './helpers/store-backends.js';

// Zero data retention is the organization's choice, off by default (wiki
// features/included-model § Routing): tavya's key always avoids providers that
// train on prompts; only with the setting on does it ask for zero retention.
describe.each(storeBackends)('OpenRouter routing ($name)', ({ open }) => {
  it('is off for every organization until it turns it on, one organization at a time', async () => {
    const store = await open({ hosted: true });
    await store.claimPersonalOrganization('owner');
    const other = await store.createOrganization({ name: 'Acme', kind: 'team', ownerUserId: 'owner' });
    // An existing organization has no row: off.
    expect(await store.getSettings('organization:org_personal', ZERO_DATA_RETENTION_SETTINGS)).toBeUndefined();
    expect(await zeroDataRetention(store, 'org_personal')).toBe(false);
    expect(await openRouterProvider(store, 'org_personal', 'credit')).toEqual({ data_collection: 'deny' });
    expect(await openRouterProvider(store, 'org_personal', 'own')).toEqual({});
    expect(await includedModelOptions(store, 'org_personal'))
      .toEqual({ provider: { data_collection: 'deny', quantizations: ['fp8', 'bf16', 'fp16', 'fp32', 'unknown'] } });

    await setZeroDataRetention(store, other.id, true);
    expect(await zeroDataRetention(store, other.id)).toBe(true);
    expect(await openRouterProvider(store, other.id, 'credit')).toEqual({ data_collection: 'deny', zdr: true });
    // On the organization's own key its account's settings apply; only its own choice is added.
    expect(await openRouterProvider(store, other.id, 'own')).toEqual({ zdr: true });
    expect((await includedModelOptions(store, other.id)).provider).toMatchObject({ data_collection: 'deny', zdr: true });
    // Another organization is untouched.
    expect(await openRouterProvider(store, 'org_personal', 'credit')).toEqual({ data_collection: 'deny' });

    await setZeroDataRetention(store, other.id, false);
    expect(await openRouterProvider(store, other.id, 'credit')).toEqual({ data_collection: 'deny' });
    // Deleting the organization deletes its setting.
    await setZeroDataRetention(store, other.id, true);
    await store.deleteOrganization(other.id);
    expect(await store.getSettings(`organization:${other.id}`, ZERO_DATA_RETENTION_SETTINGS)).toBeUndefined();
  });
});

describe('a model no provider serves under the routing', () => {
  it('names the rule and, for zero data retention, the setting', () => {
    const refusal = 'No endpoints found matching your data policy (Zero data retention). Configure: https://openrouter.ai/settings/privacy';
    expect(isDataPolicyRefusal(404, refusal)).toBe(true);
    expect(isDataPolicyRefusal(404, 'No endpoints found for x/y')).toBe(false);
    expect(isDataPolicyRefusal(400, refusal)).toBe(false);
    expect(dataPolicyRefusalMessage('google/lyria-4', { data_collection: 'deny', zdr: true }))
      .toBe('No provider of google/lyria-4 offers zero data retention, which this organization requires '
        + '(Settings → Agents → Zero data retention): choose another model, or turn the setting off');
    expect(dataPolicyRefusalMessage('x/y', { data_collection: 'deny' })).toBe('No provider of x/y serves it without training on prompts: choose another model');
  });
});
