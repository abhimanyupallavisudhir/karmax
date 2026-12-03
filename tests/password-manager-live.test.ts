import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { VaultItems } from '../src/autonomy/vault-items.js';
import { browseManager, linkManager, type PasswordManagerKind } from '../src/autonomy/password-managers.js';

/**
 * The real 1Password and Bitwarden behind password-manager references (wiki
 * features/vault-connectors § References → Live test), against THROWAWAY test
 * vaults only, never the owner's real ones. Nothing is written to either manager.
 *
 *   KARMAX_RUN_LIVE=1
 *   KARMAX_LIVE_1PASSWORD_TOKEN    an `ops_…` 1Password service account token with read
 *                                  access to one throwaway vault only. That vault holds
 *                                  one Login item with a password (any dummy values).
 *   KARMAX_LIVE_BITWARDEN_TOKEN    a Bitwarden Secrets Manager machine account access token
 *                                  with read access to one throwaway project only. That
 *                                  project holds one secret with a non-empty value.
 *   KARMAX_LIVE_BITWARDEN_ORG_ID   the Bitwarden organization's id (Secrets Manager address: …/sm/<id>)
 *   KARMAX_LIVE_BITWARDEN_REGION   us (default) or eu
 *
 * Each case runs only with its own variables (1Password: the token; Bitwarden:
 * token and organization id) and skips otherwise; without KARMAX_RUN_LIVE=1 the
 * whole file skips. Each case checks that a wrong token is refused (Bitwarden: and
 * a wrong organization ID, plainly), links the
 * real one, browses (at least one item; no value shown), references the first
 * login or API key it finds (else the first item), reads it at use, and finds
 * neither the value nor the token in the store.
 */
const live = process.env.KARMAX_RUN_LIVE === '1';
const env = process.env;
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });

async function check(kind: PasswordManagerKind, token: string, bitwarden?: { organizationId: string; region: string }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-live-'));
  dirs.push(home);
  const store = await Store.create(':memory:');
  try {
    const org = (await store.createOrganization({ name: 'Live', ownerUserId: 'tester' })).id;
    const project = await store.createProject('P', {}, org);
    const broker = new CredentialBroker(new Vault(path.join(home, 'vault')));
    // A wrong token is refused plainly, before anything is stored.
    await expect(linkManager(store, broker, { kind, token: kind === '1password' ? 'ops_invalid' : ['0', '00000000-0000-0000-0000-000000000000', 'x:invalid'].join('.'),
      principal: 'user:tester', owner: { userId: 'tester' }, ...(bitwarden ? { bitwarden } : {}) })).rejects.toThrow(/did not accept/);
    // The real token with another organization's ID says the ID is wrong (Bitwarden answers 404, as the fake SDK does).
    if (bitwarden) await expect(linkManager(store, broker, { kind, token, principal: 'user:tester', owner: { userId: 'tester' },
      bitwarden: { ...bitwarden, organizationId: '11111111-1111-1111-1111-111111111111' } })).rejects.toThrow(/not for a Bitwarden organization with that ID/);
    const link = await linkManager(store, broker, { kind, token, principal: 'user:tester', owner: { userId: 'tester' }, ...(bitwarden ? { bitwarden } : {}) });
    const listed = await browseManager(broker, link, '');
    expect(listed.length).toBeGreaterThan(0);
    const pick = listed.find((item) => item.type === 'login' || item.type === 'api-key') ?? listed[0]!;
    const personal = VaultItems.personal(store, broker, 'tester', home);
    const item = await personal.save({ reference: { managerId: link.id, ref: pick.ref }, sharing: { visibility: 'private' } });
    const task = await store.createTask({ projectId: project.id, title: 'Use it', workflow: 'just-do', workflowVersion: '1', params: { prompt: '' },
      createdBy: { kind: 'user', userId: 'tester' } });
    const vault = new VaultItems(store, broker, home, org, undefined, project.id, { taskId: task.id });
    const field = item.fields[0]!;
    const value = await vault.resolveField((await vault.get(item.id))!, field, { taskId: task.id, mode: 'use' });
    expect(value.length).toBeGreaterThan(0);
    // Browsing showed no value, and nothing of it was kept.
    expect(JSON.stringify(listed)).not.toContain(value);
    const rows = await store.db.prepare('SELECT k, v FROM kv').all();
    expect(JSON.stringify(rows)).not.toContain(value);
    expect(JSON.stringify(rows)).not.toContain(token);
  } finally { await store.close(); }
}

describe.skipIf(!live)('password managers, live', () => {
  it.skipIf(!env.KARMAX_LIVE_1PASSWORD_TOKEN)('1Password: link, browse, reference, read at use', async () => {
    await check('1password', env.KARMAX_LIVE_1PASSWORD_TOKEN!);
  }, 120_000);
  it.skipIf(!env.KARMAX_LIVE_BITWARDEN_TOKEN || !env.KARMAX_LIVE_BITWARDEN_ORG_ID)('Bitwarden Secrets Manager: link, browse, reference, read at use', async () => {
    await check('bitwarden', env.KARMAX_LIVE_BITWARDEN_TOKEN!, { organizationId: env.KARMAX_LIVE_BITWARDEN_ORG_ID!, region: env.KARMAX_LIVE_BITWARDEN_REGION ?? 'us' });
  }, 120_000);
});
