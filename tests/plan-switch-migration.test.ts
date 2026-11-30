import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ConfigHomeManager } from '../src/autonomy/config-homes.js';
import { Vault } from '../src/autonomy/vault.js';
import { INSTALLATION_SCOPE } from '../src/autonomy/vault-keys.js';
import { enabledFeatures, rolloutStages, setRolloutStage } from '../src/platform/early-access.js';
import { KIMI_CODE_MIGRATION_PRINCIPAL, keepKimiCodeRunning } from '../src/platform/plan-switch-migration.js';
import { Store } from '../src/store/db.js';

/**
 * Kimi Code plan keys ran in OpenCode with no switch until kimi-code-login
 * existed, and that switch ships off. The first boot with it keeps them
 * running where they exist, audited, and leaves it off where none do; it never
 * runs again, so the operator's own choice afterwards stands.
 */
describe('Kimi Code switch migration', () => {
  let dir: string;
  let store: Store;
  let broker: CredentialBroker;
  let configHomes: ConfigHomeManager;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-kimi-migration-'));
    store = await Store.create(':memory:');
    broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
    configHomes = new ConfigHomeManager(path.join(dir, 'homes'));
  });
  afterEach(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const audits = async () => (await store.auditRecentByActionPrefix('feature-flag.'))
    .filter((entry) => entry.principalId === KIMI_CODE_MIGRATION_PRINCIPAL);

  it('turns kimi-code-login on, with an audit entry saying why, where a Kimi Code key exists', async () => {
    const organization = await store.createOrganization({ name: 'Uses Kimi' });
    await store.createOrganization({ name: 'Does not' });
    await broker.registerHandle(`kimi:${organization.id}:plan`, 'sk-kimi-fixture', INSTALLATION_SCOPE);
    expect((await rolloutStages(store))['kimi-code-login']).toBe('off');

    const result = await keepKimiCodeRunning({ store, broker, configHomes });
    expect(result).toMatchObject({ ran: true, turnedOn: true, credentials: [{ organizationId: organization.id, key: `key:handle:kimi:${organization.id}:plan` }] });
    expect((await rolloutStages(store))['kimi-code-login']).toBe('on');
    expect(await enabledFeatures(store, organization.id)).toContain('kimi-code-login');
    const [entry, ...more] = await audits();
    expect(more).toEqual([]);
    expect(entry).toMatchObject({ action: 'feature-flag.stage', detail: { flag: 'kimi-code-login', stage: 'on', organizations: [organization.id],
      credentials: [`key:handle:kimi:${organization.id}:plan`] } });
    expect(entry.detail.reason).toMatch(/ran without a switch before kimi-code-login existed.*1 Kimi Code credential.*Installation → Early access/);
    expect(JSON.stringify(entry)).not.toContain('sk-kimi-fixture');

    // Once only: the operator turning it off afterwards is final.
    await setRolloutStage(store, 'kimi-code-login', 'off');
    expect(await keepKimiCodeRunning({ store, broker, configHomes })).toMatchObject({ ran: false, turnedOn: false });
    expect((await rolloutStages(store))['kimi-code-login']).toBe('off');
    expect(await audits()).toHaveLength(1);
  });

  it('counts a Kimi Code sign-in as well as a key', async () => {
    const organization = await store.createOrganization({ name: 'Signed in' });
    const home = configHomes.ensure('kimi', 'personal', organization.id);
    fs.mkdirSync(path.join(home, 'credentials'), { recursive: true });
    fs.writeFileSync(path.join(home, 'credentials', 'kimi-code.json'), JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_at: 0 }));
    const result = await keepKimiCodeRunning({ store, broker, configHomes });
    expect(result.turnedOn).toBe(true);
    expect(result.credentials.map((credential) => credential.key)).toEqual([`login:${organization.id}:kimi:personal`]);
  });

  it('leaves it off, with no audit entry, where no Kimi Code credential exists — and never looks again', async () => {
    const organization = await store.createOrganization({ name: 'Other vendors' });
    // Other vendors' keys, including Moonshot's own API and the other switched plans, are not Kimi Code's.
    await broker.registerHandle(`moonshotai:${organization.id}:api`, 'sk-moonshot-fixture', INSTALLATION_SCOPE);
    await broker.registerHandle(`alibaba-coding-plan:${organization.id}:plan`, 'sk-sp-fixture', INSTALLATION_SCOPE);
    await broker.registerHandle(`anthropic:${organization.id}:work`, 'sk-ant-fixture', INSTALLATION_SCOPE);

    expect(await keepKimiCodeRunning({ store, broker, configHomes })).toEqual({ ran: true, turnedOn: false, credentials: [] });
    expect((await rolloutStages(store))['kimi-code-login']).toBe('off');
    expect(await audits()).toEqual([]);

    // A Kimi Code key added after that first boot is the operator's call, as for any new plan.
    await broker.registerHandle(`kimi:${organization.id}:later`, 'sk-kimi-fixture', INSTALLATION_SCOPE);
    expect(await keepKimiCodeRunning({ store, broker, configHomes })).toMatchObject({ ran: false });
    expect((await rolloutStages(store))['kimi-code-login']).toBe('off');
  });
});
